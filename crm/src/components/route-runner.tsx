"use client";
// Storm-day route runner: the next stop big, glove-sized buttons, navigation, photos. Works offline: stops are kept on
// the phone, and actions/photos queue up and send themselves when signal comes back.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Camera, Check, ChevronDown, ClipboardCheck, MapPin, Navigation, Phone, RotateCcw, SkipForward, TriangleAlert, Truck, WifiOff } from "lucide-react";
import type { RunStop } from "@/server/runner";
import type { DriveSize, VisitState } from "@/generated/prisma/client";
import { OPEN_VISIT, SKIP_LABEL } from "@/server/status/visit";
import { stamped } from "@/server/ops/route-pace";
import { filled, withPhotos } from "@/server/ops/stop-forms";
import { PaceLine } from "./pace-line";
import { clearWarnings, myActions, myPhotos, photoQueue, queue, holding, holdUntil, release, runner, sendWaiting, setQueue, SIGNATURE, UNDO_MS, WARNED, warnings as savedWarnings, type Action } from "./run-queue";
import { StopForms, type FormPart } from "./stop-forms";
import { BillLines, TakePayment, money, owing } from "./stop-bill";

const SIZE_WORD = { STANDARD: "Standard", LARGE: "Large", OVERSIZED: "Oversized" } as const, SIZE_HINT = { STANDARD: "1–2 cars", LARGE: "3 or more cars", OVERSIZED: "Acreage, lane" } as const;
const SIZE_ORDER: DriveSize[] = ["STANDARD", "LARGE", "OVERSIZED"];
const PKEY = "etc-run-autotext", DUE = "etc:run-due";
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
export const withQueued = (stops: RunStop[], q: Action[], me: string) => q.reduce((l, a) => (a.to === "RETURN" ? l : a.to === "CHECKLIST" || a.to === "SIGN" ? l.map((s) => (s.visitId === a.visitId ? filled(s, a) : s)) : a.to === "SIZE" ? (a.leave ? l.filter((s) => s.visitId !== a.visitId) : l.map((s) => (s.visitId === a.visitId ? { ...s, size: null } : s))) : l.map((s) => (s.visitId === a.visitId && !["COMPLETED", "SKIPPED"].includes(s.state) ? { ...s, state: a.to, startedBy: me, ...stamped(a.to, a.at, me) } : s))), stops);
/** The stop to show: one picked, else where I am, else where I'm heading (not where someone else is), else the first. */
export const currentStop = (stops: RunStop[], me: string, picked: string) => {
  const open = stops.filter((s) => !["COMPLETED", "SKIPPED"].includes(s.state)), at = (state: string) => open.find((s) => s.state === state && s.startedBy === me);
  return open.find((s) => s.visitId === picked) ?? at("IN_PROGRESS") ?? at("EN_ROUTE") ?? open.find((s) => !s.startedBy || s.startedBy === me) ?? open[0];
};
/** A list row's second line: when, what, and what to know before getting there. A return visit says so beside its address. */
export const rowDetail = (s: RunStop) => [s.time, !s.isReturn && s.job, s.gate && `Gate ${s.gate}`, s.hazards && `Careful: ${s.hazards}`, ...(s.extras ?? [])].filter(Boolean).join(" · ");
// Location is a nice-to-have: never let a pending permission prompt (where the API's timeout doesn't run) block a tap.
const where = () => new Promise<{ lat: number; lng: number } | null>((r) => {
  setTimeout(() => r(null), 4000);
  if (!navigator.geolocation) return r(null);
  navigator.geolocation.getCurrentPosition((p) => r({ lat: p.coords.latitude, lng: p.coords.longitude }), () => r(null), { timeout: 4000, maximumAge: 60_000 });
});

export function RouteRunner({ date, initial, me, today = false }: { date: string; initial: RunStop[]; me: string; today?: boolean }) {
  const cacheKey = `etc-run-${date}`;
  const [stops, setStops] = useState<RunStop[]>(initial);
  const [online, setOnline] = useState(true);
  const [pending, setPending] = useState(0);
  const [autoText, setAutoText] = useState(false);
  const [depth, setDepth] = useState("");
  const [askDepth, setAskDepth] = useState(""); // the stop where Done was tapped with no depth, and it wants one
  const depthBox = useRef<HTMLInputElement>(null);
  const [melt, setMelt] = useState({ stop: "", on: false }); // ice melt put down, for the stop it was ticked for
  const [bags, setBags] = useState("");
  const [cars, setCars] = useState({ stop: "", n: "" }); // cars cleaned off, for the stop it was typed for
  const [returnFor, setReturnFor] = useState<string | null>(null); // the done stop a return visit is being added after
  const [showList, setShowList] = useState(false);
  const [msg, setMsg] = useState("");
  const [warnings, setWarnings] = useState<string[]>([]); // things the office didn't take: they stay until read
  const [note, setNote] = useState({ stop: "", text: "" }); // a note belongs to the stop it was typed for
  const [last, setLast] = useState<{ to: "COMPLETED" | "SKIPPED"; address: string; asked?: string } | null>(null); // the stop just finished (`asked`: left for the client's OK instead), shown as feedback
  const [bigger, setBigger] = useState<{ stop: string; size: DriveSize; clear: boolean } | null>(null); // found bigger than booked; `clear`: clearing the booked size this time
  const [undo, setUndo] = useState<{ ids: string[]; visitId: string; back: RunStop[]; depth: string; bags: string; was?: RunStop[] } | null>(null); // the last Done, Skip or "ask the client", while it can be taken back (`was`: the route before a stop left it)
  const [forms, setForms] = useState(""); // the stop whose checklist and signature are open
  const [payFor, setPayFor] = useState(""); // the done stop payment is being taken for
  const cam = useRef<HTMLInputElement>(null);
  const camKind = useRef<"BEFORE" | "AFTER">("AFTER");

  // Waiting to send. Someone else's, left on a shared phone, wait for them to sign in again.
  const [picked, setPicked] = useState(""), shown = useRef("");
  useEffect(() => { runner.open = true; return () => { runner.open = false; }; }, []);
  const mine = useCallback(() => myActions(me), [me]);
  const countPending = useCallback(async () => setPending(myActions(me).length + (await myPhotos(me)).length), [me]);
  const nextSend = useRef<ReturnType<typeof setTimeout> | undefined>(undefined), polling = useRef(false);
  const flush = useCallback(async (poll = false) => {
    polling.current ||= poll;
    const r = await sendWaiting(me);
    if (r.signedOut) setMsg("Signed out. Open the app and sign in again to send your saved updates.");
    if (r.refused) setLast(null); // not "Done" above "wasn't updated"
    // What others did, and what was just added or refused: the day as the office has it (once nothing is waiting to send).
    if ((r.changed || polling.current) && navigator.onLine && !mine().length) {
      polling.current = false;
      const [day, who] = [date.slice(0, 10), date.slice(11)];
      const fresh = await fetch(`/api/run?date=${day}${who === "all" ? "&who=all" : ""}`).then((x) => (x.ok ? x.json() : null)).catch(() => null);
      if (fresh?.stops) {
        const now = withPhotos(withQueued(fresh.stops, mine(), me), await myPhotos(me));
        // What's on screen stays there while it's still to do and not someone else's: nothing moves under a thumb.
        const stays = (id: string) => now.some((s: RunStop) => s.visitId === id && OPEN_VISIT.includes(s.state as VisitState) && (!s.startedBy || s.startedBy === me));
        setPicked((p) => (stays(p) ? p : stays(shown.current) ? shown.current : ""));
        setStops(now);
        localStorage.setItem(`etc-run-${date}`, JSON.stringify(now));
      }
    }
    // One that can still be undone goes by itself when its few seconds are up, whatever is tapped meanwhile.
    const next = Math.min(...mine().map(holding).filter(Boolean));
    clearTimeout(nextSend.current);
    if (Number.isFinite(next)) nextSend.current = setTimeout(() => window.dispatchEvent(new Event(DUE)), next + 50);
    await countPending();
  }, [countPending, date, me, mine]);

  // Fresh stops when online; the last copy when not.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reading the saved offline copy once on mount
    setAutoText(localStorage.getItem(PKEY) === "1");
    const warned = () => setWarnings(savedWarnings(me));
    warned();
    window.addEventListener(WARNED, warned);
    const due = () => void flush();
    window.addEventListener(DUE, due);
    const saved = localStorage.getItem(cacheKey);
    if (!navigator.onLine && saved) setStops(JSON.parse(saved));
    else {
      const now = withQueued(initial, mine(), me); setStops(now); localStorage.setItem(cacheKey, JSON.stringify(now)); // a reload on a weak signal keeps what hasn't sent yet
      void myPhotos(me).then((p) => { if (p.some((x) => x.caption)) setStops((l) => withPhotos(l, p)); }); // and a checklist's photos
    }
    const up = () => { setOnline(true); setUndo(null); void flush(); };
    const down = () => setOnline(false);
    setOnline(navigator.onLine);
    window.addEventListener("online", up); window.addEventListener("offline", down);
    // What others did since: every half minute, and when the phone is picked up again.
    const seen = () => {
      // Put away: send now, there may be no later.
      if (document.hidden) { release(); setUndo(null); void flush(); } else poll();
    };
    // Left open over midnight, today's route becomes the new day's.
    const poll = () => { if (today && navigator.onLine && new Intl.DateTimeFormat("en-CA", { timeZone: "America/Edmonton" }).format(new Date()) !== date.slice(0, 10) && !sessionStorage.getItem(`etc-run-reloaded-${date}`)) { sessionStorage.setItem(`etc-run-reloaded-${date}`, "1"); location.reload(); } // once: a phone with the wrong date must not reload for ever
      else void flush(true); };
    document.addEventListener("visibilitychange", seen);
    const t = setInterval(poll, 30_000);
    void flush();
    return () => { window.removeEventListener("online", up); window.removeEventListener("offline", down); document.removeEventListener("visibilitychange", seen); window.removeEventListener(WARNED, warned); window.removeEventListener(DUE, due); clearInterval(t); };
  }, [cacheKey, date, initial, flush, me, mine, today]);

  const open = useMemo(() => stops.filter((s) => !["COMPLETED", "SKIPPED"].includes(s.state)), [stops]);
  // Whatever was added or moved above it; one picked from the list comes first.
  const cur = currentStop(stops, me, picked);
  const noted = open.filter((s) => s.notes && s.visitId !== cur?.visitId).length; // stops still to come with notes for the crew
  useEffect(() => { shown.current = cur?.visitId ?? ""; }, [cur?.visitId]);
  // The next stop's Done sits where the last one's was: a double tap must not finish both.
  // (And "Arrived" moves to where "On my way" was.)
  const at = cur ? `${cur.visitId}:${cur.state}` : "";
  const [settled, setSettled] = useState(at);
  useEffect(() => { const t = setTimeout(() => setSettled(at), 900); return () => clearTimeout(t); }, [at]);
  const settling = settled !== at;
  // The next stop starts at the top: after Done the page was left scrolled to where the last one ended.
  const stopCard = useRef<HTMLElement>(null), lastStop = useRef(cur?.visitId);
  useEffect(() => {
    if (lastStop.current === cur?.visitId) return;
    lastStop.current = cur?.visitId;
    stopCard.current?.scrollIntoView({ block: "start" });
  }, [cur?.visitId]);
  useEffect(() => {
    if (!undo) return;
    const t = setTimeout(() => { if (navigator.onLine) setUndo(null); }, UNDO_MS); // with no signal nothing has gone: it can still be taken back
    return () => clearTimeout(t);
  }, [undo]);
  async function takeBack() {
    if (!undo) return;
    const waiting = queue().find((a) => a.id === undo.ids[0]);
    setUndo(null);
    if (!waiting || (!holding(waiting) && navigator.onLine)) return setMsg("That was already sent. Tell the office.");
    const gone = new Set(queue().filter((a) => undo.ids.includes(a.id)).map((a) => a.visitId)); // a stop they've moved on with since keeps that
    setQueue(queue().filter((a) => !undo.ids.includes(a.id)));
    const next = undo.was ?? stops.map((s) => (gone.has(s.visitId) && undo.back.find((b) => b.visitId === s.visitId)) || s);
    setStops(next);
    localStorage.setItem(cacheKey, JSON.stringify(next));
    setLast(null);
    setPicked(undo.visitId);
    setDepth(undo.depth); setBags(undo.bags);
    await countPending();
  }
  const iceMelt = cur ? (melt.stop === cur.visitId ? melt.on : cur.iceMelt) : false; // ordered = ticked to start with
  const carsDone = cur && cars.stop === cur.visitId ? cars.n : String(cur?.cars ?? "");
  const done = stops.length - open.length;
  const n = (v: number) => v.toLocaleString("en-CA");
  const first = [cur?.needs?.includes("checklist") && "checklist", cur?.needs?.includes("signature") && "signature"].filter(Boolean).join(" and "); // what Done waits for

  /** One more trip to a stop that's done (the plough buried the driveway end). It lands on today's route. */
  async function addReturn(s: RunStop, billable: boolean) {
    setQueue([...queue(), { id: crypto.randomUUID(), visitId: s.visitId, to: "RETURN" as const, billable, by: me, address: s.address }]);
    setReturnFor(null);
    setMsg(`Return visit added for ${s.address}${navigator.onLine ? "" : " (shows up when you have signal)"}`);
    await countPending();
    void flush();
  }
  async function act(s: RunStop, to: Exclude<Action["to"], "RETURN" | "SIZE">, extra: Partial<Action> = {}) {
    const over = to === "COMPLETED" || to === "SKIPPED";
    const a: Action = { id: crypto.randomUUID(), visitId: s.visitId, to, at: Date.now(), by: me, address: s.address, ...(over ? { hold: Date.now() + UNDO_MS } : {}), ...extra };
    const ids = [a.id], back = [s];
    const add = (x: Action) => setQueue([...queue(), x]);
    // On this phone first, at once: the location can take a few seconds, and the next tap builds on this one.
    if (!over) release(s.visitId); // they've gone on with this one: its "on my way" goes first
    add(a);
    let next = stops.map((x) => (x.visitId === s.visitId ? { ...x, state: to, startedBy: me, ...stamped(to, a.at, me) } : x));
    if (over) { setLast({ to, address: s.address }); setMsg(""); }
    // Finishing a stop can text the next client "on my way": the one this screen goes to.
    if ((to === "COMPLETED" || to === "SKIPPED") && autoText) {
      const up = currentStop(next, me, picked);
      if (up && up.state === "SCHEDULED") { const go = crypto.randomUUID(); ids.push(go); back.push(up); add({ id: go, visitId: up.visitId, to: "EN_ROUTE", at: Date.now(), by: me, address: up.address, hold: a.hold }); next = next.map((x) => (x.visitId === up.visitId ? { ...x, state: "EN_ROUTE", startedBy: me } : x)); }
    }
    if (to === "COMPLETED" && bigger?.stop === s.visitId && bigger.clear) { const z = crypto.randomUUID(); ids.push(z); add({ id: z, visitId: s.visitId, to: "SIZE", size: bigger.size, at: Date.now(), by: me, address: s.address, hold: a.hold }); } // after it: asked for next time
    setStops(next);
    if (over) setUndo({ ids, visitId: s.visitId, back, depth, bags });
    localStorage.setItem(cacheKey, JSON.stringify(next));
    setDepth(""); setBags("");
    await countPending();
    const pos = to === "COMPLETED" || to === "IN_PROGRESS" ? await where() : null;
    if (pos) setQueue(queue().map((x) => (x.id === a.id ? { ...x, ...pos } : x)));
    void flush();
  }
  /** What the driveway is. Bigger than booked asks first what they're doing about it; anything else is just saved. */
  async function confirmSize(s: RunStop, size: DriveSize, leave = false) {
    // Leaving it messages the client: like a Done, it waits a few seconds so a mis-tap can be taken back.
    const id = crypto.randomUUID();
    const a: Action = { id, visitId: s.visitId, to: "SIZE", size, leave, by: me, address: s.address, ...(leave ? { hold: holdUntil() } : {}) };
    setQueue([...queue(), a]);
    setBigger(null);
    const next = leave ? stops.filter((x) => x.visitId !== s.visitId) : stops.map((x) => (x.visitId === s.visitId ? { ...x, size: null } : x));
    setStops(next);
    localStorage.setItem(cacheKey, JSON.stringify(next));
    const asked = `${s.address}: ${size === "OVERSIZED" ? "the office sends a quote" : navigator.onLine ? "the client is being asked" : "the client is asked once you have signal"}. It comes back to your route if they say yes.`;
    setLast(leave ? { to: "SKIPPED", address: s.address, asked } : null);
    if (leave) setUndo({ ids: [id], visitId: s.visitId, back: [s], depth, bags, was: stops });
    setMsg(leave ? "" : `${SIZE_WORD[size]} driveway saved for ${s.address}.`);
    await countPending();
    void flush();
  }
  /** The checklist and the client's signature, taken on this phone with or without signal: sent ahead of the stop's Done. */
  async function saveForm(s: RunStop, part: FormPart) {
    const id = crypto.randomUUID(), base = { id, visitId: s.visitId, by: me };
    try {
      if ("photo" in part) await photoQueue("add", { ...base, kind: "PROOF", caption: `checklist:${part.photo}`, blob: await shrink(part.file) });
      if ("signature" in part) await photoQueue("add", { ...base, kind: SIGNATURE, blob: new Blob([part.signature]) });
    } catch { return window.alert("This phone couldn’t keep that. Free some space, or try again with signal."); }
    const a: Action | null = "photo" in part ? null : { ...base, at: Date.now(), address: s.address, ...("signature" in part ? { to: "SIGN", name: part.name } : { to: "CHECKLIST", answers: part.answers }) };
    if (a) setQueue([...queue(), a]);
    const next = stops.map((x) => (x.visitId === s.visitId ? filled(x, a ?? { photos: [(part as { photo: string }).photo] }) : x));
    setStops(next);
    localStorage.setItem(cacheKey, JSON.stringify(next));
    await countPending();
    void flush();
  }
  async function addPhoto(files: FileList | null) {
    if (!files?.length || !cur) return;
    for (const f of files) await photoQueue("add", { id: crypto.randomUUID(), visitId: cur.visitId, by: me, kind: camKind.current, blob: await shrink(f) });
    if (cam.current) cam.current.value = "";
    setMsg(`${files.length > 1 ? `${files.length} ` : ""}${camKind.current === "BEFORE" ? "Before" : "After"} photo${files.length > 1 ? "s" : ""} saved${navigator.onLine ? "" : " (sends when you have signal)"}`);
    await countPending();
    void flush();
  }

  const nav = (s: RunStop) => `https://www.google.com/maps/dir/?api=1&destination=${s.lat != null ? `${s.lat},${s.lng}` : encodeURIComponent(s.address + ", Calgary")}`;
  // Night presentation (the runner is used before dawn): white on navy, one emerald "Done", amber for anything to watch.
  const tileBase = "flex min-h-14 items-center justify-center gap-2 rounded-xl border px-3 text-base font-semibold hover:bg-white/10 active:bg-white/15 focus-visible:outline-sky";
  const tile = `${tileBase} border-white/20 bg-white/[0.06] text-white`;
  const toForms = "flex min-h-16 w-full items-center justify-center gap-2 rounded-xl border border-white/20 bg-white/[0.06] px-3 text-xl font-semibold text-white hover:bg-white/10 active:bg-white/15 focus-visible:outline-sky"; // where Done is, while Done waits
  const tileNext = `${tileBase} border-sky bg-sky/10 text-sky`; // the step that comes next in the sequence
  const field = "h-14 w-full rounded-xl border border-white/25 bg-white px-3 text-xl text-night tabular-nums focus-visible:outline-sky";
  const tick = "accent-emerald-400 [color-scheme:dark]"; // the browser's own dark box, not a white one
  const stateWord = (s: string) => (s === "COMPLETED" ? "Done" : s === "SKIPPED" ? "Skipped" : s === "EN_ROUTE" ? "On the way" : s === "IN_PROGRESS" ? "On site" : "");
  return (
    // Phones: one column. From `lg` up the current stop sits on the left and the list of stops, always open, on the right.
    <div className="mx-auto max-w-lg text-white lg:grid lg:max-w-none lg:grid-cols-[minmax(0,1fr)_19rem] lg:items-start lg:gap-6">
     <div className="min-w-0 space-y-3">
      <div>
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-3 text-sm tabular-nums text-white/70">{/* the status keeps to one line: it drops under the count when both don't fit */}
          <span>{cur ? `${n(open.length)} stop${open.length === 1 ? "" : "s"} left` : `All ${n(stops.length)} done`}{cur && <span className="text-white/60"> · {n(done)} finished</span>}</span>
          <span role="status" className={`inline-flex items-center gap-1.5 whitespace-nowrap ${online ? "" : "font-semibold text-amber-300"}`}>
            {online ? <span className={`size-2 rounded-full ${pending > 0 ? "bg-sky" : "bg-emerald-400"}`} aria-hidden /> : <WifiOff className="size-4" aria-hidden />}
            {online ? (pending > 0 ? `Sending ${n(pending)} saved update${pending === 1 ? "" : "s"}…` : "Online") : pending > 0 ? `No signal · ${n(pending)} saved on this phone` : "No signal · saves on this phone"}
          </span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-white/15" role="progressbar" aria-label="Stops finished" aria-valuemin={0} aria-valuemax={stops.length} aria-valuenow={done}>
          <div className="h-full rounded-full bg-emerald-400 transition-all" style={{ width: `${stops.length ? (done / stops.length) * 100 : 0}%` }} />
        </div>
        {today && !date.endsWith("-all") && <PaceLine stops={stops} me={me} />}
      </div>
      {last && (
        <p className={`flex items-center gap-2 rounded-xl border px-3 py-2.5 text-sm font-semibold ${last.to === "COMPLETED" ? "border-emerald-400/40 bg-emerald-400/15 text-emerald-200" : "border-white/20 bg-white/10 text-white"}`} aria-live="polite">
          {last.to === "COMPLETED" ? <Check className="size-4 shrink-0" aria-hidden /> : <SkipForward className="size-4 shrink-0" aria-hidden />}
          <span className="min-w-0">{last.asked ?? `${last.to === "COMPLETED" ? "Done" : "Skipped"}: ${last.address}`}</span>
          {last.to === "COMPLETED" && !last.asked && (() => {
            const s = stops.find((x) => x.address === last.address && x.state === "COMPLETED");
            return s?.bill && owing(s.bill) > 0 && payFor !== s.visitId
              ? <button type="button" onClick={() => { setPayFor(s.visitId); setShowList(true); }} className="-my-1 ml-auto inline-flex min-h-14 shrink-0 items-center rounded-xl border border-current/40 px-4 text-base font-semibold hover:bg-white/10 hover:text-white focus-visible:outline-sky">Take payment</button> : null;
          })()}
          {undo && <button type="button" onClick={takeBack} className="-my-1 ml-auto inline-flex min-h-14 shrink-0 items-center gap-1.5 rounded-xl border border-current/40 px-4 text-base font-semibold hover:bg-white/10 hover:text-white focus-visible:outline-sky"><RotateCcw className="size-4" aria-hidden />Undo</button>}
        </p>
      )}
      {warnings.length > 0 && (
        <div role="alert" className="rounded-xl bg-amber-300 p-3 text-base font-medium text-amber-950">
          <ul className="space-y-1.5">{warnings.map((w) => <li key={w} className="[overflow-wrap:anywhere]">{w}</li>)}</ul>
          <button type="button" onClick={() => clearWarnings(me)} className="mt-1 min-h-11 rounded-lg font-semibold underline underline-offset-2 focus-visible:outline-amber-950">OK, got it</button>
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

          {(cur.notes || cur.gate || cur.access || cur.pets || cur.hazards) && (
            <div className="mt-3 flex gap-2.5 rounded-xl bg-amber-300 p-3 text-base text-amber-950">
              <TriangleAlert className="mt-0.5 size-5 shrink-0" aria-hidden />
              <ul className="min-w-0 space-y-1.5 font-medium">
                {cur.notes && <li className="whitespace-pre-line [overflow-wrap:anywhere]">{cur.notes}</li>}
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
                <p className="mt-1 text-base text-white/90">It’s charged as booked. The client is asked about the bigger size for next time.</p>
                <button type="button" onClick={() => setBigger(null)} className="mt-1 min-h-11 rounded-lg text-sm font-semibold text-sky underline underline-offset-2 focus-visible:outline-sky">Change</button>
              </> : <>
                <p className="text-base font-semibold">{SIZE_WORD[bigger.size]}, but booked as {SIZE_WORD[cur.size.booked].toLowerCase()}. The client has to OK the price first.</p>
                <p className="mt-1 text-base text-white/90">{bigger.size === "OVERSIZED" ? "The office sends them a quote." : "They get it by text or email now."}{cur.phone && " You can call them too: the stop comes back here as soon as they accept."}</p>
                <div className="mt-2 grid gap-2">
                  <button type="button" onClick={() => void confirmSize(cur, bigger.size, true)} className={tileNext}>Ask the client and move on</button>
                  <button type="button" onClick={() => setBigger({ ...bigger, clear: true })} className={tile}>Clear the booked size now</button>
                  <button type="button" onClick={() => setBigger(null)} className="min-h-11 rounded-lg text-sm font-semibold text-white/75 hover:text-white focus-visible:outline-sky">Back</button>
                </div>
              </>}
            </div>
          )}
          {cur.isRedo && <p className="mt-3 rounded-xl border border-sky/40 bg-sky/10 p-3 text-sm font-medium">Redo: the client wasn’t happy last time.{cur.redoReason ? ` ${cur.redoReason}` : ""}</p>}
          {cur.isReturn && <p className="mt-3 rounded-xl border border-sky/40 bg-sky/10 p-3 text-sm font-medium">Return visit: we’ve already been here this storm. Clear what came back (usually the driveway end).</p>}
          {cur.extras?.length > 0 && <p className="mt-3 rounded-xl border border-sky/40 bg-sky/10 p-3 text-sm font-medium">Also this visit: {cur.extras.join(", ")}</p>}
          {cur.bill && <BillLines bill={cur.bill} />}

          <div className="mt-4 grid grid-cols-2 gap-2">
            <a href={nav(cur)} target="_blank" rel="noreferrer" className={`${tile} ${cur.phone ? "" : "col-span-2"}`}><Navigation className="size-5" aria-hidden />Navigate</a>
            {cur.phone && <a href={`tel:${cur.phone}`} className={tile}><Phone className="size-5" aria-hidden />Call</a>}
            <button type="button" onClick={() => { camKind.current = "BEFORE"; cam.current?.click(); }} className={tile}><Camera className="size-5" aria-hidden />Before photo</button>
            <button type="button" onClick={() => { camKind.current = "AFTER"; cam.current?.click(); }} className={tile}><Camera className="size-5" aria-hidden />After photo</button>
            {cur.checklist || cur.sign ? <button type="button" onClick={() => setForms(cur.visitId)} className={`${tile} col-span-2`}><ClipboardCheck className="size-5" aria-hidden />Checklist and signature</button>
              : cur.more && <a href={`/stop/${cur.visitId}`} className={`${tile} col-span-2`}><ClipboardCheck className="size-5" aria-hidden />Checklist and signature</a>}
          </div>
          {/* No `capture`: it forces the camera, one shot a tap. Without it the phone offers the camera or the library, several at once (stairs, walk, driveway). */}
          <input ref={cam} type="file" accept="image/*" multiple className="sr-only" tabIndex={-1} aria-hidden onChange={(e) => addPhoto(e.target.files)} />

          <div className="mt-4 border-t border-white/10 pt-4">
            {(cur.state === "SCHEDULED" || cur.state === "EN_ROUTE") && (
              <div className="mb-3 grid grid-cols-2 gap-2">
                {cur.state === "SCHEDULED" && <button type="button" disabled={settling} onClick={() => act(cur, "EN_ROUTE")} className={tileNext}><Truck className="size-5" aria-hidden />On my way</button>}
                <button type="button" disabled={settling} onClick={() => act(cur, "IN_PROGRESS")} className={cur.state === "EN_ROUTE" ? `${tileNext} col-span-2` : tile}><MapPin className="size-5" aria-hidden />Arrived</button>
              </div>
            )}
            {/* Snow has lain here for more than one snowfall: the crew measure it. Worked out when the route was loaded, so it's here with no signal. Never an amount. */}
            {cur.depthCheck && <p className="mb-3 rounded-xl border border-sky-300/40 bg-sky-300/10 p-3 text-base font-medium text-white">Booked after a large snowfall: check the depth</p>}
            {(cur.snow || cur.depthCheck) && (
              <div className="mb-3 grid grid-cols-2 gap-2">
                <label className="block text-sm font-medium text-white/80">Snow depth (cm)
                  <input ref={depthBox} inputMode="numeric" value={depth} onChange={(e) => setDepth(e.target.value.replace(/\D/g, ""))} placeholder="cm" aria-invalid={askDepth === cur.visitId && !depth} className={`${field} mt-1`} /></label>
                {cur.snow && <div>
                  <span className="block text-sm font-medium text-white/80" aria-hidden>Ice melt</span>
                  <label className={`${tileBase} mt-1 justify-start text-white ${iceMelt ? "border-emerald-400 bg-emerald-400/15" : "border-white/20 bg-white/[0.06]"}`}><input type="checkbox" checked={iceMelt} onChange={(e) => setMelt({ stop: cur.visitId, on: e.target.checked })} className={`${tick} size-6`} />Put down</label>
                </div>}
                {cur.snow && iceMelt && <label className="col-span-2 block text-sm font-medium text-white/80">Bags of ice melt used
                  <input inputMode="decimal" value={bags} onChange={(e) => setBags(e.target.value.replace(/[^\d.]/g, ""))} placeholder="0.5" className={`${field} mt-1`} /></label>}
              </div>
            )}
            {cur.cars > 0 && (
              <label className="mb-3 block text-sm font-medium text-white/80">Cars cleaned off (of {cur.cars})
                <input inputMode="numeric" value={carsDone} onChange={(e) => setCars({ stop: cur.visitId, n: e.target.value.replace(/\D/g, "").slice(0, 3) })} className={`${field} mt-1`} /></label>
            )}
            {cur.needs && <p className="mb-3 rounded-xl bg-amber-300 p-3 text-base font-medium text-amber-950">Before Done: {cur.needs}. {cur.checklist || cur.sign
              ? <button type="button" onClick={() => setForms(cur.visitId)} className="inline-flex min-h-11 items-center rounded-lg font-semibold underline underline-offset-2 focus-visible:outline-amber-950">Open it</button>
              : <><a href={`/stop/${cur.visitId}`} className="inline-flex min-h-11 items-center font-semibold underline underline-offset-2">Open it</a>{!online && " It needs signal, so you can go to another stop and come back."}</>}</p>}
            {cur.depthCheck && askDepth === cur.visitId && !depth && <p role="alert" className="mb-3 rounded-xl bg-amber-300 p-3 text-base font-medium text-amber-950">Enter the snow depth first, then Done.</p>}
            {/* Waiting on the checklist or signature, the big button is the way to them, not a dead one. */}
            {cur.needs ? (cur.checklist || cur.sign
              ? <button type="button" onClick={() => setForms(cur.visitId)} className={toForms}><ClipboardCheck className="size-6" aria-hidden />{first.charAt(0).toUpperCase()}{first.slice(1)} first</button>
              : <a href={`/stop/${cur.visitId}`} className={toForms}><ClipboardCheck className="size-6" aria-hidden />{first.charAt(0).toUpperCase()}{first.slice(1)} first</a>
            ) : (
              <button type="button" disabled={settling || (bigger?.stop === cur.visitId && !bigger.clear)} onClick={() => cur.depthCheck && !depth ? (setAskDepth(cur.visitId), depthBox.current?.focus()) : act(cur, "COMPLETED", { ...(cur.cars > 0 && carsDone !== "" ? { carsCleared: Math.min(cur.cars, Number(carsDone)) } : {}), depthCm: depth ? Number(depth) : null, depthAsk: true, iceMeltApplied: cur.snow ? iceMelt : null, iceMeltBags: cur.snow && iceMelt && Number(bags) > 0 ? Math.min(999, Number(bags)) : null })}
                className="flex min-h-16 w-full items-center justify-center gap-2 rounded-xl bg-emerald-400 text-xl font-semibold text-night hover:bg-emerald-300 focus-visible:outline-white active:bg-emerald-500 disabled:opacity-60"><Check className="size-6" aria-hidden />Done</button>
            )}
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

     {cur && forms === cur.visitId && <StopForms stop={cur} online={online} save={(p) => saveForm(cur, p)} close={() => setForms("")} />}
     <div className="mt-3 min-w-0 space-y-3 lg:mt-0">
      <label className="flex min-h-14 items-center gap-3 rounded-xl border border-white/10 bg-navy px-4 py-3 text-sm text-white/90"><input type="checkbox" checked={autoText} onChange={(e) => { setAutoText(e.target.checked); localStorage.setItem(PKEY, e.target.checked ? "1" : "0"); }} className={`${tick} size-6 shrink-0`} />When I finish a stop, text the next client “on my way”</label>
      <button type="button" onClick={() => setShowList(!showList)} aria-expanded={showList} className="flex min-h-14 w-full lg:hidden items-center justify-between rounded-xl border border-white/10 bg-navy px-4 text-base font-semibold text-white hover:bg-white/10 focus-visible:outline-sky">
        <span>All stops <span className="font-normal tabular-nums text-white/60">({n(stops.length)})</span></span>
        <span className="flex items-center gap-2">
          {/* The list is closed on a phone: say when it holds notes for stops still to come. */}
          {noted > 0 && <span className="rounded-full bg-amber-300 px-2.5 py-0.5 text-xs font-semibold text-amber-950">{n(noted)} ahead {noted === 1 ? "has" : "have"} notes</span>}
          <ChevronDown className={`size-5 transition ${showList ? "rotate-180" : ""}`} aria-hidden />
        </span>
      </button>
      <h2 className="hidden px-1 pt-1 font-display text-[0.95rem] font-semibold lg:block">All stops <span className="font-sans font-normal tabular-nums text-white/60">({n(stops.length)})</span></h2>
      {/* Behind its button on a phone; always there on a wide screen, scrolling inside itself when the day is long. */}
        <ol className={`divide-y divide-white/10 rounded-xl border border-white/10 bg-navy text-sm lg:block lg:max-h-[calc(100dvh-18rem)] lg:overflow-y-auto ${showList ? "" : "hidden"}`}>
          {stops.map((s, i) => (
            <li key={s.visitId} className={`px-4 py-3 ${s.visitId === cur?.visitId ? "bg-white/10" : ""}`} aria-current={s.visitId === cur?.visitId ? "step" : undefined}>
              {(() => {
                const row = <>
                <span className={`min-w-0 ${s.visitId === cur?.visitId ? "font-semibold text-white" : s.state === "COMPLETED" || s.state === "SKIPPED" ? "text-white/60" : "text-white/90"}`}><span className="tabular-nums">{n(i + 1)}.</span> {s.address}{s.isReturn && " (return visit)"}{s.usualMin != null && <span className="font-normal text-white/60"> · usually {s.usualMin} min</span>}
                  {rowDetail(s) && <span className="block text-xs font-normal text-white/70 [overflow-wrap:anywhere]">{rowDetail(s)}</span>}
                  {/* The notes for the crew sit on the list too, so nobody has to open a stop to see them. Greyed once the stop is finished. */}
                  {s.notes && <span className={`mt-0.5 block whitespace-pre-line [overflow-wrap:anywhere] ${open.includes(s) ? "font-medium text-amber-300" : "font-normal"}`}>{s.notes}</span>}</span>
                {stateWord(s.state) && <span className={`inline-flex shrink-0 items-center gap-1 text-xs font-semibold ${s.state === "COMPLETED" ? "text-emerald-300" : s.state === "SKIPPED" ? "text-white/60" : "text-sky"}`}>{s.state === "COMPLETED" && <Check className="size-3.5" aria-hidden />}{stateWord(s.state)}</span>}
                </>;
                const cls = "flex w-full items-start justify-between gap-3 text-left";
                return s.visitId !== cur?.visitId && open.includes(s)
                  ? <button type="button" aria-label={`Go to this stop: ${s.address}, ${s.client}`} onClick={() => { setPicked(s.visitId); setShowList(false); setDepth(""); setBags(""); }} className={`${cls} -mx-2 -my-1.5 min-h-11 w-[calc(100%+1rem)] items-center rounded-lg px-2 py-1.5 hover:bg-white/10 focus-visible:outline-sky`}>{row}</button>
                  : <div className={cls}>{row}</div>;
              })()}
              {s.state === "COMPLETED" && s.bill && (s.bill.lines.length > 0 || s.bill.invoice) && (payFor === s.visitId ? <>
                <BillLines bill={s.bill} />
                <TakePayment visitId={s.visitId} bill={s.bill} online={online} done={() => { setPayFor(""); setMsg(`Payment saved: ${s.address}`); void flush(true); }} />
                <button type="button" onClick={() => setPayFor("")} className="mt-1 min-h-11 w-full rounded-xl text-base font-medium text-white/70 hover:bg-white/5 hover:text-white focus-visible:outline-sky">Cancel</button>
              </> : (
                <p className="mt-1 flex flex-wrap items-center gap-x-3 text-sm text-white/70">
                  <span className="tabular-nums">{s.bill.invoice ? `Invoice #${s.bill.invoice.number} · ${s.bill.invoice.autoPay ? "card charges itself" : s.bill.invoice.owingCents ? `${money(s.bill.invoice.owingCents)} owing` : "paid"}` : `${money(s.bill.lines.reduce((t, l) => t + l.cents, 0))} billed`}</span>
                  {owing(s.bill) > 0 && <button type="button" onClick={() => setPayFor(s.visitId)} className="inline-flex min-h-11 items-center rounded-lg font-semibold text-sky hover:text-white focus-visible:outline-sky">Take payment</button>}
                </p>
              ))}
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
