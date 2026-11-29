"use client";
// The crew's own pace on today's route, under the progress bar: one calm line, and when they'd finish. Worked out on
// the phone from the stops it holds (so it's right with no signal), only from stops this person finished, and never
// shown before two of them. No money, nobody else's numbers, never red.
import { useEffect, useState } from "react";
import type { RunStop } from "@/server/runner";
import { paceWords, routePace } from "@/server/ops/route-pace";

const clock = (t: number) => new Date(t).toLocaleTimeString("en-CA", { timeZone: "America/Edmonton", hour: "numeric", minute: "2-digit" });

export function PaceLine({ stops, me }: { stops: RunStop[]; me: string }) {
  // The time comes from the phone, after the page is up, and moves on by itself while a stop is being worked.
  const [now, setNow] = useState(0);
  useEffect(() => { const tick = () => setNow(Date.now()), first = setTimeout(tick, 0), t = setInterval(tick, 30_000); return () => { clearTimeout(first); clearInterval(t); }; }, []);
  if (!now) return null;
  // A copy of the route saved before this was added has no targets: nothing is said until fresh stops arrive.
  const mine = stops.filter((s) => s.targetMin > 0);
  const done = mine.flatMap((s) => (s.state === "COMPLETED" && s.doneBy === me && s.doneAt != null ? [{ ...s, doneAt: s.doneAt, counts: !s.isReturn }] : []));
  const open = mine.filter((s) => !["COMPLETED", "SKIPPED"].includes(s.state) && (!s.startedBy || s.startedBy === me)).map((s) => ({ ...s, arrivedAt: s.state === "IN_PROGRESS" ? s.arrivedAt : null }));
  const w = paceWords(routePace(done, open, now), clock);
  if (!w) return null;
  return <p className="mt-2 text-sm text-white/75" aria-live="polite"><span className={`font-semibold ${w.tone === "ahead" ? "text-emerald-300" : "text-white"}`}>{w.pace}.</span>{w.finish && ` ${w.finish}${w.finish.endsWith(".") ? "" : "."}`}</p>;
}
