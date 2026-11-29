// What "done" means for a set of visits: one rule for Home, the storm page and the storm list. Pure, unit-tested.
import type { VisitState } from "@/generated/prisma/client";

/** Done = cleared. A skipped visit is finished with but not done, and a cancelled one was never part of the day. */
export function visitProgress(visits: { state: VisitState }[]) {
  const count = (...s: VisitState[]) => visits.filter((v) => s.includes(v.state)).length;
  const done = count("COMPLETED"), skipped = count("SKIPPED"), open = count("SCHEDULED", "EN_ROUTE", "IN_PROGRESS");
  const total = done + skipped + open;
  return { done, skipped, open, total, pct: total ? Math.round((100 * done) / total) : 0 };
}

/** A storm's visits as routeVisits() has them: ones held for a price OK are off the route, unless someone is there or it was already done or skipped. */
export const ON_ROUTE = { OR: [{ job: { sizeHoldAt: null } }, { state: { in: ["IN_PROGRESS", "COMPLETED", "SKIPPED"] as VisitState[] } }] };

/** Measured if someone did, else the forecast. */
export const depthWords = (s: { measuredCm: number | null; forecastCm: number | null }) => {
  const cm = s.measuredCm ?? s.forecastCm;
  return cm == null ? "Depth not measured" : `${cm} cm`;
};
