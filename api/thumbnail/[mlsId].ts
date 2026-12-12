import type { IncomingMessage, ServerResponse } from "node:http";
import { head, put } from "@vercel/blob";

const OG_IMAGE_RE = /og:image"\s+content="([^"]+)"/;
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const PLACEHOLDER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="240" viewBox="0 0 400 240"><rect width="400" height="240" fill="#f3f4f6"/><text x="200" y="130" text-anchor="middle" font-size="64" font-family="sans-serif" fill="#d1d5db">🏠</text></svg>`;

// Redfin's photo CDN serves a listing's primary photo at a predictable path
// keyed by MLS data-source id + MLS#. This is the primary source: since late
// 2026 the listing *pages* sit behind an AWS WAF bot challenge (HTTP 202,
// empty body), so the og:image scrape below finds nothing for new listings.
// Data-source ids, tried in order (most listings are SF MLS):
//   9 San Francisco MLS · 8 MLSListings · 10 bridgeMLS · 27 BAREIS · 77 MetroList
const CDN_DATA_SOURCES = [9, 8, 10, 27, 77];

async function fetchImage(url: string): Promise<Buffer | null> {
  const r = await fetch(url, {
    headers: { "User-Agent": UA },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok || !(r.headers.get("content-type") ?? "").startsWith("image/")) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  return buf.length < 1000 ? null : buf;
}

async function fromCdn(mlsId: string): Promise<Buffer | null> {
  // The id becomes a URL path segment — only plain MLS#s are allowed.
  if (!/^[A-Za-z0-9]{4,}$/.test(mlsId)) return null;
  const bucket = mlsId.slice(-3);
  for (const ds of CDN_DATA_SOURCES) {
    const buf = await fetchImage(
      `https://ssl.cdn-redfin.com/photo/${ds}/mbphotov3/${bucket}/genMid.${mlsId}_0.jpg`
    ).catch(() => null);
    if (buf) return buf;
  }
  return null;
}

async function fromOgImage(redfinUrl: string): Promise<Buffer | null> {
  // SSRF guard — only allow Redfin listing URLs.
  if (!/^https:\/\/www\.redfin\.com\//.test(redfinUrl)) return null;
  const r = await fetch(redfinUrl, {
    headers: { "User-Agent": UA },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) return null;
  const ogUrl = OG_IMAGE_RE.exec(await r.text())?.[1];
  return ogUrl ? fetchImage(ogUrl) : null;
}

// Dedupe in-flight lazy fetches within this function instance so a fresh
// page load (50+ thumbnails at once) doesn't hammer Redfin with duplicate
// requests. Cross-instance races are tolerated — `put` is idempotent.
const inflight = new Map<string, Promise<Buffer | null>>();

async function fetchAndStore(mlsId: string, redfinUrl: string | null): Promise<Buffer | null> {
  const existing = inflight.get(mlsId);
  if (existing) return existing;

  const task = (async () => {
    try {
      const buf = (await fromCdn(mlsId)) ?? (redfinUrl ? await fromOgImage(redfinUrl) : null);
      if (!buf) return null;
      // The Blob store is configured private; the GET path above re-fetches
      // via BLOB_READ_WRITE_TOKEN. Cast because @vercel/blob's TS types
      // only declare "public" but the runtime accepts "private" stores.
      // A failed cache write still serves the image we already have.
      await put(`thumbnails/${mlsId}.jpg`, buf, {
        access: "private",
        contentType: "image/jpeg",
        addRandomSuffix: false,
        allowOverwrite: true,
      } as unknown as Parameters<typeof put>[2]).catch((e) =>
        console.error(`[thumbnail] ${mlsId} blob store failed:`, e)
      );
      return buf;
    } catch (e) {
      console.error(`[thumbnail] ${mlsId} lazy fetch failed:`, e);
      return null;
    }
  })();

  inflight.set(mlsId, task);
  task.finally(() => inflight.delete(mlsId));
  return task;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const url = req.url ?? "";
  const [path, queryString = ""] = url.split("?");
  const urlParts = path.split("/");
  const mlsId = urlParts[urlParts.length - 1] ?? "";

  if (!mlsId) {
    res.writeHead(400);
    res.end("Missing mlsId");
    return;
  }

  // 1. Try existing Blob first.
  try {
    const blob = await head(`thumbnails/${mlsId}.jpg`);
    const token = process.env.BLOB_READ_WRITE_TOKEN ?? "";
    const imgRes = await fetch(blob.url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (imgRes.ok) {
      const buf = Buffer.from(await imgRes.arrayBuffer());
      res.writeHead(200, {
        "Content-Type": "image/jpeg",
        "Cache-Control": "public, max-age=604800, immutable",
      });
      res.end(buf);
      return;
    }
  } catch {
    // not in blob — fall through to lazy fetch
  }

  // 2. Lazy-fetch from Redfin's photo CDN (by MLS#), falling back to the
  // listing page's og:image if the client provided its URL.
  const params = new URLSearchParams(queryString);
  const buf = await fetchAndStore(mlsId, params.get("url"));
  if (buf) {
    res.writeHead(200, {
      "Content-Type": "image/jpeg",
      "Cache-Control": "public, max-age=604800, immutable",
    });
    res.end(buf);
    return;
  }

  // 3. Placeholder. Short cache so the next view picks up a real thumbnail
  // once it's been backfilled.
  res.writeHead(200, {
    "Content-Type": "image/svg+xml",
    "Cache-Control": "public, max-age=60",
  });
  res.end(PLACEHOLDER_SVG);
}
