// Work booked for now goes onto a route by itself, so nobody has to double back for it: snow work booked while a storm
// is going (it joins the storm first, ops/storms.ts joinStorm), and any visit booked for today. It is given to one of
// the people with stops still to do today, at the place in their stops that adds the least driving (the planner's own
// travel estimates, routing-matrix.ts), and never ahead of the stop they are at or driving to.
//
// The route's order (routing.ts) is community first, then "do first" addresses, then each stop's own number. So the
// place is chosen among the person's stops in the new stop's community, and saved as that visit's own number
// (Visit.routeSort, a "this day only" order): communities stay together and the standing route isn't rewritten.
// Every path that books such work calls autoInsert() after its own transaction; it never fails the booking.
import { localDayStart, todayLocal } from "../dates";
import { db } from "../db";
import { enqueue, kickOutbox } from "../email/outbox";
import { env } from "../env";
import { pushNotice } from "../push";
import { logActivity } from "../records";
import { depotOf, onDay, pointOf, routeVisits, type RouteVisit } from "../routing";
import { travelMatrix } from "../routing-matrix";
import { getSettings } from "../settings";
import { OPEN_VISIT } from "../status/visit";
import { alertAssigned } from "./assign-alerts";
import { joinStorm } from "./storms";

const street = (v: RouteVisit) => v.property.formatted.split(",")[0];
const key = (v: RouteVisit) => v.routeSort ?? v.property.routeSort ?? Infinity; // as routing.ts: none = last

/** A job's new work (or just `visitId`, an extra visit on a job that had some). */
export async function autoInsert(businessId: string, jobId: string, visitId?: string) {
  try {
    if (!(await getSettings(db, businessId)).autoInsert) return;
    if (!visitId) await db.$transaction((tx) => joinStorm(tx, businessId, jobId));
    const today = todayLocal();
    const { visits } = await routeVisits(businessId, { jobId, state: "SCHEDULED", AND: [onDay(today)], ...(visitId ? { id: visitId } : {}) }); // a held job's are off the route
    for (const v of visits) if (!v.assignees.length && !v.job.closedAt) await insert(businessId, v.id, today);
    kickOutbox();
  } catch (e) { console.error(`auto-insert: job ${jobId}`, e); } // the booking is saved either way; the owner assigns it as before
}

async function insert(businessId: string, visitId: string, today: string) {
  const [{ visits }, order, biz, users] = await Promise.all([
    routeVisits(businessId, { AND: [onDay(today)], state: { in: OPEN_VISIT } }),
    db.serviceCommunity.findMany({ where: { businessId }, select: { communityCode: true, sortOrder: true } }),
    db.business.findUniqueOrThrow({ where: { id: businessId }, select: { depotLat: true, depotLng: true } }),
    db.user.findMany({ where: { businessId, active: true } }),
  ]);
  const v = visits.find((x) => x.id === visitId);
  if (!v || v.assignees.length) return;
  const ranks = new Map(order.map((o) => [o.communityCode, o.sortOrder]));
  const rank = (x: RouteVisit) => ranks.get(x.property.communityCode ?? "") ?? Infinity;
  /** Where the route's order puts two stops before their own numbers count: 0 = they share a block. */
  const block = (a: RouteVisit, b: RouteVisit) => (rank(a) === rank(b) ? 0 : rank(a) - rank(b)) || Number(b.property.routePriority) - Number(a.property.routePriority);
  const pin = pointOf(v.property.lat, v.property.lng), depot = depotOf(biz);

  // Everyone with stops still to do today, and the best place for this one in each person's.
  type Place = { userId: string; gap: number; todo: RouteVisit[]; at?: RouteVisit; passed: boolean; cost: number; sameCommunity: boolean; load: number };
  let best: Place | null = null;
  for (const u of users) {
    const mine = visits.filter((x) => x.assignees.some((a) => a.userId === u.id));
    if (!mine.length) continue;
    const todo = mine.filter((x) => x.state === "SCHEDULED"), at = mine.findLast((x) => x.state !== "SCHEDULED"); // `at`: where they are, or are driving to
    // The stop can go anywhere among their stops in its own block...
    let lo = todo.filter((x) => block(x, v) < 0).length;
    const hi = todo.length - todo.filter((x) => block(x, v) > 0).length;
    // ...but not above the stop they're at. `passed`: they are already beyond its block, so it would mean going back.
    const passed = !!at && block(at, v) > 0;
    if (at && !passed) lo = Math.max(lo, todo.filter((x) => visits.indexOf(x) < visits.indexOf(at)).length);
    const p: Place = { userId: u.id, gap: hi, todo, at, passed, cost: 0, sameCommunity: mine.some((x) => x.property.communityCode === v.property.communityCode), load: mine.length };
    if (pin) {
      const done = at ? null : await db.visit.findFirst({ where: { businessId, completedById: u.id, completedAt: { gte: localDayStart(today) }, property: { lat: { not: null }, lng: { not: null } } }, orderBy: { completedAt: "desc" }, select: { property: { select: { lat: true, lng: true } } } });
      const from = pointOf(at?.property.lat ?? null, at?.property.lng ?? null) ?? pointOf(done?.property.lat ?? null, done?.property.lng ?? null) ?? pointOf(u.startLat, u.startLng) ?? depot;
      const pinned = todo.filter((x) => x.property.lat != null && x.property.lng != null);
      const pts = [from, ...pinned.map((x) => ({ lat: x.property.lat!, lng: x.property.lng! })), pointOf(u.endLat, u.endLng) ?? depot, pin];
      const m = (await travelMatrix(pts)).minutes, me = pts.length - 1;
      const i = (x: RouteVisit | undefined, none: number) => (x ? pinned.indexOf(x) + 1 : none); // a stop's row in the matrix
      p.cost = Infinity;
      for (let g = lo; g <= hi; g++) {
        const a = i(todo.slice(0, g).findLast((x) => pinned.includes(x)), 0), b = i(todo.slice(g).find((x) => pinned.includes(x)), me - 1);
        const added = m[a][me] + m[me][b] - m[a][b];
        if (added < p.cost - 0.01) { p.cost = added; p.gap = g; }
      }
    } else p.cost = p.load; // no map pin: the least-loaded route, after its last stop (an address with no pin has no community, and those come last)
    const tie = best && Math.abs(p.cost - best.cost) < 0.01;
    if (!best || Number(p.passed) < Number(best.passed) || (p.passed === best.passed && (tie ? Number(p.sameCommunity) - Number(best.sameCommunity) || best.load - p.load : best.cost - p.cost) > 0)) best = p;
  }
  if (!best) return; // nobody is out: it waits for the owner, as it always did
  const { userId, gap, todo, at } = best, u = users.find((x) => x.id === userId)!, name = u.name || u.email.split("@")[0];

  // A number of its own that puts it there: above the stop before it (or the one they're at) and below the one after, where those share its block.
  const before = [todo[gap - 1], at].filter((x): x is RouteVisit => !!x && block(x, v) === 0), after = todo[gap] && block(todo[gap], v) === 0 ? todo[gap] : null;
  const low = Math.max(-Infinity, ...before.map(key)), high = after ? key(after) : Infinity;
  const sort = low === Infinity || (after && high - low < 2) ? null // no room between them: number the block afresh, below
    : high < Infinity ? (low > -Infinity ? Math.floor((low + high) / 2) : high - 5) : low > -Infinity ? low + 5 : after ? 0 : undefined; // undefined: nothing to stand between
  const mates = visits.filter((x) => x.id !== v.id && block(x, v) === 0);
  mates.splice(after ? mates.indexOf(after) : Math.max(...before.map((x) => mates.indexOf(x))) + 1, 0, v);

  const prev = todo[gap - 1] ?? at, where = prev ? `after ${street(prev)}` : `before ${street(todo[gap])}`;
  await db.$transaction(async (tx) => {
    // Still to do and still nobody's: the owner (or a second booking) may have got there first. Locked first, so the
    // check below sees what another insert of this same visit, at this very moment, has just saved.
    await tx.$queryRaw`SELECT id FROM "Visit" WHERE id = ${v.id} FOR UPDATE`;
    const took = await tx.visit.updateMany({ where: { id: v.id, state: "SCHEDULED", assignees: { none: { user: { active: true } } } }, data: { state: "SCHEDULED", ...(sort != null ? { routeSort: sort } : {}) } });
    if (!took.count) return;
    if (sort === null) for (const [i, x] of mates.entries()) await tx.visit.update({ where: { id: x.id }, data: { routeSort: (i + 1) * 10 } });
    await tx.visitAssignee.createMany({ data: [{ visitId: v.id, userId }], skipDuplicates: true });
    await logActivity(tx, {
      businessId, type: "visit.auto_routed", entityType: "Visit", entityId: v.id, clientId: v.job.client.id, jobId: v.jobId, snowEventId: v.snowEventId ?? undefined,
      data: { userId, noPin: !pin, changes: [{ field: "Given to", from: "", to: name }, { field: "Slotted", from: "", to: pin ? where : `${where} (no map pin)` }] },
    });
    // What, and where in their stops. Never prices. Someone with no device for a push gets the usual assignment alert.
    if (!(await pushNotice(tx, { businessId, user: u, title: "New stop added", body: `${street(v)}, ${where}`, path: "/run", dedupeKey: `auto-insert:${v.id}` }))) await alertAssigned(tx, businessId, null, [userId], today);
    if (!pin) for (const to of env.ownerEmails) await enqueue(tx, {
      businessId, template: "owner.notice", to, priority: 2, dedupeKey: `auto-insert:${v.id}:no-pin:${to}`,
      props: { title: `${street(v)} has no map pin`, body: `It was booked for today, so it went on the end of ${name}’s route. Put a pin on the address and it can be placed properly, or move it on the Route page.`, path: `/visits/${v.id}` },
    });
  });
}
