// Ahead or behind on today's route. Pure, with nothing from the server in it: the crew's phone works it out offline
// from the stops it already holds (route-runner), and the owner's pages from the same numbers (team-pace.ts).
// One person's own stops against each stop's target minutes (ops/pace.ts targetMinutes). Never money, never a ranking.
import { haversineKm, type LatLng } from "../routing/order";

export const PACE_NEEDS = 2;     // finished, timed stops before anything is said: one stop is not a pace
export const ON_PACE_WITHIN = 3; // this many minutes either way still reads as "on pace"
export const OVER_CAP = 2;       // one stop counts for at most this many times its target: a break or a forgotten Done can't sink the day
const SLOWEST = 0.5;             // the finish time never assumes the rest goes quicker than half its targets
const KMH = 30;                  // straight-line driving, as routing-matrix.ts does without road routing
const ROUND = 5 * 60_000;        // a finish time is "around": said to the nearest 5 minutes

type Where = { lat?: number | null; lng?: number | null };
/** A stop this person finished today. Times are epoch ms. `counts: false` (a return visit: a quick touch-up) is never measured, but still says where they were. */
export type PaceDone = Where & { targetMin: number; arrivedAt: number | null; doneAt: number; counts?: boolean };
/** A stop still to do; `arrivedAt` when they are on site now. */
export type PaceOpen = Where & { targetMin: number; arrivedAt?: number | null };
export type RoutePace = { timed: number; aheadMin: number | null; finishAt: number | null };

const pin = (w: Where | undefined): LatLng | null => (w?.lat != null && w.lng != null ? { lat: w.lat, lng: w.lng } : null);
/** Straight-line drive minutes between two stops; 0 when either has no map pin. */
export const driveBetween = (a: Where | undefined, b: Where | undefined) => { const p = pin(a), q = pin(b); return p && q ? (haversineKm(p, q) / KMH) * 60 : 0; };

/**
 * Minutes on site at a finished stop: Arrived to Done. When Arrived wasn't tapped, from their Done before it (`prev`)
 * less the straight-line drive between the two; with no stop before it there is nothing to time it from: null.
 */
export function stopMinutes(s: PaceDone, prev?: PaceDone): number | null {
  const from = s.arrivedAt != null && s.arrivedAt < s.doneAt ? s.arrivedAt : prev && prev.doneAt < s.doneAt ? prev.doneAt + driveBetween(prev, s) * 60_000 : null;
  return from == null ? null : Math.max(1, Math.round((s.doneAt - from) / 60_000));
}

/**
 * `done`: the stops this person finished today (not skipped ones). `open`: theirs still to do, in route order.
 * aheadMin: target minutes less minutes on site, summed over the timed stops (+ ahead, - behind); null under PACE_NEEDS.
 * finishAt: now + what's left at this pace (each open stop's target x minutes taken / minutes targeted so far, less
 * the time already on site at the current one) + driving (`driveMin` when the caller has road times, else straight
 * lines from where they are through the open stops). null with nothing left.
 */
export function routePace(done: PaceDone[], open: PaceOpen[], now: number, driveMin?: number): RoutePace {
  const byTime = [...done].sort((a, b) => a.doneAt - b.doneAt);
  let took = 0, target = 0, timed = 0;
  byTime.forEach((s, i) => {
    const min = s.counts === false ? null : stopMinutes(s, byTime[i - 1]);
    if (min == null) return;
    timed++; target += s.targetMin; took += Math.min(min, s.targetMin * OVER_CAP);
  });
  const enough = timed >= PACE_NEEDS;
  if (!open.length) return { timed, aheadMin: enough ? Math.round(target - took) : null, finishAt: null };
  const rate = enough && target > 0 ? Math.max(SLOWEST, took / target) : 1;
  const left = [...open].sort((a, b) => Number(b.arrivedAt != null) - Number(a.arrivedAt != null)); // where they are now comes first
  const work = left.reduce((n, s) => n + (s.arrivedAt != null ? Math.max(0, s.targetMin * rate - (now - s.arrivedAt) / 60_000) : s.targetMin * rate), 0);
  const drive = driveMin ?? left.reduce((n, s, i) => n + (i ? driveBetween(left[i - 1], s) : s.arrivedAt != null ? 0 : driveBetween(byTime.at(-1), s)), 0);
  return { timed, aheadMin: enough ? Math.round(target - took) : null, finishAt: Math.round((now + (work + drive) * 60_000) / ROUND) * ROUND };
}

/** The crew's two calm lines, or null until there is a pace to speak of. `clock` writes a time of day ("10:40 a.m."). */
export function paceWords(p: RoutePace, clock: (t: number) => string): { tone: "ahead" | "on" | "behind"; pace: string; finish: string | null } | null {
  if (p.aheadMin == null) return null;
  const tone = p.aheadMin > ON_PACE_WITHIN ? "ahead" : p.aheadMin < -ON_PACE_WITHIN ? "behind" : "on";
  return {
    tone, pace: tone === "on" ? "Right on the usual pace" : `About ${Math.abs(p.aheadMin)} min ${tone === "ahead" ? "ahead of" : "behind"} the usual pace`,
    finish: p.finishAt == null ? null : `At this pace you finish around ${clock(p.finishAt)}`,
  };
}

/** What a tap changes on the phone's own copy of a stop, so the pace is right before (and without) any signal. */
export const stamped = (to: string, at: number | undefined, by: string) =>
  (to === "IN_PROGRESS" ? { arrivedAt: at ?? null } : to === "COMPLETED" ? { doneAt: at ?? null, doneBy: by } : {});
