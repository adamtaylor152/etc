"use client";
// Storm-day route runner: the next stop big, glove-sized buttons, navigation, photos. Works offline: stops are kept on
// the phone, and actions/photos queue up and send themselves when signal comes back.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Camera, Check, ChevronDown, ClipboardCheck, MapPin, Navigation, Phone, RotateCcw, SkipForward, TriangleAlert, Truck, WifiOff } from "lucide-react";
import type { RunStop } from "@/server/runner";
import type { DriveSize, VisitState } from "@/generated/prisma/client";
import { OPEN_VISIT, SKIP_LABEL } from "@/server/status/visit";

type Action = { id: string; visitId: string; to: "EN_ROUTE" | "IN_PROGRESS" | "COMPLETED" | "SKIPPED" | "RETURN" | "SIZE"; size?: DriveSize; leave?: boolean; depthCm?: number | null; iceMeltApplied?: boolean | null; iceMeltBags?: number | null; carsCleared?: number | null; billable?: boolean; skipReason?: string; skipNote?: string; lat?: number | null; lng?: number | null; at?: number; by?: string; address?: string; hold?: number };
const SIZE_WORD = { STANDARD: "Standard", LARGE: "Large", OVERSIZED: "Oversized" } as const, SIZE_HINT = { STANDARD: "1–2 cars", LARGE: "3 or more cars", OVERSIZED: "Acreage, lane" } as const;
const SIZE_ORDER: DriveSize[] = ["STANDARD", "LARGE", "OVERSIZED"];
const UNDO_MS = 6000; // a Done or Skip waits this long before it's sent, so a mis-tap can be taken back
const QKEY = "etc-run-queue", PKEY = "etc-run-autotext";

// ---- tiny IndexedDB store for queued photos (blobs don't fit in localStorage) ----
function idb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => { const r = indexedDB.open("etc-run", 1); r.onupgradeneeded = () => r.result.createObjectStore("photos", { keyPath: "id" }); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}
type Photo = { id: string; visitId: string; by?: string; kind: string; blob: Blob };
async function photoQueue(op: "add" | "all" | "del", v?: Photo | string) {
  const db = await idb();
  return new Promise<Photo[]>((res, rej) => {
    const tx = db.transaction("photos", op === "all" ? "readonly" : "readwrite"), s = tx.objectStore("photos");
    const r = op === "add" ? s.put(v) : op === "del" ? s.delete(v as string) : s.getAll();
    r.onsuccess = () => res(op === "all" ? (r.result as never) : []);
    r.onerror = () => rej(r.error);
  });
}
async function shrink(file: File): Promise<Blob> {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
    const k = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas"); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
    return await new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("encode"))), "image/jpeg", 0.8));
  } catch { return file; }
}
/** The stops as this phone left them: taps still waiting to send are on top of what the office has. */
export const withQueued = (stops: RunStop[], q: Action[], me: string) => q.reduce((l, a) => (a.to === "RETURN" ? l : a.to === "SIZE" ? (a.leave ? l.filter((s) => s.visitId !== a.visitId) : l.map((s) => (s.visitId === a.visitId ? { ...s, size: null } : s))) : l.map((s) => (s.visitId === a.visitId && !["COMPLETED", "SKIPPED"].includes(s.state) ? { ...s, state: a.to, startedBy: me } : s))), stops);
/** The stop to show: one picked, else where I am, else where I'm heading (not where someone else is), else the first. */
export const currentStop = (stops: RunStop[], me: string, picked: string) => {
  const open = stops.filter((s) => !["COMPLETED", "SKIPPED"].includes(s.state)), at = (state: string) => open.find((s) => s.state === state && s.startedBy === me);
  return open.find((s) => s.visitId === picked) ?? at("IN_PROGRESS") ?? at("EN_ROUTE") ?? open.find((s) => !s.startedBy || s.startedBy === me) ?? open[0];
};
// Location is a nice-to-have: never let a pending permission prompt (where the API's timeout doesn't run) block a tap.
const where = () => new Promise<{ lat: number; lng: number } | null>((r) => {
  setTimeout(() => r(null), 4000);
  if (!navigator.geolocation) return r(null);
  navigator.geolocation.getCurrentPosition((p) => r({ lat: p.coords.latitude, lng: p.coords.longitude }), () => r(null), { timeout: 4000, maximumAge: 60_000 });
});

export function RouteRunner({ date, initial, me }: { date: string; initial: RunStop[]; me: string }) {
  const cacheKey = `etc-run-${date}`, WKEY = `etc-run-warnings-${me}`; // a shared phone: each person's own
  const [stops, setStops] = useState<RunStop[]>(initial);
  const [online, setOnline] = useState(true);
  const [pending, setPending] = useState(0);
  const [autoText, setAutoText] = useState(false);
  const [depth, setDepth] = useState("");
  const [melt, setMelt] = useState({ stop: "", on: false }); // ice melt put down, for the stop it was ticked for
  const [bags, setBags] = useState("");
  const [cars, setCars] = useState({ stop: "", n: "" }); // cars cleaned off, for the stop it was typed for
  const [returnFor, setReturnFor] = useState<string | null>(null); // the done stop a return visit is being added after
  const [showList, setShowList] = useState(false);
  const [msg, setMsg] = useState("");
  const [warnings, setWarnings] = useState<string[]>([]); // things the office didn't take: they stay until read
  const warn = useCallback((w: string) => {
    const l = JSON.parse(localStorage.getItem(WKEY) || "[]") as string[];
    const next = l.some((x) => x.endsWith(w)) ? l : [...l, `${new Date().toLocaleString("en-CA", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}: ${w}`];
    localStorage.setItem(WKEY, JSON.stringify(next));
    setWarnings(next);
  }, [WKEY]);
  const [note, setNote] = useState({ stop: "", text: "" }); // a note belongs to the stop it was typed for
  const [last, setLast] = useState<{ to: "COMPLETED" | "SKIPPED"; address: string } | null>(null); // the stop just finished, shown as feedback
  const [bigger, setBigger] = useState<{ stop: string; size: DriveSize; clear: boolean } | null>(null); // found bigger than booked; `clear`: clearing the booked size this time
  const [undo, setUndo] = useState<{ ids: string[]; visitId: string; back: RunStop[] } | null>(null); // the last Done or Skip, while it can be taken back
  const cam = useRef<HTMLInputElement>(null);
  const camKind = useRef<"BEFORE" | "AFTER">("AFTER");

  // Waiting to send. Someone else's, left on a shared phone, wait for them to sign in again.
  const [picked, setPicked] = useState(""), shown = useRef("");
  const queue = (): Action[] => JSON.parse(localStorage.getItem(QKEY) || "[]");
  const mine = useCallback(() => queue().filter((a) => !a.by || a.by === me), [me]);
  const myPhotos = useCallback(async () => (await photoQueue("all").catch(() => [])).filter((p) => !p.by || p.by === me), [me]);
  const countPending = useCallback(async () => setPending(mine().length + (await myPhotos()).length), [mine, myPhotos]);

  // One send at a time: a tap (or the timer) during a slow upload must not send the same photo again.
  const sending = useRef(false), again = useRef(false);
  const send = useCallback(async (poll: boolean) => {
    if (!navigator.onLine) return;
    let added = false, stale = false;
    const held = new Set<string>(); // a stop whose last step didn't go through: the ones after it wait
    for (const a of mine()) {
      if (held.has(a.visitId)) continue;
      const wait = (a.hold ?? 0) - Date.now();
      if (wait > 0 && wait <= UNDO_MS) { held.add(a.visitId); continue; } // can still be undone
      const r = await fetch("/api/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...a, at: undefined, by: undefined, address: undefined, hold: undefined, leave: undefined, agoMs: a.at ? Date.now() - a.at : undefined }) }).catch(() => null);
      if (!r) break; // still offline
      if (r.status === 401) { setMsg("Signed out. Open the app and sign in again to send your saved updates."); break; }
      const refused = r.status >= 400 && r.status < 500 && r.status !== 429; // for good: sending it again can't help
      if (!r.ok && !refused) held.add(a.visitId);
      if (r.ok || refused) localStorage.setItem(QKEY, JSON.stringify(queue().filter((x) => x.id !== a.id)));
      if (refused) {
        // Say which stop, and show the day as the office has it: this phone may have moved on from a stop that isn't done.
        const why = r.status === 404 ? "it’s no longer on your route" : (await r.json().catch(() => ({}))).error ?? "it couldn’t be applied";
        warn(`${a.address ?? "A stop"} wasn’t updated: ${why}. Tell the office.`);
        setLast(null); // not "Done" above "wasn't updated"
        stale = true;
      }
      added ||= r.ok && (a.to === "RETURN" || a.to === "SIZE");
      // Taken, but there was nothing to do: someone else had finished it, or it's off the route.
      const was = r.ok && a.to !== "RETURN" && a.to !== "SIZE" ? ((await r.json().catch(() => ({}))) as { noop?: boolean; state?: string; by?: string }) : {};
      if (was.noop && (was.by || was.state !== a.to)) {
        if (was.by) warn(`${a.address ?? "A stop"}: ${was.by} had already finished it.`);
        else if (was.state === "SKIPPED" || was.state === "CANCELLED") warn(`${a.address ?? "A stop"} is off your route: it was ${was.state === "SKIPPED" ? "skipped" : "cancelled"}.`);
        if (was.by) setLast(null);
        stale = true;
      }
    }
    // A return visit is a new stop: fetch the day again so it shows up (only once nothing is waiting to send).
    if ((added || stale || poll) && !mine().length) {
      const [day, who] = [date.slice(0, 10), date.slice(11)];
      const fresh = await fetch(`/api/run?date=${day}${who === "all" ? "&who=all" : ""}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (fresh?.stops) {
        const now = withQueued(fresh.stops, mine(), me);
        // What's on screen stays there while it's still to do and not someone else's: nothing moves under a thumb.
        const stays = (id: string) => now.some((s: RunStop) => s.visitId === id && OPEN_VISIT.includes(s.state as VisitState) && (!s.startedBy || s.startedBy === me));
        setPicked((p) => (stays(p) ? p : stays(shown.current) ? shown.current : "")); setStops(now); localStorage.setItem(`etc-run-${date}`, JSON.stringify(now)); }
    }
    for (const p of await myPhotos()) {
      const body = new FormData(); body.append("visitId", p.visitId); body.append("kind", p.kind); body.append("id", p.id); body.append("file", p.blob, "photo.jpg");
      const r = await fetch("/api/uploads", { method: "POST", body }).catch(() => null);
      if (!r) break;
      // Signed out: keep the photo and say so. Anything else the server refused for good is dropped.
      if (r.status === 401) { setMsg("Signed out. Open the app and sign in again to send your saved photos."); break; }
      if (r.status === 429) break; // too many at once: next time
      if (r.ok || r.status < 500) await photoQueue("del", p.id);
      if (!r.ok && r.status < 500) warn(`A photo wasn’t saved: ${r.status === 404 ? "its stop is no longer on your route" : (await r.json().catch(() => ({}))).error ?? "it was refused"}. Tell the office.`);
    }
    await countPending();
  }, [countPending, date, me, mine, myPhotos, warn]);
  const flush = useCallback(async (poll = false) => {
    if (sending.current) { again.current = true; return; }
    sending.current = true;
    try { do { again.current = false; await send(poll); } while (again.current); } finally { sending.current = false; }
  }, [send]);

  // Fresh stops when online; the last copy when not.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reading the saved offline copy once on mount
    setAutoText(localStorage.getItem(PKEY) === "1");
    setWarnings(JSON.parse(localStorage.getItem(WKEY) || "[]"));
    const saved = localStorage.getItem(cacheKey);
    if (!navigator.onLine && saved) setStops(JSON.parse(saved));
    else { const now = withQueued(initial, mine(), me); setStops(now); localStorage.setItem(cacheKey, JSON.stringify(now)); } // a reload on a weak signal keeps what hasn't sent yet
    const up = () => { setOnline(true); void flush(); };
    const down = () => setOnline(false);
    setOnline(navigator.onLine);
    window.addEventListener("online", up); window.addEventListener("offline", down);
    // What others did since: every half minute, and when the phone is picked up again.
    const seen = () => {
      // Put away: send now, there may be no later.
      if (document.hidden) { localStorage.setItem(QKEY, JSON.stringify(queue().map((a) => (a.hold ? { ...a, hold: 0 } : a)))); setUndo(null); void flush(); } else void flush(true);
    };
    document.addEventListener("visibilitychange", seen);
    const t = setInterval(() => void flush(true), 30_000);
    void flush();
    return () => { window.removeEventListener("online", up); window.removeEventListener("offline", down); document.removeEventListener("visibilitychange", seen); clearInterval(t); };
  }, [cacheKey, initial, flush, me, mine, WKEY]);

  const open = useMemo(() => stops.filter((s) => !["COMPLETED", "SKIPPED"].includes(s.state)), [stops]);
  // Whatever was added or moved above it; one picked from the list comes first.
  const cur = currentStop(stops, me, picked);
  useEffect(() => { shown.current = cur?.visitId ?? ""; }, [cur?.visitId]);
  // The next stop's Done sits where the last one's was: a double tap must not finish both.
  const [settled, setSettled] = useState(cur?.visitId);
  useEffect(() => { const t = setTimeout(() => setSettled(cur?.visitId), 900); return () => clearTimeout(t); }, [cur?.visitId]);
  const settling = settled !== cur?.visitId;
  // The next stop starts at the top: after Done the page was left scrolled to where the last one ended.
  const stopCard = useRef<HTMLElement>(null), lastStop = useRef(cur?.visitId);
  useEffect(() => {
    if (lastStop.current === cur?.visitId) return;
    lastStop.current = cur?.visitId;
    stopCard.current?.scrollIntoView({ block: "start" });
  }, [cur?.visitId]);
  useEffect(() => {
    if (!undo) return;
    const t = setTimeout(() => { setUndo(null); void flush(); }, UNDO_MS + 50);
    return () => clearTimeout(t);
  }, [undo, flush]);
  async function takeBack() {
    if (!undo) return;
    const still = queue().some((a) => a.id === undo.ids[0] && (a.hold ?? 0) > Date.now());
    setUndo(null);
    if (!still) return setMsg("That was already sent. Tell the office.");
    localStorage.setItem(QKEY, JSON.stringify(queue().filter((a) => !undo.ids.includes(a.id))));
    const next = stops.map((s) => undo.back.find((b) => b.visitId === s.visitId) ?? s);
    setStops(next);
    localStorage.setItem(cacheKey, JSON.stringify(next));
    setLast(null);
    setPicked(undo.visitId);
    await countPending();
  }
  const iceMelt = cur ? (melt.stop === cur.visitId ? melt.on : cur.iceMelt) : false; // ordered = ticked to start with
  const carsDone = cur && cars.stop === cur.visitId ? cars.n : String(cur?.cars ?? "");
  const done = stops.length - open.length;
  const n = (v: number) => v.toLocaleString("en-CA");

  /** One more trip to a stop that's done (the plough buried the driveway end). It lands on today's route. */
  async function addReturn(s: RunStop, billable: boolean) {
    localStorage.setItem(QKEY, JSON.stringify([...queue(), { id: crypto.randomUUID(), visitId: s.visitId, to: "RETURN" as const, billable, by: me, address: s.address }]));
    setReturnFor(null);
    setMsg(`Return visit added for ${s.address}${navigator.onLine ? "" : " (shows up when you have signal)"}`);
    await countPending();
    void flush();
  }
  async function act(s: RunStop, to: Exclude<Action["to"], "RETURN" | "SIZE">, extra: Partial<Action> = {}) {
    const over = to === "COMPLETED" || to === "SKIPPED";
    const a: Action = { id: crypto.randomUUID(), visitId: s.visitId, to, at: Date.now(), by: me, address: s.address, ...(over ? { hold: Date.now() + UNDO_MS } : {}), ...extra };
    const ids = [a.id], back = [s];
    const add = (x: Action) => localStorage.setItem(QKEY, JSON.stringify([...queue(), x]));
    // On this phone first, at once: the location can take a few seconds, and the next tap builds on this one.
    add(a);
    let next = stops.map((x) => (x.visitId === s.visitId ? { ...x, state: to, startedBy: me } : x));
    if (over) { setLast({ to, address: s.address }); setMsg(""); }
    // Finishing a stop can text the next client "on my way": the one this screen goes to.
    if ((to === "COMPLETED" || to === "SKIPPED") && autoText) {
      const up = currentStop(next, me, picked);
      if (up && up.state === "SCHEDULED") { const go = crypto.randomUUID(); ids.push(go); back.push(up); add({ id: go, visitId: up.visitId, to: "EN_ROUTE", at: Date.now(), by: me, address: up.address, hold: a.hold }); next = next.map((x) => (x.visitId === up.visitId ? { ...x, state: "EN_ROUTE", startedBy: me } : x)); }
    }
    if (to === "COMPLETED" && bigger?.stop === s.visitId && bigger.clear) { const z = crypto.randomUUID(); ids.push(z); add({ id: z, visitId: s.visitId, to: "SIZE", size: bigger.size, at: Date.now(), by: me, address: s.address, hold: a.hold }); } // after it: asked for next time
    setStops(next);
    setUndo(over ? { ids, visitId: s.visitId, back } : null);
    localStorage.setItem(cacheKey, JSON.stringify(next));
    setDepth(""); setBags("");
    await countPending();
    const pos = to === "COMPLETED" || to === "IN_PROGRESS" ? await where() : null;
    if (pos) localStorage.setItem(QKEY, JSON.stringify(queue().map((x) => (x.id === a.id ? { ...x, ...pos } : x))));
    void flush();
  }
  /** What the driveway is. Bigger than booked asks first what they're doing about it; anything else is just saved. */
  async function confirmSize(s: RunStop, size: DriveSize, leave = false) {
    localStorage.setItem(QKEY, JSON.stringify([...queue(), { id: crypto.randomUUID(), visitId: s.visitId, to: "SIZE" as const, size, leave, by: me, address: s.address }]));
    setBigger(null);
    const next = leave ? stops.filter((x) => x.visitId !== s.visitId) : stops.map((x) => (x.visitId === s.visitId ? { ...x, size: null } : x));
    setStops(next);
    localStorage.setItem(cacheKey, JSON.stringify(next));
    setLast(null);
    setMsg(leave ? `${s.address}: the client is being asked. It comes back to your route if they say yes.` : `${SIZE_WORD[size]} driveway saved for ${s.address}.`);
    await countPending();
    void flush();
  }
  async function addPhoto(files: FileList | null) {
    if (!files?.length || !cur) return;
    for (const f of files) await photoQueue("add", { id: crypto.randomUUID(), visitId: cur.visitId, by: me, kind: camKind.current, blob: await shrink(f) });
    if (cam.current) cam.current.value = "";
    setMsg(`${camKind.current === "BEFORE" ? "Before" : "After"} photo saved${navigator.onLine ? "" : " (sends when you have signal)"}`);
    await countPending();
    void flush();
  }

  const nav = (s: RunStop) => `https://www.google.com/maps/dir/?api=1&destination=${s.lat != null ? `${s.lat},${s.lng}` : encodeURIComponent(s.address + ", Calgary")}`;
  // Night presentation (the runner is used before dawn): white on navy, one emerald "Done", amber for anything to watch.
  const tileBase = "flex min-h-14 items-center justify-center gap-2 rounded-xl border px-3 text-base font-semibold hover:bg-white/10 active:bg-white/15 focus-visible:outline-sky";
  const tile = `${tileBase} border-white/20 bg-white/[0.06] text-white`;
  const tileNext = `${tileBase} border-sky bg-sky/10 text-sky`; // the step that comes next in the sequence
  const field = "h-14 w-full rounded-xl border border-white/25 bg-white px-3 text-xl text-night tabular-nums focus-visible:outline-sky";
  const stateWord = (s: string) => (s === "COMPLETED" ? "Done" : s === "SKIPPED" ? "Skipped" : s === "EN_ROUTE" ? "On the way" : s === "IN_PROGRESS" ? "On site" : "");
  return (
    // Phones: one column. From `lg` up the current stop sits on the left and the list of stops, always open, on the right.
    <div className="mx-auto max-w-lg text-white lg:grid lg:max-w-none lg:grid-cols-2 lg:items-start lg:gap-6">
     <div className="min-w-0 space-y-3">
      <div>
        <div className="mb-1.5 flex items-center justify-between gap-3 text-sm tabular-nums text-white/70">
          <span>{cur ? `${n(open.length)} stop${open.length === 1 ? "" : "s"} left` : `All ${n(stops.length)} done`}{cur && <span className="text-white/60"> · {n(done)} finished</span>}</span>
          <span role="status" className={`inline-flex items-center gap-1.5 ${online ? "" : "font-semibold text-amber-300"}`}>
            {online ? <span className={`size-2 rounded-full ${pending > 0 ? "bg-sky" : "bg-emerald-400"}`} aria-hidden /> : <WifiOff className="size-4" aria-hidden />}
            {online ? (pending > 0 ? `Sending ${n(pending)} saved update${pending === 1 ? "" : "s"}…` : "Online") : pending > 0 ? `No signal · ${n(pending)} saved on this phone` : "No signal · saves on this phone"}
          </span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-white/15" role="progressbar" aria-label="Stops finished" aria-valuemin={0} aria-valuemax={stops.length} aria-valuenow={done}>
          <div className="h-full rounded-full bg-emerald-400 transition-all" style={{ width: `${stops.length ? (done / stops.length) * 100 : 0}%` }} />
        </div>
      </div>
      {last && (
        <p className={`flex items-center gap-2 rounded-xl border px-3 py-2.5 text-sm font-semibold ${last.to === "COMPLETED" ? "border-emerald-400/40 bg-emerald-400/15 text-emerald-200" : "border-white/20 bg-white/10 text-white"}`} aria-live="polite">
          {last.to === "COMPLETED" ? <Check className="size-4 shrink-0" aria-hidden /> : <SkipForward className="size-4 shrink-0" aria-hidden />}
          <span className="min-w-0">{last.to === "COMPLETED" ? "Done" : "Skipped"}: {last.address}</span>
          {undo && <button type="button" onClick={takeBack} className="-my-2 ml-auto inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-lg px-2 font-semibold underline underline-offset-2 hover:text-white focus-visible:outline-sky"><RotateCcw className="size-4" aria-hidden />Undo</button>}
        </p>
      )}
      {warnings.length > 0 && (
        <div role="alert" className="rounded-xl bg-amber-300 p-3 text-base font-medium text-amber-950">
          <ul className="space-y-1.5">{warnings.map((w) => <li key={w} className="[overflow-wrap:anywhere]">{w}</li>)}</ul>
          <button type="button" onClick={() => { localStorage.removeItem(WKEY); setWarnings([]); }} className="mt-1 min-h-11 rounded-lg font-semibold underline underline-offset-2 focus-visible:outline-amber-950">OK, got it</button>
        </div>
      )}
      {msg && <p className="rounded-xl border border-white/20 bg-white/10 px-3 py-2.5 text-sm font-medium" aria-live="polite">{msg}</p>}

      {cur ? (
        <section ref={stopCard} className="scroll-mt-20 rounded-2xl border border-white/10 bg-navy p-4" aria-label="Current stop">
          <div className="flex items-start justify-between gap-2 text-sm font-medium text-sky">
            <p>{[cur.time, cur.communityName].filter(Boolean).join(" · ") || "Next stop"}</p>
            {stateWord(cur.state) && <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-sky/20 px-2.5 py-0.5 text-xs font-semibold"><span className="size-1.5 rounded-full bg-sky" aria-hidden />{stateWord(cur.state)}</span>}
          </div>
          <h2 className="mt-1 font-display text-[1.9rem] font-semibold leading-[1.15] text-white [overflow-wrap:anywhere]">{cur.address}</h2>
          <p className="mt-1.5 text-base text-white/80">{cur.client} · {cur.job}{cur.usualMin != null && <span className="text-white/60"> · usually {cur.usualMin} min</span>}</p>

          {(cur.gate || cur.access || cur.pets || cur.hazards) && (
            <div className="mt-3 flex gap-2.5 rounded-xl bg-amber-300 p-3 text-base text-amber-950">
              <TriangleAlert className="mt-0.5 size-5 shrink-0" aria-hidden />
              <ul className="min-w-0 space-y-1.5 font-medium">
                {cur.gate && <li><span className="font-semibold">Gate:</span> {cur.gate}</li>}{cur.access && <li>{cur.access}</li>}{cur.pets && <li><span className="font-semibold">Pets:</span> {cur.pets}</li>}{cur.hazards && <li><span className="font-semibold">Careful:</span> {cur.hazards}</li>}
              </ul>
            </div>
          )}
          {cur.size && (
            <div className="mt-3 rounded-xl border border-sky/40 bg-sky/10 p-3" role="group" aria-label="Driveway size">
              {bigger?.stop !== cur.visitId ? <>
                <p className="text-base font-semibold">How big is this driveway?</p>
                <p className="text-sm text-white/75">Booked as {SIZE_WORD[cur.size.booked].toLowerCase()}. Count the cars that fit when it’s cleared.</p>
                <div className="mt-2 grid grid-cols-3 gap-2">
                  {SIZE_ORDER.map((z) => (
                    <button key={z} type="button" onClick={() => (cur.size!.asks && SIZE_ORDER.indexOf(z) > SIZE_ORDER.indexOf(cur.size!.booked) ? setBigger({ stop: cur.visitId, size: z, clear: false }) : void confirmSize(cur, z))}
                      className={`flex min-h-14 flex-col items-center justify-center rounded-xl border px-1 py-2 text-center leading-tight hover:bg-white/10 focus-visible:outline-sky ${z === cur.size!.booked ? "border-sky text-sky" : "border-white/20 text-white"}`}>
                      <span className="text-base font-semibold">{SIZE_WORD[z]}</span><span className="text-xs text-white/75">{SIZE_HINT[z]}</span>
                    </button>
                  ))}
                </div>
              </> : bigger.clear ? <>
                <p className="text-base font-semibold">Clear only the booked {SIZE_WORD[cur.size.booked].toLowerCase()} size, plus the front walk and steps.</p>
                <p className="text-sm text-white/75">It’s charged as booked. The client is asked about the bigger size for next time.</p>
                <button type="button" onClick={() => setBigger(null)} className="mt-1 min-h-11 rounded-lg text-sm font-semibold text-sky underline underline-offset-2 focus-visible:outline-sky">Change</button>
              </> : <>
                <p className="text-base font-semibold">{SIZE_WORD[bigger.size]}, but booked as {SIZE_WORD[cur.size.booked].toLowerCase()}. The client has to OK the price first.</p>
                <p className="text-sm text-white/75">{bigger.size === "OVERSIZED" ? "The office sends them a quote." : "They get it by text or email now."}{cur.phone && " You can call them too: the stop comes back here as soon as they accept."}</p>
                <div className="mt-2 grid gap-2">
                  <button type="button" onClick={() => void confirmSize(cur, bigger.size, true)} className={tile}>Ask the client and move on</button>
                  <button type="button" onClick={() => setBigger({ ...bigger, clear: true })} className={tile}>Clear the booked size now</button>
                  <button type="button" onClick={() => setBigger(null)} className="min-h-11 rounded-lg text-sm font-semibold text-white/75 hover:text-white focus-visible:outline-sky">Back</button>
                </div>
              </>}
            </div>
          )}
          {cur.isRedo && <p className="mt-3 rounded-xl border border-sky/40 bg-sky/10 p-3 text-sm font-medium">Redo: the client wasn’t happy last time.{cur.redoReason ? ` ${cur.redoReason}` : ""}</p>}
          {cur.isReturn && <p className="mt-3 rounded-xl border border-sky/40 bg-sky/10 p-3 text-sm font-medium">Return visit: we’ve already been here this storm. Clear what came back (usually the driveway end).</p>}
          {cur.extras?.length > 0 && <p className="mt-3 rounded-xl border border-sky/40 bg-sky/10 p-3 text-sm font-medium">Also this visit: {cur.extras.join(", ")}</p>}

          <div className="mt-4 grid grid-cols-2 gap-2">
            <a href={nav(cur)} target="_blank" rel="noreferrer" className={`${tile} ${cur.phone ? "" : "col-span-2"}`}><Navigation className="size-5" aria-hidden />Navigate</a>
            {cur.phone && <a href={`tel:${cur.phone}`} className={tile}><Phone className="size-5" aria-hidden />Call</a>}
            <button type="button" onClick={() => { camKind.current = "BEFORE"; cam.current?.click(); }} className={tile}><Camera className="size-5" aria-hidden />Before photo</button>
            <button type="button" onClick={() => { camKind.current = "AFTER"; cam.current?.click(); }} className={tile}><Camera className="size-5" aria-hidden />After photo</button>
            {cur.more && <a href={`/stop/${cur.visitId}`} className={`${tile} col-span-2`}><ClipboardCheck className="size-5" aria-hidden />Checklist and signature</a>}
          </div>
          <input ref={cam} type="file" accept="image/*" capture="environment" multiple className="sr-only" tabIndex={-1} aria-hidden onChange={(e) => addPhoto(e.target.files)} />

          <div className="mt-4 border-t border-white/10 pt-4">
            {(cur.state === "SCHEDULED" || cur.state === "EN_ROUTE") && (
              <div className="mb-3 grid grid-cols-2 gap-2">
                {cur.state === "SCHEDULED" && <button type="button" onClick={() => act(cur, "EN_ROUTE")} className={tileNext}><Truck className="size-5" aria-hidden />On my way</button>}
                <button type="button" onClick={() => act(cur, "IN_PROGRESS")} className={cur.state === "EN_ROUTE" ? `${tileNext} col-span-2` : tile}><MapPin className="size-5" aria-hidden />Arrived</button>
              </div>
            )}
            {cur.snow && (
              <div className="mb-3 grid grid-cols-2 gap-2">
                <label className="block text-sm font-medium text-white/80">Snow depth (cm)
                  <input inputMode="numeric" value={depth} onChange={(e) => setDepth(e.target.value.replace(/\D/g, ""))} placeholder="cm" className={`${field} mt-1`} /></label>
                <div>
                  <span className="block text-sm font-medium text-white/80" aria-hidden>Ice melt</span>
                  <label className={`${tileBase} mt-1 justify-start text-white ${iceMelt ? "border-emerald-400 bg-emerald-400/15" : "border-white/20 bg-white/[0.06]"}`}><input type="checkbox" checked={iceMelt} onChange={(e) => setMelt({ stop: cur.visitId, on: e.target.checked })} className="size-6 accent-emerald-400" />Put down</label>
                </div>
                {iceMelt && <label className="col-span-2 block text-sm font-medium text-white/80">Bags of ice melt used
                  <input inputMode="decimal" value={bags} onChange={(e) => setBags(e.target.value.replace(/[^\d.]/g, ""))} placeholder="0.5" className={`${field} mt-1`} /></label>}
              </div>
            )}
            {cur.cars > 0 && (
              <label className="mb-3 block text-sm font-medium text-white/80">Cars cleaned off (of {cur.cars})
                <input inputMode="numeric" value={carsDone} onChange={(e) => setCars({ stop: cur.visitId, n: e.target.value.replace(/\D/g, "").slice(0, 3) })} className={`${field} mt-1`} /></label>
            )}
            {cur.needs && <p className="mb-3 rounded-xl bg-amber-300 p-3 text-base font-medium text-amber-950">Before Done: {cur.needs}. <a href={`/stop/${cur.visitId}`} className="inline-flex min-h-11 items-center font-semibold underline underline-offset-2">Open it</a>{!online && " It needs signal, so you can go to another stop and come back."}</p>}
            <button type="button" disabled={settling || !!cur.needs} onClick={() => act(cur, "COMPLETED", { ...(cur.cars > 0 && carsDone !== "" ? { carsCleared: Math.min(cur.cars, Number(carsDone)) } : {}), depthCm: depth ? Number(depth) : null, iceMeltApplied: cur.snow ? iceMelt : null, iceMeltBags: cur.snow && iceMelt && Number(bags) > 0 ? Math.min(999, Number(bags)) : null })}
              className="flex min-h-16 w-full items-center justify-center gap-2 rounded-xl bg-emerald-400 text-xl font-semibold text-night hover:bg-emerald-300 active:bg-emerald-500 focus-visible:outline-white disabled:opacity-60"><Check className="size-6" aria-hidden />Done</button>
          </div>

          {/* Its own per stop: left open, it must not be waiting under the thumb on the next one. */}
          <details key={cur.visitId} className="group mt-3">
            <summary className="flex min-h-12 list-none items-center justify-center gap-2 rounded-xl text-base font-medium text-white/75 hover:bg-white/5 hover:text-white focus-visible:outline-sky"><SkipForward className="size-4" aria-hidden />Skip this stop<ChevronDown className="size-4 transition group-open:rotate-180" aria-hidden /></summary>
            <p className="mt-2 text-sm text-white/70">Pick why. The office sees the reason and your note.</p>
            <input value={note.stop === cur.visitId ? note.text : ""} onChange={(e) => setNote({ stop: cur.visitId, text: e.target.value })} maxLength={500} placeholder="Note for the office (optional)" aria-label="Note for the office (optional)" className="mt-2 min-h-12 w-full rounded-xl border border-white/25 bg-white px-3 text-base text-night focus-visible:outline-sky" />
            <div className="mt-2 grid grid-cols-2 gap-2">
              {/* "Other" is the crew's way to say the job is bigger than its price: that wording stays theirs. */}
              {([["ALREADY_CLEARED", SKIP_LABEL.ALREADY_CLEARED], ["BLOCKED_BY_CAR", SKIP_LABEL.BLOCKED_BY_CAR], ["NO_ACCESS", SKIP_LABEL.NO_ACCESS], ["CLIENT_CANCELLED", SKIP_LABEL.CLIENT_CANCELLED], ["OTHER", "Too big for the price"]] as const).filter(([k]) => k !== "ALREADY_CLEARED" || cur.snow).map(([k, l]) => (
                <button type="button" key={k} disabled={settling} onClick={() => { act(cur, "SKIPPED", { skipReason: k, ...(note.stop === cur.visitId && note.text.trim() ? { skipNote: note.text.trim() } : {}) }); }} className={`${tile} text-center leading-tight last:odd:col-span-2`}>{l}</button>
              ))}
            </div>
          </details>
        </section>
      ) : (
        <section className="rounded-2xl border border-emerald-400/40 bg-emerald-400/15 p-6 text-center">
          <Check className="mx-auto size-8 text-emerald-300" aria-hidden />
          <p className="mt-2 font-display text-2xl font-semibold text-white">All done</p>
          <p className="mt-1 text-base tabular-nums text-white/80">{n(stops.length)} stop{stops.length === 1 ? "" : "s"} finished.</p>
        </section>
      )}
     </div>

     <div className="mt-3 min-w-0 space-y-3 lg:mt-0">
      <label className="flex min-h-14 items-center gap-3 rounded-xl border border-white/10 bg-navy px-4 py-3 text-sm text-white/90"><input type="checkbox" checked={autoText} onChange={(e) => { setAutoText(e.target.checked); localStorage.setItem(PKEY, e.target.checked ? "1" : "0"); }} className="size-6 shrink-0 accent-emerald-400" />When I finish a stop, text the next client “on my way”</label>
      <button type="button" onClick={() => setShowList(!showList)} aria-expanded={showList} className="flex min-h-14 w-full lg:hidden items-center justify-between rounded-xl border border-white/10 bg-navy px-4 text-base font-semibold text-white hover:bg-white/10 focus-visible:outline-sky">
        <span>All stops <span className="font-normal tabular-nums text-white/60">({n(stops.length)})</span></span><ChevronDown className={`size-5 transition ${showList ? "rotate-180" : ""}`} aria-hidden />
      </button>
      <h2 className="hidden px-1 pt-1 font-display text-[0.95rem] font-semibold lg:block">All stops <span className="font-sans font-normal tabular-nums text-white/60">({n(stops.length)})</span></h2>
      {/* Behind its button on a phone; always there on a wide screen, scrolling inside itself when the day is long. */}
        <ol className={`divide-y divide-white/10 rounded-xl border border-white/10 bg-navy text-sm lg:block lg:max-h-[calc(100dvh-18rem)] lg:overflow-y-auto ${showList ? "" : "hidden"}`}>
          {stops.map((s, i) => (
            <li key={s.visitId} className={`px-4 py-3 ${s.visitId === cur?.visitId ? "bg-white/10" : ""}`} aria-current={s.visitId === cur?.visitId ? "step" : undefined}>
              <div className="flex items-start justify-between gap-3">
                <span className={`min-w-0 ${s.visitId === cur?.visitId ? "font-semibold text-white" : s.state === "COMPLETED" || s.state === "SKIPPED" ? "text-white/60" : "text-white/90"}`}><span className="tabular-nums">{n(i + 1)}.</span> {s.address}{s.isReturn && " (return visit)"}{s.usualMin != null && <span className="font-normal text-white/60"> · usually {s.usualMin} min</span>}</span>
                {stateWord(s.state) && <span className={`inline-flex shrink-0 items-center gap-1 text-xs font-semibold ${s.state === "COMPLETED" ? "text-emerald-300" : s.state === "SKIPPED" ? "text-white/60" : "text-sky"}`}>{s.state === "COMPLETED" && <Check className="size-3.5" aria-hidden />}{stateWord(s.state)}</span>}
              </div>
              {s.visitId !== cur?.visitId && open.includes(s) && <button type="button" onClick={() => { setPicked(s.visitId); setShowList(false); setDepth(""); setBags(""); }} className="mt-1 inline-flex min-h-11 items-center rounded-lg text-sm font-semibold text-sky hover:text-white focus-visible:outline-sky">Go to this stop<span className="sr-only">: {s.address}, {s.client}</span></button>}
              {/* Done storm stops can get one more trip. Crew pick whether it's billable; the office sets what that costs. */}
              {s.state === "COMPLETED" && s.storm && (returnFor === s.visitId ? (
                <div className="mt-2">
                  <p className="mb-2 text-sm text-white/80">Return visit for this address:</p>
                  <div className="grid grid-cols-3 gap-2">
                    <button type="button" onClick={() => addReturn(s, false)} className={tile}>Included</button>
                    <button type="button" onClick={() => addReturn(s, true)} className={tile}>Billable</button>
                    <button type="button" onClick={() => setReturnFor(null)} className="min-h-14 rounded-xl text-base font-medium text-white/70 hover:bg-white/5 hover:text-white focus-visible:outline-sky">Cancel</button>
                  </div>
                </div>
              ) : <button type="button" onClick={() => setReturnFor(s.visitId)} className="mt-1 inline-flex min-h-11 items-center gap-1.5 rounded-lg text-sm font-semibold text-sky hover:text-white focus-visible:outline-sky"><RotateCcw className="size-4" aria-hidden />Plough came back? Add a return visit</button>)}
            </li>
          ))}
        </ol>
     </div>
    </div>
  );
}
