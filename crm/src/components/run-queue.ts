// What a phone still has to send (taps and photos), shared by the route runner and, on every other page, QueueSender:
// walking off the route must not leave a Done unsent. One sender at a time, whichever page it is on.
import type { DriveSize } from "@/generated/prisma/client";
import type { Answers } from "@/server/ops/stop-forms";

export type Action = { id: string; visitId: string; to: "EN_ROUTE" | "IN_PROGRESS" | "COMPLETED" | "SKIPPED" | "RETURN" | "SIZE" | "CHECKLIST" | "SIGN"; answers?: Answers; name?: string; size?: DriveSize; leave?: boolean; depthCm?: number | null; depthAsk?: boolean; iceMeltApplied?: boolean | null; iceMeltBags?: number | null; carsCleared?: number | null; billable?: boolean; skipReason?: string; skipNote?: string; lat?: number | null; lng?: number | null; at?: number; by?: string; address?: string; hold?: number };
export type Photo = { id: string; visitId: string; by?: string; kind: string; caption?: string; blob: Blob };
/** A client's signature waits with the photos (images don't fit in localStorage) under its SIGN action's id, and is sent with that action. */
export const SIGNATURE = "SIGNATURE";
export const UNDO_MS = 6000; // a Done or Skip waits this long before it's sent, so a mis-tap can be taken back
export const holdUntil = () => Date.now() + UNDO_MS;
const QKEY = "etc-run-queue";
export const WARNED = "etc:run-warned";

export const queue = (): Action[] => JSON.parse(localStorage.getItem(QKEY) || "[]");
export const setQueue = (q: Action[]) => localStorage.setItem(QKEY, JSON.stringify(q));
/** Someone else's, left on a shared phone, wait for them to sign in again. */
export const myActions = (me: string) => queue().filter((a) => !a.by || a.by === me);
/** Nothing can be taken back any more (the phone was put away, or they left the route): these go now. */
export const release = (visitId?: string) => setQueue(queue().map((a) => (a.hold && (!visitId || a.visitId === visitId) ? { ...a, hold: 0 } : a)));
/** Still inside its few seconds. (A clock set back must not hold one for good.) */
export const holding = (a: Action) => { const left = (a.hold ?? 0) - Date.now(); return left > 0 && left <= UNDO_MS ? left : 0; };

// ---- tiny IndexedDB store for queued photos (blobs don't fit in localStorage) ----
function idb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => { const r = indexedDB.open("etc-run", 1); r.onupgradeneeded = () => r.result.createObjectStore("photos", { keyPath: "id" }); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}
export async function photoQueue(op: "add" | "all" | "del", v?: Photo | string) {
  const db = await idb();
  return new Promise<Photo[]>((res, rej) => {
    const tx = db.transaction("photos", op === "all" ? "readonly" : "readwrite"), s = tx.objectStore("photos");
    const r = op === "add" ? s.put(v) : op === "del" ? s.delete(v as string) : s.getAll();
    r.onsuccess = () => res(op === "all" ? (r.result as never) : []);
    r.onerror = () => rej(r.error);
  });
}
export const myPhotos = async (me: string) => (await photoQueue("all").catch(() => [])).filter((p) => (!p.by || p.by === me) && p.kind !== SIGNATURE);

// ---- what the office didn't take: kept per person until read ----
const wkey = (me: string) => `etc-run-warnings-${me}`;
export const warnings = (me: string): string[] => JSON.parse(localStorage.getItem(wkey(me)) || "[]");
export function clearWarnings(me: string) { localStorage.removeItem(wkey(me)); window.dispatchEvent(new Event(WARNED)); }
function warn(me: string, w: string) {
  const l = warnings(me);
  if (!l.some((x) => x.endsWith(w))) localStorage.setItem(wkey(me), JSON.stringify([...l, `${new Date().toLocaleString("en-CA", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}: ${w}`]));
  window.dispatchEvent(new Event(WARNED));
}

/** The route runner is on screen: it sends, and can still take the last one back. */
export const runner = { open: false };

type Sent = { changed: boolean; refused: boolean; signedOut: boolean };
let running: Promise<Sent> | null = null, again = false;
/** Send everything that can go. `changed`: the day looks different at the office now. A call during a send runs once more after it. */
export function sendWaiting(me: string): Promise<Sent> {
  if (running) { again = true; return running; }
  running = (async () => {
    const all: Sent = { changed: false, refused: false, signedOut: false };
    try {
      do {
        again = false;
        const r = await once(me);
        for (const k of ["changed", "refused", "signedOut"] as const) all[k] ||= r[k];
      } while (again);
    } finally { running = null; }
    return all;
  })();
  return running;
}
async function once(me: string): Promise<Sent> {
  const out: Sent = { changed: false, refused: false, signedOut: false };
  if (!navigator.onLine) return out;
  const held = new Set<string>(); // a stop whose last step didn't go through, or can still be undone: the ones after it wait
  for (const { id } of myActions(me)) {
    const a = queue().find((x) => x.id === id); // as it is now: it may have been taken back while the last one was sending
    if (!a || held.has(a.visitId)) continue;
    if (holding(a)) { held.add(a.visitId); continue; }
    // A checklist's photos go before the stop's Done, which is refused without a required one.
    if (a.to === "COMPLETED" && !(await sendPhotos(me, out, (p) => p.visitId === a.visitId && !!p.caption))) { held.add(a.visitId); continue; }
    const signature = a.to === "SIGN" ? await (await photoQueue("all").catch(() => [])).find((p) => p.id === a.id)?.blob.text() : undefined;
    // "On my way" with a later step for the stop already waiting: they're there or gone, so the client isn't told.
    const passed = (a.to === "EN_ROUTE" && queue().some((x) => x.visitId === a.visitId && ["IN_PROGRESS", "COMPLETED", "SKIPPED"].includes(x.to))) || undefined;
    const big = a.to === "SIGN"; // keepalive bodies are capped at 64 KB by browsers
    const r = await fetch("/api/run", { method: "POST", keepalive: !big, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...a, at: undefined, by: undefined, address: undefined, hold: undefined, leave: undefined, agoMs: a.at ? Date.now() - a.at : undefined, signature, passed }) }).catch(() => null);
    if (!r) break; // no signal
    if (r.status === 401) { out.signedOut = true; break; }
    const refused = r.status >= 400 && r.status < 500 && r.status !== 429; // for good: sending it again can't help
    if (!r.ok && !refused) held.add(a.visitId);
    if (r.ok || refused) setQueue(queue().filter((x) => x.id !== a.id));
    if (big && (r.ok || refused)) await photoQueue("del", a.id).catch(() => {});
    const said = ((r.ok || refused) && (await r.json().catch(() => ({})))) as { error?: string; noop?: boolean; state?: string; by?: string; on?: string; checked?: DriveSize; held?: boolean };
    const at = a.address ?? "A stop";
    if (refused) {
      warn(me, `${at} wasn’t updated: ${r.status === 404 ? "it’s no longer on your route" : said.error ?? "it couldn’t be applied"}. Tell the office.`);
      out.refused = out.changed = true;
      if (a.to === "COMPLETED") setQueue(queue().filter((x) => !(x.to === "SIZE" && x.visitId === a.visitId))); // it wasn't done: they're asked again at the stop
    } else if (r.ok && (a.to === "RETURN" || a.to === "SIZE")) {
      out.changed = true;
      if (said.checked && said.checked !== a.size) warn(me, `${at}: the office already has it as ${said.checked.toLowerCase()}, so that stands and the client wasn’t asked.`);
      else if (a.to === "SIZE" && a.leave && said.held === false) warn(me, `${at} is still yours to clear: the bigger size doesn’t change its price, so the client wasn’t asked.`);
    }
    else if (r.ok && said.noop && (said.by || said.on || said.state !== a.to)) {
      // Taken, but there was nothing to do: someone else has it or finished it, or it's off the route.
      if (said.by) { warn(me, `${at}: ${said.by} had already finished it.`); out.refused = true; }
      else if (said.on) warn(me, `${at}: ${said.on} is already there.`);
      else if (said.state === "SKIPPED" || said.state === "CANCELLED") warn(me, `${at} is off your route: it was ${said.state === "SKIPPED" ? "skipped" : "cancelled"}.`);
      out.changed = true;
    }
  }
  await sendPhotos(me, out);
  return out;
}
/** Queued photos (`which` of them). False when some are still waiting: no signal, signed out, or the server couldn't take one now. */
async function sendPhotos(me: string, out: Sent, which: (p: Photo) => boolean = () => true) {
  let all = true;
  for (const p of (await myPhotos(me)).filter(which)) {
    const body = new FormData(); body.append("visitId", p.visitId); body.append("kind", p.kind); body.append("id", p.id); body.append("file", p.blob, "photo.jpg");
    if (p.caption) body.append("caption", p.caption);
    const r = await fetch("/api/uploads", { method: "POST", body }).catch(() => null);
    if (!r || r.status === 429) return false; // no signal, or too many at once: next time
    if (r.status === 401) { out.signedOut = true; return false; } // kept
    if (r.ok || r.status < 500) await photoQueue("del", p.id); else all = false;
    if (!r.ok && r.status < 500) warn(me, `A photo wasn’t saved: ${r.status === 404 ? "its stop is no longer on your route" : (await r.json().catch(() => ({}))).error ?? "it was refused"}. Tell the office.`);
  }
  return all;
}
