"use client";
// The phone in the top bar and the card that pops up when the business number rings: who it is, answer, hold, transfer.
import { ArrowRightLeft, ChevronDown, ChevronUp, MicOff, Mic, Pause, Phone as PhoneIcon, PhoneIncoming, PhoneOff, Play, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { btn, inputCls } from "@/components/ui";
import { act, callOut, ignore, mountPhone, mute, pickUp, turnOff, turnOn, usePhone, type LiveCall, type Power } from "./store";

const POWER: Record<Power, string> = {
  off: "Off in this browser. Turn it on to answer and make calls here.", starting: "Connecting…", on: "On. Calls ring here.",
  "other-tab": "The phone is on in another tab.", blocked: "The microphone is blocked. Allow it in your browser’s settings, then turn the phone on.",
  failed: "Couldn’t connect. Try again.",
};
const wide = "w-full";
const never = () => () => {};

export function Phone({ dark = false }: { dark?: boolean }) {
  const p = usePhone();
  const [open, setOpen] = useState(false);
  const [hidden, setHidden] = useState<string[]>([]); // pops closed by hand
  const ready = useSyncExternalStore(never, () => true, () => false); // the card is drawn into <body>, so only in the browser
  useEffect(() => mountPhone(), []);
  // Closing the tab would hang up; say so first.
  useEffect(() => {
    if (!p.talking) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener("beforeunload", warn);
    return () => removeEventListener("beforeunload", warn);
  }, [p.talking]);
  // With the phone on, every "Call" link in the app calls from here.
  useEffect(() => {
    if (p.power !== "on") return;
    const go = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.<HTMLAnchorElement>('a[href^="tel:"]');
      if (!a || e.metaKey || e.ctrlKey) return;
      e.preventDefault();
      setOpen(true);
      void callOut(a.href.slice(4));
    };
    document.addEventListener("click", go);
    return () => document.removeEventListener("click", go);
  }, [p.power]);

  const shown = p.calls.filter((c) => c.mine || c.offered || p.ringing === c.id || !hidden.includes(c.id));
  const on = p.power === "on";
  return (
    <>
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} aria-label={on ? "Phone, on" : "Phone, off"}
        className={`relative grid size-11 shrink-0 place-items-center rounded-full sm:size-9 ${dark ? "text-white/85 hover:bg-white/10" : "text-navy hover:bg-tint"}`}>
        <PhoneIcon className="size-5" aria-hidden />
        <span className={`absolute bottom-1.5 right-1.5 size-2 rounded-full ring-2 sm:bottom-0.5 sm:right-0.5 ${dark ? "ring-night" : "ring-white"} ${on ? "bg-emerald-500" : "bg-ink-faint"}`} aria-hidden />
      </button>
      {ready && createPortal(
        <div className="no-print fixed inset-x-2 bottom-[calc(4rem+env(safe-area-inset-bottom))] z-40 flex flex-col gap-2 sm:inset-x-auto sm:bottom-4 sm:left-4 sm:max-h-[calc(100dvh-2rem)] sm:w-96 sm:overflow-y-auto" role="region" aria-label="Phone" aria-live="polite">
          {shown.map((c) => <CallCard key={c.id} c={c} onClose={() => setHidden([...hidden, c.id])} />)}
          {open && !shown.some((c) => c.mine) && (
            <div className="rounded-xl border border-line bg-white p-4 shadow-xl">
              <div className="flex items-start justify-between gap-2">
                <div><p className="font-semibold">Phone</p><p className="text-sm text-ink-soft">{POWER[p.power]}</p></div>
                <button type="button" onClick={() => setOpen(false)} aria-label="Close" className="-mr-2 -mt-2 grid size-11 place-items-center rounded-full hover:bg-tint"><X className="size-5" aria-hidden /></button>
              </div>
              {on ? (
                <>
                  <Dial label="Call a number" busy={p.busy === "call"} onGo={(n) => void callOut(n)} />
                  <button type="button" onClick={() => turnOff()} className={btn("secondary", `${wide} mt-2`)}>Turn off in this browser</button>
                </>
              ) : (
                <button type="button" disabled={p.power === "starting"} onClick={() => void turnOn()} className={btn("primary", `${wide} mt-3`)}>{p.power === "starting" ? "Connecting…" : "Turn on"}</button>
              )}
              {p.error && <p role="alert" className="mt-2 text-sm text-red-700">{p.error}</p>}
            </div>
          )}
        </div>, document.body)}
    </>
  );
}

function Dial({ label, busy, onGo }: { label: string; busy: boolean; onGo: (n: string) => void }) {
  const go = (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); const n = String(new FormData(e.currentTarget).get("n") ?? ""); if (n.trim()) onGo(n); };
  return (
    <form onSubmit={go} className="mt-3 flex gap-2">
      <input name="n" type="tel" aria-label={label} placeholder={label} autoComplete="off" className={`${inputCls} min-w-0 flex-1`} />
      <button disabled={busy} className={btn("primary", "shrink-0")}>Call</button>
    </form>
  );
}

function Clock({ since }: { since: string }) {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const s = now ? Math.max(0, Math.floor((now - Date.parse(since)) / 1000)) : 0;
  return <span className="tabular-nums">{Math.floor(s / 60)}:{String(s % 60).padStart(2, "0")}</span>;
}

function status(c: LiveCall) {
  if (c.state === "RINGING") return c.direction === "IN" ? "Calling now" : "Calling…";
  if (c.returning) return c.mine ? "The transfer didn’t go through. They’re on hold." : "On hold after a transfer";
  if (c.offered) return `${c.by ?? "Someone"} is transferring this caller to you`;
  if (c.by) return `On the phone with ${c.by}`;
  if (c.target) return c.leaving ? `Handing over to ${c.target.name}` : c.target.in ? `Talking to ${c.target.name}. Caller is on hold.` : `Calling ${c.target.name}. Caller is on hold.`;
  return c.onHold ? "On hold" : "On a call";
}

const Go = ({ to }: { to: { label: string; href?: string } }) => (to.href ? <Link href={to.href} className="text-blue hover:text-blue-deep hover:underline">{to.label}</Link> : <>{to.label}</>);

function CallCard({ c, onClose }: { c: LiveCall; onClose: () => void }) {
  const p = usePhone();
  const router = useRouter();
  const [moving, setMoving] = useState(false);
  const [small, setSmall] = useState(false); // one line, so the page under it can be used
  const rings = p.ringing === c.id && (c.offered || c.returning || (c.state === "RINGING" && c.direction === "IN"));
  const control = c.mine && c.here && c.state === "ACTIVE" && !c.returning;
  const k = c.card, oops = c.mine && p.error;
  // It rings, and nothing here can answer: why, and what to do about it. (Only phones that were on when it started ring.)
  const deaf = !rings && !c.mine && p.power !== "on" && (c.offered || (c.state === "RINGING" && c.direction === "IN"));
  if (small && !rings && !c.returning && !oops) return (
    <section aria-label={`Call with ${k.name}`} className={`flex items-center gap-1 rounded-xl border bg-white pl-4 pr-1 shadow-xl ${c.state === "RINGING" ? "border-emerald-500" : "border-line"}`}>
      <div className="flex min-w-0 flex-1 gap-1.5 text-sm"><span className="min-w-0 truncate font-semibold">{k.name}</span><span className="max-w-[60%] shrink-0 truncate text-ink-soft">{p.muted && c.mine && c.here ? "Muted" : status(c)}{c.state === "ACTIVE" && <> · <Clock since={c.since} /></>}</span></div>
      <button type="button" onClick={() => setSmall(false)} aria-label="Show the call" aria-expanded={false} className="grid size-12 shrink-0 place-items-center rounded-full hover:bg-tint"><ChevronUp className="size-5" aria-hidden /></button>
    </section>
  );
  return (
    <section aria-label={`Call with ${k.name}`} className={`rounded-xl border bg-white p-4 shadow-xl ${c.state === "RINGING" ? "border-emerald-500" : "border-line"}`}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 text-sm font-medium text-ink-soft">{c.state === "RINGING" && <PhoneIncoming className="size-4 text-emerald-700" aria-hidden />}{status(c)}{c.state === "ACTIVE" && <> · <Clock since={c.since} /></>}</p>
          <p className="truncate text-lg font-semibold">{k.href ? <Link href={k.href} className="hover:underline">{k.name}</Link> : k.name}</p>
          {k.known ? <p className="text-sm text-ink-soft tabular-nums">{k.number}</p> : <p className="text-sm text-ink-soft">Not a client we know</p>}
        </div>
        <div className="-mr-2 -mt-2 flex shrink-0">
          {!rings && !c.returning && <button type="button" onClick={() => setSmall(true)} aria-label="Make the call small" aria-expanded className="grid size-11 place-items-center rounded-full hover:bg-tint"><ChevronDown className="size-5" aria-hidden /></button>}
          {!c.mine && !rings && !c.offered && <button type="button" onClick={onClose} aria-label="Close" className="grid size-11 place-items-center rounded-full hover:bg-tint"><X className="size-5" aria-hidden /></button>}
        </div>
      </div>
      {k.reason && <p className="mt-2 rounded-lg bg-amber-50 px-2 py-1 text-sm font-medium text-amber-900">From the assistant: {k.reason}</p>}
      {k.booked && <p className="mt-2 text-sm">Booked on this call: <Go to={k.booked} /></p>}
      {k.draft && (
        <div className="mt-2 rounded-lg bg-tint p-2 text-sm">
          <p className="font-semibold">Booking they were making</p>
          <ul className="mt-0.5 space-y-0.5">{k.draft.lines.map((l, i) => <li key={i} className="break-words">{l}</li>)}</ul>
          {k.draft.href && <Link href={k.draft.href} className="mt-1 inline-block font-semibold text-blue hover:text-blue-deep">Open as a new request</Link>}
        </div>
      )}
      {k.known && (
        <ul className="mt-2 space-y-0.5 text-sm">
          {k.doNotService && <li className="font-semibold text-red-700">Do not service</li>}
          {k.address && <li>{k.address}</li>}
          {k.email && <li className="truncate text-ink-soft">{k.email}</li>}
          {!!k.tags?.length && <li className="text-ink-soft">{k.tags.join(" · ")}</li>}
          {k.redo && <li className="font-semibold text-red-700">Waiting on a redo</li>}
          {k.owing && <li className="font-semibold text-red-700">Owes {k.owing}</li>}
          {k.bookings?.length ? k.bookings.map((b, i) => <li key={i} className="truncate"><Go to={b} /></li>) : <li>Nothing booked</li>}
          {k.notes && <li className="line-clamp-3 text-ink-soft">Notes: {k.notes}</li>}
          {k.lastCall && <li className="line-clamp-3 text-ink-soft">Last call, {k.lastCall}</li>}
        </ul>
      )}
      {deaf && (p.power === "other-tab" ? <p className="mt-3 text-sm text-ink-soft">Answer it in the tab where the phone is on.</p> : (
        <>
          <button type="button" disabled={p.power === "starting"} onClick={() => void turnOn()} className={btn("primary", `${wide} mt-3`)}><PhoneIcon className="size-4" aria-hidden />{p.power === "starting" ? "Connecting…" : "Turn on the phone"}</button>
          <p className="mt-2 text-sm text-ink-soft">{p.power === "blocked" || p.power === "failed" ? POWER[p.power] : "The phone is off in this browser, so this call doesn’t ring here. Turn it on for the next one."}</p>
        </>
      ))}
      {rings && (
        <div className="mt-3 grid grid-cols-2 gap-2">
          <button type="button" onClick={() => { pickUp(); if (k.href) router.push(k.href); }} className={btn("primary")}><PhoneIcon className="size-4" aria-hidden />Answer</button>
          <button type="button" onClick={ignore} className={btn("secondary")}>Ignore</button>
        </div>
      )}
      {c.mine && c.state === "RINGING" && c.direction === "OUT" && <button type="button" onClick={() => void act("hangup", c.id)} className={btn("danger", `${wide} mt-3`)}><PhoneOff className="size-4" aria-hidden />Cancel call</button>}
      {control && !c.target && (
        <div className="mt-3 grid grid-cols-2 gap-2">
          <button type="button" onClick={mute} aria-pressed={p.muted} className={btn("secondary")}>{p.muted ? <><MicOff className="size-4" aria-hidden />Unmute</> : <><Mic className="size-4" aria-hidden />Mute</>}</button>
          <button type="button" disabled={!!p.busy} onClick={() => void act(c.onHold ? "resume" : "hold", c.id)} className={btn(c.onHold ? "primary" : "secondary")}>{c.onHold ? <><Play className="size-4" aria-hidden />Resume</> : <><Pause className="size-4" aria-hidden />Hold</>}</button>
          <button type="button" aria-expanded={moving} onClick={() => setMoving(!moving)} className={btn("secondary")}><ArrowRightLeft className="size-4" aria-hidden />Transfer</button>
          <button type="button" onClick={() => void act("hangup", c.id)} className={btn("danger")}><PhoneOff className="size-4" aria-hidden />Hang up</button>
        </div>
      )}
      {control && !c.target && moving && (
        <div className="mt-2 rounded-lg bg-tint p-2">
          <p className="mb-1 text-sm text-ink-soft">The caller goes on hold while you reach them.</p>
          <div className="flex flex-wrap gap-2">
            {p.office && <button type="button" disabled={!!p.busy} onClick={() => void act("transfer", c.id, "office")} className={btn("secondary")}>The office</button>}
            {p.people.map((x) => <button key={x.id} type="button" disabled={!!p.busy} onClick={() => void act("transfer", c.id, x.id)} className={btn("secondary")}>{x.name}</button>)}
          </div>
          <Dial label="Another number" busy={!!p.busy} onGo={(n) => void act("transfer", c.id, n)} />
        </div>
      )}
      {control && c.target && !c.leaving && (
        <div className="mt-3 grid grid-cols-2 gap-2">
          <button type="button" disabled={!!p.busy} onClick={() => void act("complete", c.id)} className={btn("primary")}>{c.target.in ? "Connect them" : "Transfer now"}</button>
          <button type="button" disabled={!!p.busy} onClick={() => void act("cancel", c.id)} className={btn("secondary")}>Back to caller</button>
        </div>
      )}
      {c.mine && !c.here && c.state === "ACTIVE" && <p className="mt-2 text-sm text-ink-soft">On your other device.</p>}
      {oops && <p role="alert" className="mt-2 text-sm text-red-700">{p.error}</p>}
    </section>
  );
}
