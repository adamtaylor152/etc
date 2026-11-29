// Each person's pace on a live route, for the owner (storm page, route planner): ahead or behind on the stops they
// finished today, and when their last stop should be done, so stops can be moved before someone runs late.
// The same sums as the crew's own line (route-pace.ts), with the planner's drive times for what's left.
import { localDayStart, todayLocal } from "../dates";
import { db } from "../db";
import { routeEtas, type RouteVisit } from "../routing";
import { getSettings } from "../settings";
import { OPEN_VISIT } from "../status/visit";
import { targetMinutes } from "./pace";
import { driveBetween, routePace } from "./route-pace";
import { isSnowVisit, usualByProperty } from "./visit-times";

/** `visits`: the day's or the storm's, done ones too, in route order. One row per person with stops still to do. */
export async function teamPace(businessId: string, visits: RouteVisit[], now = new Date()) {
  const [goals, usual] = await Promise.all([getSettings(db, businessId), usualByProperty(businessId, visits.map((v) => v.propertyId))]);
  const stop = (v: RouteVisit) => ({ targetMin: targetMinutes({ propertyId: v.propertyId, snow: isSnowVisit(v), driveSize: v.property.driveSize, isReturn: v.isReturn }, usual, goals).minutes, lat: v.property.lat, lng: v.property.lng });
  const since = localDayStart(todayLocal(now));
  const here = (v: RouteVisit) => (v.state === "IN_PROGRESS" ? 0 : v.state === "EN_ROUTE" ? 1 : 2); // where they are now is where the rest starts from
  const open = visits.filter((v) => OPEN_VISIT.includes(v.state)).sort((a, b) => here(a) - here(b));
  const etas = await routeEtas(businessId, open, now);
  return etas.people.filter((p) => p.id).map((p) => {
    const left = open.filter((v) => v.assignees[0]?.userId === p.id); // as routeEtas has it: a shared stop is on its first person's route
    const done = visits.filter((v) => v.state === "COMPLETED" && v.completedById === p.id && v.completedAt && v.completedAt >= since)
      .map((v) => ({ ...stop(v), arrivedAt: v.arrivedAt?.getTime() ?? null, doneAt: v.completedAt!.getTime(), counts: !v.isReturn })).sort((a, b) => a.doneAt - b.doneAt);
    // The drive to the stop they're at is behind them; the next one is from their last stop, not from where they set off.
    const drive = left.reduce((n, v, i) => n + (v.state === "IN_PROGRESS" ? 0 : i === 0 && done.length ? driveBetween(done.at(-1), v.property) : etas.stops.get(v.id)?.driveMin ?? 0), 0);
    return { id: p.id, name: p.name, color: p.color, left: left.length, ...routePace(done, left.map((v) => ({ ...stop(v), arrivedAt: v.state === "IN_PROGRESS" ? v.arrivedAt?.getTime() ?? null : null })), now.getTime(), drive) };
  });
}
export type TeamPaceRow = Awaited<ReturnType<typeof teamPace>>[number];
