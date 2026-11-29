// The before & after video: a visit's photos as a slider that wipes from one to the other. An animated GIF for the email
// (mail apps don't play video, they do play GIFs; the first frame is half and half, for the ones that show only that),
// and an MP4 for the visit page. Made once per set of photos, when the "all done" email is sent, and kept in storage.
import { spawn } from "node:child_process";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { db } from "./db";
import { signingSecret } from "./secret";
import { getStream, put, remove } from "./storage";

type Photo = { id: string; kind: string; storageKey: string; width: number | null; height: number | null };
export type Pair = { before: Photo; after: Photo };

/** First before with first after, and so on (they're taken in the same order), at most three. Pure, unit-tested.
 *  ponytail: pairs by order; let the crew tie photos together if they ever mix the order up. */
export function pairs(photos: Photo[]): Pair[] {
  const before = photos.filter((p) => p.kind === "BEFORE"), after = photos.filter((p) => p.kind === "AFTER");
  return before.slice(0, Math.min(after.length, 3)).map((b, i) => ({ before: b, after: after[i] }));
}

const VERSION = 1; // change to have them made again
/** The files' name: changes when the photos do. */
export const videoKey = (ps: Pair[]) => createHash("sha256").update(`${VERSION}:${ps.map((p) => `${p.before.id}/${p.after.id}`).join(",")}`).digest("hex").slice(0, 16);
/** Photos that go in: shared with the client and still there, oldest first. */
export const PHOTOS = { where: { deletedAt: null, sharedWithClient: true, mediaType: "IMAGE" as const, kind: { in: ["BEFORE" as const, "AFTER" as const] } }, orderBy: { createdAt: "asc" as const } };

const dir = (businessId: string, visitId: string) => `${businessId}/before-after/${visitId}`;
/** A photo was deleted or hidden: the videos showing it go too. */
export const forgetVideos = (businessId: string, visitId: string) => remove(dir(businessId, visitId));

// ---------- frames ----------
/** Where the slider is (0 = all after, 1 = all before) over time: [seconds, where it is by then]. */
type Step = [number, number];
const GIF_STEPS: Step[] = [[0.9, 0.5], [0.8, 0], [1.6, 0], [1.1, 1], [0.9, 1], [0.6, 0.5]];
const MP4_STEPS: Step[] = [[1.1, 1], [1.8, 0], [1.4, 0], [0.8, 0.5], [0.9, 0.5], [0.7, 0], [1.2, 0]];
const ease = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

/** The slider's position for each frame. A stretch standing still is one frame held for longer. Pure, unit-tested. */
export function timeline(steps: Step[], start: number, fps: number): { at: number; ms: number }[] {
  const out: { at: number; ms: number }[] = [];
  let from = start;
  for (const [secs, to] of steps) {
    if (to === from) out.push({ at: to, ms: Math.round(secs * 1000) });
    else for (let i = 1, n = Math.max(1, Math.round(secs * fps)); i <= n; i++) out.push({ at: from + (to - from) * ease(i / n), ms: 1000 / fps });
    from = to;
  }
  return out;
}

const asset = (name: string) => path.join(/* turbopackIgnore: true */ process.cwd(), "public", "email", name);

async function bytes(key: string) {
  const f = await getStream(key);
  if (!f) throw new Error(`photo file missing: ${key}`);
  return Buffer.from(await new Response(f.stream).arrayBuffer());
}

/** Both photos cropped to one size with their BEFORE / AFTER label, as raw RGB, and a function that draws a frame. */
async function scene(p: Pair, w: number, h: number) {
  const labelH = Math.round(h * 0.085), pad = Math.round(h * 0.04);
  const load = async (photo: Photo, label: string, right: boolean) => {
    const tag = await sharp(asset(label)).resize({ height: labelH }).toBuffer({ resolveWithObject: true });
    return sharp(await bytes(`${photo.storageKey}/md.webp`)).resize(w, h, { fit: "cover" }).flatten({ background: "#14213d" })
      .composite([{ input: tag.data, top: pad, left: right ? w - tag.info.width - pad : pad }]).removeAlpha().raw().toBuffer();
  };
  const [before, after] = await Promise.all([load(p.before, "before.png", false), load(p.after, "after.png", true)]);
  const size = Math.round(h * 0.13) & ~1;
  const knob = await sharp(asset("knob.png")).resize(size, size).ensureAlpha().raw().toBuffer();
  const line = Math.max(2, Math.round(w / 200)), top = (h - size) >> 1;
  return (at: number) => {
    const x = Math.round(at * w), out = Buffer.allocUnsafe(w * h * 3);
    for (let y = 0; y < h; y++) {
      const row = y * w * 3;
      before.copy(out, row, row, row + x * 3);
      after.copy(out, row + x * 3, row + x * 3, row + w * 3);
      if (x > 0 && x < w) out.fill(255, row + Math.max(0, x - (line >> 1)) * 3, row + Math.min(w, x + ((line + 1) >> 1)) * 3);
    }
    if (x > 0 && x < w) for (let ky = 0; ky < size; ky++) for (let kx = 0; kx < size; kx++) {
      const px = x - (size >> 1) + kx, k = (ky * size + kx) * 4, a = knob[k + 3] / 255;
      if (px < 0 || px >= w || a === 0) continue;
      const o = ((top + ky) * w + px) * 3;
      for (let c = 0; c < 3; c++) out[o + c] = Math.round(knob[k + c] * a + out[o + c] * (1 - a));
    }
    return out;
  };
}

/** Landscape unless the pair was taken upright. */
const upright = (p: Pair) => (p.after.height ?? 0) > (p.after.width ?? 0);

async function gif(p: Pair) {
  const [w, h] = upright(p) ? [420, 526] : [540, 404];
  const draw = await scene(p, w, h), frames = timeline(GIF_STEPS, 0.5, 11);
  const pages = await Promise.all(frames.map((f) => sharp(draw(f.at), { raw: { width: w, height: h, channels: 3 } }).png({ compressionLevel: 1 }).toBuffer()));
  // Ordered dither off and one palette: a pixel the slider isn't crossing stays the same, so each frame stores only its strip.
  return sharp(pages, { join: { animated: true } }).gif({ loop: 0, delay: frames.map((f) => Math.round(f.ms)), colours: 128, dither: 0, reuse: true, interFrameMaxError: 6, effort: 7 }).toBuffer();
}

const FPS = 30;
async function mp4(ps: Pair[]): Promise<Buffer | null> {
  const [w, h] = upright(ps[0]) ? [960, 1200] : [1280, 960];
  const tmp = path.join(/* turbopackIgnore: true */ tmpdir(), `before-after-${randomUUID()}.mp4`); // faststart needs a real file
  const ff = spawn("ffmpeg", ["-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-r", String(FPS), "-i", "-", "-c:v", "libx264", "-preset", "veryfast", "-crf", "24",
    "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-y", tmp], { timeout: 120_000 });
  let err = "";
  ff.stderr.on("data", (d: Buffer) => { err += d; });
  ff.stdin.on("error", () => {}); // it died: the exit below says why
  const exit = new Promise<number | null>((res) => { ff.on("error", (e) => { err = String(e); res(null); }); ff.on("close", (code) => res(code)); });
  for (const p of ps) {
    const draw = await scene(p, w, h);
    for (const f of timeline(MP4_STEPS, 1, FPS)) {
      const frame = draw(f.at);
      for (let i = 0, n = Math.max(1, Math.round((f.ms / 1000) * FPS)); i < n && ff.exitCode === null && !ff.stdin.destroyed; i++) {
        if (!ff.stdin.write(frame)) await Promise.race([new Promise((r) => ff.stdin.once("drain", r)), exit]);
      }
    }
  }
  // Ends on the etc. card.
  const card = await sharp({ create: { width: w, height: h, channels: 3, background: "#14213d" } }).composite([{ input: await sharp(path.join(/* turbopackIgnore: true */ process.cwd(), "public", "icon-512.png")).resize(Math.round(h * 0.5)).toBuffer() }]).removeAlpha().raw().toBuffer();
  for (let i = 0; i < FPS * 1.6 && ff.exitCode === null && !ff.stdin.destroyed; i++) if (!ff.stdin.write(card)) await Promise.race([new Promise((r) => ff.stdin.once("drain", r)), exit]);
  ff.stdin.end();
  const code = await exit;
  if (code !== 0) console.error("before/after video: ffmpeg failed", err.slice(0, 500));
  try { return code === 0 ? await readFile(tmp) : null; } finally { await rm(tmp, { force: true }); }
}

// ---------- making and finding them ----------
type Visit = { id: string; businessId: string };
const making = new Map<string, Promise<void>>();

async function make(v: Visit, ps: Pair[], key: string) {
  const base = `${dir(v.businessId, v.id)}/${key}`;
  const [w, h] = upright(ps[0]) ? [960, 1200] : [1280, 960];
  await put(`${base}.jpg`, await sharp((await scene(ps[0], w, h))(0.5), { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 80 }).toBuffer());
  const video = await mp4(ps);
  if (video) await put(`${base}.mp4`, video);
  await put(`${base}.gif`, await gif(ps[0])); // last: its being there means the set is finished
  // A photo hidden or deleted while this was being made: what it shows isn't to be seen any more.
  const now = pairs(await db.attachment.findMany({ where: { visitId: v.id, ...PHOTOS.where }, orderBy: PHOTOS.orderBy }));
  if (!now.length || videoKey(now) !== key) await forgetVideos(v.businessId, v.id);
}

/**
 * The video for these photos, or null when there's no before-and-after pair (or it couldn't be made: the photos still go
 * out). `make: false` only looks, for a page that must not wait.
 */
export async function beforeAfter(v: Visit, photos: Photo[], opts: { make: boolean } = { make: true }) {
  const ps = pairs(photos);
  if (!ps.length) return null;
  const key = videoKey(ps), base = `${dir(v.businessId, v.id)}/${key}`;
  const has = async (ext: string) => { const f = await getStream(`${base}.${ext}`); await f?.stream.cancel(); return !!f; };
  if (!(await has("gif"))) {
    if (!opts.make) return null;
    const job = making.get(base) ?? make(v, ps, key).finally(() => making.delete(base));
    making.set(base, job);
    try { await job; } catch (e) { console.error(`before/after video for visit ${v.id} failed`, e); }
    if (!(await has("gif"))) return null; // it failed, or a photo in it was hidden meanwhile
  }
  const url = (ext: string) => `/api/before-after/${v.id}/${key}.${ext}?sig=${sign(v.id, `${key}.${ext}`)}`;
  return { gif: url("gif"), poster: url("jpg"), mp4: (await has("mp4")) ? url("mp4") : null, upright: upright(ps[0]) };
}

// ---------- serving ----------
const sign = (visitId: string, file: string) => createHmac("sha256", signingSecret()).update(`before-after.${visitId}.${file}`).digest("base64url");
export function verifyVideoSig(visitId: string, file: string, sig: string | null) {
  const want = Buffer.from(sign(visitId, file)), got = Buffer.from(sig ?? "");
  return want.length === got.length && timingSafeEqual(want, got);
}
const TYPES: Record<string, string> = { gif: "image/gif", jpg: "image/jpeg", mp4: "video/mp4" };
export async function videoFile(visitId: string, file: string) {
  const m = /^[a-f0-9]{16}\.(gif|jpg|mp4)$/.exec(file);
  const v = m && await db.visit.findUnique({ where: { id: visitId }, select: { businessId: true } });
  const f = v && await getStream(`${dir(v.businessId, visitId)}/${file}`);
  return f ? { body: Buffer.from(await new Response(f.stream).arrayBuffer()), type: TYPES[m![1]] } : null;
}
