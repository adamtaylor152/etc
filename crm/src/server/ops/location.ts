// Live crew location for the owners' map in the phone app. A position is kept only while its person is on the clock
// (day clock or a visit timer), only the latest one, and it is wiped when they clock out (ops/costing.ts clockOut).
import { db } from "@/server/db";
import { clientName } from "@/server/queries";

export type Fix = { lat: number; lng: number; accuracy?: number | null; at?: string | null };

/** Keep where this person's phone is. False = not on the clock: nothing kept, and the app should stop sending. */
export async function recordLocation(userId: string, f: Fix, now = Date.now()): Promise<boolean> {
  const onClock = await db.timeEntry.findFirst({ where: { userId, endedAt: null }, select: { id: true } });
  if (!onClock) return false;
  // A fix stamped in the future (a wrong phone clock) counts as now; one older than what we have doesn't replace it.
  const at = new Date(f.at ? Math.min(Date.parse(f.at), now) : now);
  await db.user.updateMany({
    where: { id: userId, OR: [{ lastLocAt: null }, { lastLocAt: { lt: at } }] },
    data: { lastLat: f.lat, lastLng: f.lng, lastLocAt: at, lastLocAccM: f.accuracy == null ? null : Math.round(f.accuracy) },
  });
  return true;
}

/** Everyone on the clock now: where their phone last was, and the stop they're heading to or working at. Nobody off the clock. */
export async function crewOnMap(businessId: string) {
  const people = await db.user.findMany({
    where: { businessId, active: true, timeEntries: { some: { endedAt: null } } },
    select: {
      id: true, name: true, email: true, color: true, lastLat: true, lastLng: true, lastLocAt: true, lastLocAccM: true,
      visitAssignments: {
        where: { visit: { businessId, state: { in: ["EN_ROUTE", "IN_PROGRESS"] } } },
        select: { visit: { select: { id: true, state: true, enRouteAt: true, property: { select: { formatted: true, lat: true, lng: true } }, job: { select: { client: true } } } } },
        take: 1,
      },
    },
    orderBy: { name: "asc" },
  });
  return people.map((p) => {
    const v = p.visitAssignments[0]?.visit;
    return {
      id: p.id, name: p.name || p.email, color: p.color,
      location: p.lastLat != null && p.lastLng != null ? { lat: p.lastLat, lng: p.lastLng, at: p.lastLocAt, accuracyM: p.lastLocAccM } : null,
      stop: v ? { visitId: v.id, state: v.state, since: v.enRouteAt, address: v.property.formatted, lat: v.property.lat, lng: v.property.lng, client: clientName(v.job.client) } : null,
    };
  });
}
