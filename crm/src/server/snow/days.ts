// Storms longer than a day (terms: each 24 hours of snow is another snowfall). A plan is cleared again once a day while the
// snow keeps coming, when its trigger depth of new snow has fallen since it was last cleared. Pure, unit-tested.
import { SNOW_RATIO, type Period } from "../forecast";

const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
/** Less than this is no snow: a plan with a 0 cm trigger ("any snowfall") still needs some to fall. */
const SOME_CM = 0.5;

/** What fell, hour by hour: each hour keeps the last forecast made before it passed.
 *  ponytail: MET Norway only forecasts, so this is the best estimate we hold; swap in a station's readings if it's off. */
export type SnowHour = { t: string; h: number; cm: number };

export function readLog(json: unknown): SnowHour[] {
  return Array.isArray(json) ? json.filter((x): x is SnowHour => !!x && typeof x.t === "string" && Number.isFinite(x.h) && Number.isFinite(x.cm)) : [];
}

export function mergeLog(old: SnowHour[], periods: Period[], now: Date): SnowHour[] {
  if (!periods.length) return old;
  const first = Date.parse(periods[0].t);
  const kept = old.filter((x) => Date.parse(x.t) < first).map((x) => {
    const h = Math.min(x.h, (first - Date.parse(x.t)) / HOUR); // a longer period the new forecast starts inside of
    return { ...x, h, cm: x.cm * (h / x.h) };
  });
  const fresh = periods.filter((p) => Date.parse(p.t) < now.getTime() + 2 * DAY)
    .map((p) => ({ t: p.t, h: p.h, cm: p.s.includes("snow") || p.s.includes("sleet") ? p.p * SNOW_RATIO : 0 }));
  return [...kept, ...fresh];
}

export function snowBetween(log: SnowHour[], from: number, to: number) {
  return log.reduce((sum, x) => {
    const s = Date.parse(x.t), overlap = Math.min(to, s + x.h * HOUR) - Math.max(from, s);
    return overlap > 0 ? sum + x.cm * (overlap / (x.h * HOUR)) : sum;
  }, 0);
}

export type DayVisit = { pushNumber: number | null; state: string; completedAt: Date | null; skippedAt: Date | null; skipReason: string | null };

/**
 * New snow to clear at this plan now (whole cm), or null when no visit is due. `visits` are its visits in this storm.
 * `until`: now, or when the snow stopped.
 */
export function dueDepth(visits: DayVisit[], log: SnowHour[], storm: { activatedAt: Date; until: Date }, now: Date, triggerCm: number): number | null {
  if (!visits.length || visits.some((v) => ["SCHEDULED", "EN_ROUTE", "IN_PROGRESS"].includes(v.state))) return null; // one still to do covers it
  const last = visits.reduce((a, b) => ((b.pushNumber ?? 0) > (a.pushNumber ?? 0) ? b : a));
  if (last.state === "CANCELLED" || last.skipReason === "CLIENT_CANCELLED") return null; // told otherwise for this storm
  const cleared = Math.max(0, ...visits.map((v) => v.completedAt?.getTime() ?? 0));
  const tried = Math.max(cleared, ...visits.map((v) => v.skippedAt?.getTime() ?? 0));
  if (!tried || now.getTime() - tried < DAY) return null;
  // A day without snow ends the storm for this plan, even if nobody finished it: the next snow is a new storm.
  if (snowBetween(log, tried, Math.min(tried + DAY, storm.until.getTime())) < SOME_CM) return null;
  const fell = snowBetween(log, cleared || storm.activatedAt.getTime(), storm.until.getTime());
  const cm = Math.floor(fell + 1e-6); // never rounded up to a trigger (1e-6: hours that add up to exactly 2 cm are 2 cm)
  return fell >= SOME_CM && cm >= triggerCm ? cm : null;
}
