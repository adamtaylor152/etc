// Work booked for now goes onto a route by itself, so nobody has to double back for it: snow work booked while a storm
// is going (it joins the storm first, ops/storms.ts joinStorm), and any visit booked for today. It is given to one of
// the people with stops still to do today, at the place in their stops that adds the least driving (the planner's own
// travel estimates, routing-matrix.ts: road minutes when road routing is on), and never ahead of the stop they are at or
// driving to.
//
// Only where it is AHEAD of the crew. An address is BEHIND a person when, in that person's stops for today in route order
// (done and still to do), the cheapest place for it among the stops of its own community comes before the stop the person
// is at, or last finished, AND that person has no stop of that community still to do before that place (they worked out
// of order, or the communities were re-ordered mid-day: they are coming back that way anyway). When it is behind everyone working its community today (or, if nobody is, behind everyone who
// is out), nobody is sent back for a booking the client made (`defer`: the public form, the client hub, the phone
// assistant): the visit is booked for tomorrow instead and stays off today's route. Work the office dated for today stays
// today: it goes at the end of its community's stops on the nearest person's route, and the activity says it is behind.
// So does a one-time shovel that took the plan's stop at its address off today's route: the address keeps today's stop.
//
// The route's order (routing.ts) is community first, then "do first" addresses, then each stop's own number. So the
// place is chosen among the person's stops in the new stop's community, and saved as that visit's own number
// (Visit.routeSort, a "this day only" order): communities stay together and the standing route isn't rewritten.
// Every path that books such work, or makes a visit today's (moved to today, a redo, a job reopened, a plan resumed), calls
// autoInsert() after its own transaction; it never fails the booking. ponytail: repeating visits and renewals don't.
import { addDays, toDbDate, todayLocal } from "../dates";
import { db, type Tx } from "../db";
import { enqueue, kickOutbox } from "../email/outbox";
import { env } from "../env";
import { pushNotice } from "../push";
import { logActivity } from "../records";
import { depotOf, onDay, pointOf, routeVisits, type RouteVisit } from "../routing";
import { travelMatrix } from "../routing-matrix";
import { getSettings } from "../settings";
import { OPEN_VISIT } from "../status/visit";
import { alertAssigned } from "./assign-alerts";
import { joinStorm, tookPlace } from "./storms";

const street = (v: RouteVisit) => v.property.formatted.split(",")[0];
const key = (v: RouteVisit) => v.routeSort ?? v.property.routeSort ?? Infinity; // as routing.ts: none = last

/** In the transaction that moves a client's booking to tomorrow: whatever must say that day, or the move doesn't happen. */
type Defer = (tx: Tx, day: string) => Promise<unknown>;
/** A job's new work (or just `visitId`, an extra visit on a job that had some; null: the job's visits as they stand, put
 *  back or moved to today, with no storm joined). Returns the day a visit was moved to because
 *  its address is behind the crew (tomorrow), else null: whoever tells the client when must say that day. `defer`: the
 *  client booked it (not the office), so behind the crew is tomorrow. */
export async function autoInsert(businessId: string, jobId: string, visitId?: string | null, defer?: Defer): Promise<string | null> {
  let moved: string | null = null;
  try {
    if (!(await getSettings(db, businessId)).autoInsert) return null;
    if (visitId === undefined) await db.$transaction((tx) => joinStorm(tx, businessId, jobId));
    const today = todayLocal();
    const { visits } = await routeVisits(businessId, { jobId, state: "SCHEDULED", AND: [onDay(today)], ...(visitId ? { id: visitId } : {}) }); // a held job's are off the route
    for (const v of visits) if (!v.assignees.length && !v.job.closedAt) moved = (await insert(businessId, v.id, today, defer)) ?? moved;
    kickOutbox();
  } catch (e) { console.error(`auto-insert: job ${jobId}`, e); } // the booking is saved either way; the owner assigns it as before
  return moved;
}

async function insert(businessId: string, visitId: string, today: string, defer?: Defer): Promise<string | null> {
  const [{ visits: day }, order, biz, users] = await Promise.all([
    routeVisits(businessId, { AND: [onDay(today)], state: { in: [...OPEN_VISIT, "COMPLETED"] } }), // done today too: where each person has got to
    db.serviceCommunity.findMany({ where: { businessId }, select: { communityCode: true, sortOrder: true } }),
    db.business.findUniqueOrThrow({ where: { id: businessId }, select: { depotLat: true, depotLng: true } }),
    db.user.findMany({ where: { businessId, active: true } }),
  ]);
  const visits = day.filter((x) => OPEN_VISIT.includes(x.state));
  const v = visits.find((x) => x.id === visitId);
  if (!v || v.assignees.length) return null;
  const ranks = new Map(order.map((o) => [o.communityCode, o.sortOrder]));
  const rank = (x: RouteVisit) => ranks.get(x.property.communityCode ?? "") ?? Infinity;
  /** Where the route's order puts two stops before their own numbers count: 0 = they share a block. */
  const block = (a: RouteVisit, b: RouteVisit) => (rank(a) === rank(b) ? 0 : rank(a) - rank(b)) || Number(b.property.routePriority) - Number(a.property.routePriority);
  const pin = pointOf(v.property.lat, v.property.lng), depot = depotOf(biz);

  // Everyone with stops still to do today, and the best place for this one in each person's.
  type Place = { userId: string; gap: number; todo: RouteVisit[]; at?: RouteVisit; behind: boolean; cost: number; end: number; endCost: number; sameCommunity: boolean; load: number };
  const places: Place[] = [];
  for (const u of users) {
    const mine = visits.filter((x) => x.assignees.some((a) => a.userId === u.id));
    if (!mine.length) continue;
    const todo = mine.filter((x) => x.state === "SCHEDULED"), at = mine.findLast((x) => x.state !== "SCHEDULED"); // `at`: where they are, or are driving to
    // The stop can go anywhere among their stops in its own block...
    let lo = todo.filter((x) => block(x, v) < 0).length;
    const hi = todo.length - todo.filter((x) => block(x, v) > 0).length;
    // ...but not above the stop they're at. (Already beyond its block: it is behind them, below.)
    if (at && block(at, v) <= 0) lo = Math.max(lo, todo.filter((x) => visits.indexOf(x) < visits.indexOf(at)).length);
    // Their whole day in route order, and where they have got to in it: the stop they're at, else the one they finished last.
    const all = day.filter((x) => (x.assignees.some((a) => a.userId === u.id) || x.completedById === u.id) && x.property.lat != null && x.property.lng != null);
    const pos = at ?? all.filter((x) => x.state === "COMPLETED" && x.completedById === u.id).sort((a, b) => (b.completedAt?.getTime() ?? 0) - (a.completedAt?.getTime() ?? 0))[0];
    const p: Place = { userId: u.id, gap: hi, todo, at, behind: false, cost: 0, end: hi, endCost: 0, sameCommunity: [...mine, ...all].some((x) => x.property.communityCode === v.property.communityCode), load: mine.length };
    if (pin) {
      const from = pointOf(pos?.property.lat ?? null, pos?.property.lng ?? null) ?? pointOf(u.startLat, u.startLng) ?? depot;
      const pts = [from, ...all.map((x) => ({ lat: x.property.lat!, lng: x.property.lng! })), pointOf(u.endLat, u.endLng) ?? depot, pointOf(u.startLat, u.startLng) ?? depot, pin];
      const m = (await travelMatrix(pts)).minutes, me = pts.length - 1, start = me - 1, end = me - 2;
      const i = (x: RouteVisit | undefined, none: number) => (x ? all.indexOf(x) + 1 : none); // a stop's row in the matrix
      const added = (a: number, b: number) => m[a][me] + m[me][b] - m[a][b];
      p.cost = Infinity;
      for (let g = lo; g <= hi; g++) {
        const cost = added(i(todo.slice(0, g).findLast((x) => all.includes(x)), 0), i(todo.slice(g).find((x) => all.includes(x)), end));
        if (cost < p.cost - 0.01) { p.cost = cost; p.gap = g; }
        if (g === hi) p.endCost = cost;
      }
      // Ahead or behind (see the top of this file): its cheapest place among the day's stops of its own community, done
      // or not, against where they are. Equal places count as the later one. ponytail: a position with no map pin is no position.
      let near = Infinity, place = 0;
      for (let g = all.filter((x) => block(x, v) < 0).length; g <= all.length - all.filter((x) => block(x, v) > 0).length; g++) {
        const cost = added(g ? i(all[g - 1], 0) : start, i(all[g], end));
        if (cost <= near + 0.01) { near = cost; place = g; }
      }
      p.behind = !!pos && place <= all.indexOf(pos) && !all.slice(0, place).some((x) => OPEN_VISIT.includes(x.state) && block(x, v) === 0); // one of its block still to do before it: they are coming back
    } else p.cost = p.load; // no map pin: the least-loaded route, after its last stop (an address with no pin has no community, and those come last)
    places.push(p);
  }
  if (!places.length) return null; // nobody is out: it waits for the owner, as it always did
  // Behind the crew working its community (nobody is: behind everyone out): tomorrow, and not on today's route.
  const there = places.filter((p) => p.sameCommunity);
  const late = (there.length ? there : places).every((p) => p.behind);
  // Not one that took the plan's stop off today's route (storms.ts rideAlong): that address had a stop today and keeps it.
  if (late && defer && !(await tookPlace(v.id))) return tomorrow(businessId, v, today, defer);
  // The office's own date stands (and that one's): after the last of its community's stops, on the route that is nearest to there.
  if (late) for (const p of places) { p.gap = p.end; p.cost = p.endCost; }
  let best: Place | null = null;
  for (const p of late ? places : places.filter((p) => !p.behind)) {
    const tie = best && Math.abs(p.cost - best.cost) < 0.01;
    if (!best || (tie ? Number(p.sameCommunity) - Number(best.sameCommunity) || best.load - p.load : best.cost - p.cost) > 0) best = p;
  }
  if (!best) return null;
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
      data: { userId, noPin: !pin, changes: [{ field: "Given to", from: "", to: name }, late ? { field: "Behind the crew", from: "", to: "added at the end of today’s route" } : { field: "Slotted", from: "", to: pin ? where : `${where} (no map pin)` }] },
    });
    // What, and where in their stops. Never prices. Someone with no device for a push gets the usual assignment alert.
    if (!(await pushNotice(tx, { businessId, user: u, title: "New stop added", body: `${street(v)}, ${where}`, path: "/run", dedupeKey: `auto-insert:${v.id}` }))) await alertAssigned(tx, businessId, null, [userId], today);
    if (!pin) for (const to of env.ownerEmails) await enqueue(tx, {
      businessId, template: "owner.notice", to, priority: 2, dedupeKey: `auto-insert:${v.id}:no-pin:${to}`,
      props: { title: `${street(v)} has no map pin`, body: `It was booked for today, so it went on the end of ${name}’s route. Put a pin on the address and it can be placed properly, or move it on the Route page.`, path: `/visits/${v.id}` },
    });
  });
  return null;
}

/** Behind the crew: the visit is booked for tomorrow and left off today's route, for the owner to see. A storm's visit stays the storm's. */
async function tomorrow(businessId: string, v: RouteVisit, today: string, say: Defer) {
  const day = addDays(today, 1);
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Visit" WHERE id = ${v.id} FOR UPDATE`;
    const took = await tx.visit.updateMany({ where: { id: v.id, state: "SCHEDULED", assignees: { none: { user: { active: true } } } }, data: { scheduledDate: toDbDate(day) } });
    if (!took.count) return null;
    await logActivity(tx, {
      businessId, type: "visit.behind_crew", entityType: "Visit", entityId: v.id, clientId: v.job.client.id, jobId: v.jobId, snowEventId: v.snowEventId ?? undefined,
      data: { date: day },
    });
    await say(tx, day);
    return day;
  });
}
