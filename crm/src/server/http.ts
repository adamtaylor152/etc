// Small helpers for public route handlers.
import { BlockList, isIP } from "node:net";
import { db, type Db } from "./db";

// ponytail: Cloudflare's published edge ranges (https://www.cloudflare.com/ips-v4 and /ips-v6), copied 2026-11. They
// change rarely; if Cloudflare adds a range, visitors coming through it are counted by the edge's address instead of
// their own (limits get stricter, never looser) until the list is refreshed here. Upgrade: fetch the lists at boot.
const CLOUDFLARE = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18",
  "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
  "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
];
const edge = new BlockList();
for (const r of CLOUDFLARE) { const [net, bits] = r.split("/"); edge.addSubnet(net, Number(bits), net.includes(":") ? "ipv6" : "ipv4"); }

/** True when `ip` is one of Cloudflare's edge servers. Pure, unit-tested. */
export function fromCloudflare(ip: string) {
  const v4 = ip.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, ""); // an IPv4 peer as Node sometimes writes it
  const kind = isIP(v4);
  return kind === 4 ? edge.check(v4, "ipv4") : kind === 6 ? edge.check(v4, "ipv6") : false;
}

/**
 * The visitor's IP, for rate limits and as evidence on signatures. The one place an IP is read. Pure, unit-tested.
 * The chain is Cloudflare -> Traefik -> Next. Traefik puts the address that connected to it LAST in X-Forwarded-For
 * (anything earlier is what the caller sent). CF-Connecting-IP is believed only when that connecting address is a
 * Cloudflare edge: a request sent straight to the origin can set the header to anything. Otherwise the connecting
 * address is the visitor. Null when neither header is there.
 */
export function clientIp(from: Request | Pick<Headers, "get">): string | null {
  // instanceof, not `"headers" in`: the object `await headers()` gives a server action has its own `headers` field.
  const h = from instanceof Request ? from.headers : from;
  const hop = h.get("x-forwarded-for")?.split(",").pop()?.trim() || null;
  const cf = h.get("cf-connecting-ip")?.trim();
  return hop && cf && isIP(cf) && fromCloudflare(hop) ? cf : hop;
}

/**
 * True once `key` has had more than `limit` hits in its current window. Counted in Postgres (one atomic upsert), so the
 * limit survives deploys and holds across containers. A fixed window: it opens on the first hit and the count starts
 * over once `windowMs` has passed. Every call counts, refused ones too. Pass the transaction (`client`) when the hit belongs to
 * one, so a rolled-back booking uses none of it up.
 */
export async function limited(key: string, limit = 5, windowMs = 600_000, now = Date.now(), client: Db = db): Promise<boolean> {
  const at = new Date(now), stale = new Date(now - windowMs);
  const [{ count }] = await client.$queryRaw<{ count: number }[]>`
    INSERT INTO "RateLimit" ("key", "windowStart", "count") VALUES (${key.slice(0, 300)}, ${at}, 1)
    ON CONFLICT ("key") DO UPDATE SET
      "count" = CASE WHEN "RateLimit"."windowStart" <= ${stale} THEN 1 ELSE "RateLimit"."count" + 1 END,
      "windowStart" = CASE WHEN "RateLimit"."windowStart" <= ${stale} THEN ${at} ELSE "RateLimit"."windowStart" END
    RETURNING "count"`;
  return count > limit;
}

/** Hourly sweep: windows are a day at most (booking confirmations per address), so anything a day old is finished. */
export const sweepRateLimits = (now = Date.now()) => db.rateLimit.deleteMany({ where: { windowStart: { lt: new Date(now - 86_400_000) } } });

/**
 * `req.formData()` with a size cap: it would otherwise buffer whatever is sent, in memory. Null = over `maxBytes`
 * (refuse with 413). The declared Content-Length is checked first, then the bytes actually read, so a body sent
 * without a length (chunked) is capped too.
 */
export async function cappedFormData(req: Request, maxBytes: number): Promise<FormData | null> {
  if (Number(req.headers.get("content-length") ?? 0) > maxBytes || !req.body) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  return new Response(Buffer.concat(chunks), { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData();
}
/** A parsed JSON body's fields: {} for anything that isn't an object (null, a list, a number). Each field is checked where it's used. */
export const fields = (body: unknown): Record<string, unknown> => (body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {});

/** One file at the 25 MB photo/file limit (src/server/media.ts) plus the rest of the form. */
export const ONE_FILE_BODY = 26 * 1024 * 1024;

export const PUBLIC_HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" };
