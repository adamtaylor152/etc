// A visit's before & after video and its GIF (src/server/before-after.ts), by signed link only (emails, the visit page).
// Answers byte ranges: iPhones won't play a video from a server that doesn't.
import { verifyVideoSig, videoFile } from "@/server/before-after";

export async function GET(req: Request, ctx: RouteContext<"/api/before-after/[visitId]/[file]">) {
  const { visitId, file } = await ctx.params;
  if (!verifyVideoSig(visitId, file, new URL(req.url).searchParams.get("sig"))) return new Response("Forbidden", { status: 403 });
  const f = await videoFile(visitId, file);
  if (!f) return new Response("Not found", { status: 404 });
  const size = f.body.length;
  const headers: Record<string, string> = { "Content-Type": f.type, "Accept-Ranges": "bytes", "Cache-Control": "private, max-age=86400", "X-Robots-Tag": "noindex" };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range") ?? "");
  if (!m || (!m[1] && !m[2])) return new Response(new Uint8Array(f.body), { headers: { ...headers, "Content-Length": String(size) } });
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2])), end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (start > end || start >= size) return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
  return new Response(new Uint8Array(f.body.subarray(start, end + 1)), { status: 206, headers: { ...headers, "Content-Length": String(end - start + 1), "Content-Range": `bytes ${start}-${end}/${size}` } });
}
