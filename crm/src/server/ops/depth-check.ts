// "Booked after a large snowfall: check the depth" (snow/since.ts), worked out for a route's stops or one visit.
import { db } from "../db";
import { getSettings } from "../settings";
import { DAY, readLog } from "../snow/days";
import { depthCheck, SINCE_DAYS, snowSinceCleared } from "../snow/since";
import { parseTiers } from "../snow/tiers";
import { OPEN_VISIT } from "../status/visit";

type Stop = { id: string; propertyId: string; snowEventId: string | null; depthCm: number | null; isReturn: boolean; isRedo: boolean; state: string; job: { kind: string; title: string; depthTiers: unknown } };
const snowJob = { OR: [{ kind: "SNOW_PLAN" as const }, { title: { startsWith: "Snow" } }] };

/**
 * Of these visits, the snow stops that get the reminder, with the estimate (whole cm since the address was last cleared).
 * A stop that has a depth already (the crew's, or an extra day's own new snow) needs none; nor does a return visit or a redo.
 * `now`: for a done visit, when it was done, so its page shows what the crew would have been asked.
 */
export async function depthReminders(businessId: string, visits: Stop[], now = new Date()) {
  const out = new Map<string, number>();
  const stops = visits.filter((v) => v.depthCm == null && !v.isReturn && !v.isRedo && ((OPEN_VISIT as string[]).includes(v.state) || v.state === "COMPLETED") && (!!v.snowEventId || v.job.kind === "SNOW_PLAN" || v.job.title.startsWith("Snow")));
  if (!stops.length) return out;
  const [storms, cleared, settings] = await Promise.all([
    db.snowEvent.findMany({ where: { businessId, status: { in: ["ACTIVE", "COMPLETED"] }, activatedAt: { not: null, lte: now }, OR: [{ completedAt: null }, { completedAt: { gte: new Date(now.getTime() - SINCE_DAYS * DAY) } }] } }),
    // The last snow clearing at each address before `now`, on any job (a one-time shovel counts for the plan that follows it).
    db.visit.groupBy({ by: ["propertyId"], _max: { completedAt: true }, where: { businessId, propertyId: { in: stops.map((v) => v.propertyId) }, id: { notIn: stops.map((v) => v.id) }, state: "COMPLETED", isReturn: false, completedAt: { lt: now }, OR: [{ snowEventId: { not: null } }, { job: snowJob }] } }),
    getSettings(db, businessId),
  ]);
  const snow = storms.map((s) => ({ id: s.id, on: s.status === "ACTIVE", activatedAt: s.activatedAt!, endedAt: s.snowEndedAt ?? s.completedAt, cm: s.measuredCm ?? s.forecastCm, log: readLog(s.snowLog) }));
  const usual = parseTiers(settings.depthTiers)[0]?.overCm ?? null; // a job with no deep-snow prices of its own: the business's first depth is still "a large snowfall"
  for (const v of stops) {
    const since = snowSinceCleared(snow, cleared.find((c) => c.propertyId === v.propertyId)?._max.completedAt ?? null, now);
    if (depthCheck(since, { firstTierCm: parseTiers(v.job.depthTiers)[0]?.overCm ?? usual, inStormNow: snow.some((s) => s.id === v.snowEventId && s.on) })) out.set(v.id, since.cm);
  }
  return out;
}
