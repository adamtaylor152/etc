// Pace: how long a stop should take, and how a set of stops compares. Pure (no database, no money), so the reports,
// the crew's own time page, the crew route and booking can all call it. The stops come from ops/profit.ts (doneStops).
import type { Settings } from "../settings";
import { usualKey } from "./visit-times";

export type DriveSize = "STANDARD" | "LARGE" | "OVERSIZED";
export type PaceGoals = Pick<Settings, "serviceMinutes" | "goalSnowStandardMin" | "goalSnowLargeMin" | "goalSnowOversizedMin" | "goalOtherMin" | "goalWithinUsualPct">;
export type PaceGroup = "SNOW_STANDARD" | "SNOW_LARGE" | "SNOW_OVERSIZED" | "SNOW_UNSIZED" | "OTHER";
export const PACE_GROUPS: Record<PaceGroup, string> = { SNOW_STANDARD: "Snow · standard driveway", SNOW_LARGE: "Snow · large driveway", SNOW_OVERSIZED: "Snow · oversized driveway", SNOW_UNSIZED: "Snow · size not set", OTHER: "Other work" };

export const MIN_STOPS = 5;    // fewer stops than this is not a pattern: show the count, say nothing more
export const WITHIN_GRACE = 2; // "within the usual time" = no more than this many minutes over it (the usual is an average, so half of all stops run a little over)

export const paceGroup = (v: { snow: boolean; driveSize: DriveSize | null }): PaceGroup => (!v.snow ? "OTHER" : v.driveSize ? `SNOW_${v.driveSize}` : "SNOW_UNSIZED");
/** The owner's minutes-per-stop goal for a kind of stop, or null when none is set (a snow stop with no driveway size has none). */
export const goalFor = (g: PaceGroup, s: PaceGoals): number | null =>
  ({ SNOW_STANDARD: s.goalSnowStandardMin, SNOW_LARGE: s.goalSnowLargeMin, SNOW_OVERSIZED: s.goalSnowOversizedMin, SNOW_UNSIZED: null, OTHER: s.goalOtherMin })[g];

/**
 * How many minutes a visit should take: its property's own usual time when it has one (`usual` is usualByProperty's
 * map; needs 3 timed visits), else the owner's goal for that kind of stop, else the settings' minutes at a stop.
 * A return visit is a quick touch-up, not a usual stop: it never takes the property's usual time.
 */
export function targetMinutes(
  v: { propertyId: string; snow: boolean; driveSize: DriveSize | null; isReturn?: boolean },
  usual: ReadonlyMap<string, number>, s: PaceGoals,
): { minutes: number; from: "usual" | "goal" | "default" } {
  const u = v.isReturn ? undefined : usual.get(usualKey(v.propertyId, v.snow));
  if (u != null) return { minutes: u, from: "usual" };
  const g = v.isReturn ? null : goalFor(paceGroup(v), s);
  return g != null ? { minutes: g, from: "goal" } : { minutes: s.serviceMinutes, from: "default" };
}

export function median(n: number[]): number | null {
  if (!n.length) return null;
  const s = [...n].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

export type PaceStop = { minutes: number; usual: number | null };
/**
 * A set of timed stops in numbers. `enough` is false under MIN_STOPS, and then nothing but the count is given, so a
 * handful of stops never reads as a verdict. Against the usual time: only stops whose property has one count
 * (`withUsual`); `overUsual` is the typical minutes over (+) or under (-), `withinPct` the share finished within it.
 */
export function paceOf(stops: PaceStop[]) {
  const n = stops.length;
  if (n < MIN_STOPS) return { n, enough: false as const, median: null, withUsual: 0, overUsual: null, withinPct: null };
  const known = stops.filter((s): s is { minutes: number; usual: number } => s.usual != null);
  return {
    n, enough: true as const, median: median(stops.map((s) => s.minutes)), withUsual: known.length,
    overUsual: known.length >= MIN_STOPS ? median(known.map((s) => s.minutes - s.usual)) : null,
    withinPct: known.length >= MIN_STOPS ? Math.round((100 * known.filter((s) => s.minutes <= s.usual + WITHIN_GRACE).length) / known.length) : null,
  };
}

/**
 * A crew member's own week in plain, encouraging words: their stops, their typical minutes, the typical target for
 * those same stops (each property's usual time, else the goal). Never money, never anyone else, never a ranking.
 */
export function encouragement(stops: { minutes: number; target: number }[]): { stops: number; typical: number | null; target: number | null; words: string } {
  const n = stops.length;
  if (n === 0) return { stops: 0, typical: null, target: null, words: "No timed stops this week yet. Tap Arrived and Done on each stop and your pace shows up here." };
  if (n < MIN_STOPS) return { stops: n, typical: null, target: null, words: `After ${MIN_STOPS} timed stops your typical time shows up here. Tap Arrived and Done on each one.` };
  const typical = median(stops.map((s) => s.minutes))!, target = median(stops.map((s) => s.target))!, over = typical - target;
  const words = over <= 0 ? (over < -1 ? `About ${-over} minutes quicker than these stops usually take. Great pace.` : "Right on the usual time for these stops. Nice, steady work.")
    : over <= WITHIN_GRACE ? "Right around the usual time for these stops. Solid work."
    : `About ${over} minutes over the usual for these stops. Heavy snow and tricky driveways do that; doing it properly comes first.`;
  return { stops: n, typical, target, words };
}
