// Storm operations (Aspire-style snow events). "Start storm" creates a visit for every every-snowfall plan
// whose trigger the storm meets. Everything here is safe to re-run: visits are unique per (job, storm, push).
import { skippedByPerson } from "./visits";
import { Prisma, type SnowEvent, type VisitState } from "@/generated/prisma/client";
import { enqueue, enqueueSms, kickOutbox } from "../email/outbox";
import { env } from "../env";
import { forecast } from "../forecast";
import { getSettings } from "../settings";
import { prettyDate, todayLocal, toDbDate } from "../dates";
import { db, type Tx } from "../db";
import { logActivity, nextNumber } from "../records";
import { dueDepth, mergeLog, readLog } from "../snow/days";
import { plansTriggered } from "../snow/select";
import { seasonFor } from "../booking/create";
import { OPEN_VISIT, TransitionError } from "../status/visit";
import { CARS_KEY, carsOn, ICE_MELT, isCars, WALK_PREFIX } from "../billing/charges";
import { invoiceUnbilled } from "./invoices";
import { alertAssigned } from "./assign-alerts";
import { asJson, rebuildCharges, type PricedAs } from "./visit-charges";

type Actor = { id: string; businessId: string };
type Storm = SnowEvent & { season: { defaultTriggerCm: number } };

/**
 * ONE CLEARING: the rule every path that makes, puts back, takes over, re-dates or finishes a storm stop goes by. Return
 * visits and redos are extra visits and never count.
 *  1. An address has one clearing a storm round, and one charge, whichever job (plan or one-time) it is on: `covers`.
 *  2. A job has one storm stop still to do, whichever storm it is on: `openElsewhere`. A new round takes over the one left
 *     on a storm that is over (planStops; a one-time shovel left there rides, waitingForSnow) instead of adding a second.
 * A round is the address's own: the one its plan's latest stop of the storm is in (`addressRound`), not the latest any plan got.
 * Who goes by it: plansHit and planStops (start, a new depth, a push, joinStorm, planTakesOver), rideAlong (the same,
 * for one-time shovels), addDay, inTheWay (putBack: a plan resumed, a job reopened; visits.ts: a stop reopened by hand),
 * doneCovers (visits.ts: every Done, so a late one too: what comes off the route, and whether it is charged; planDoneReplaces:
 * the one-time job whose stop the plan's Done took off), chargeMoves (visits.ts: the stop carrying the charge cancelled or
 * skipped), stillCleared (booking/create.ts: what a client is told).
 * auto-insert.ts only re-dates a stop (tomorrow): it stays its storm's, and the next storm takes it over here. Never one
 * that took a plan's stop off today's route (tookPlace): that address keeps its stop today.
 */
/**
 * Rule 1. A stop of this storm that covers its address for a round: still to do, or done since that round began (`since`).
 * `doneBy`: only a done stop of that kind of job counts.
 */
const covers = (snowEventId: string, since: Date, doneBy?: "SNOW_PLAN"): Prisma.VisitWhereInput => ({
  snowEventId, isReturn: false, isRedo: false,
  OR: [{ state: { in: OPEN_VISIT } }, { state: "COMPLETED", completedAt: { gte: since }, ...(doneBy ? { job: { kind: doneBy } } : {}) }],
});
/** Rule 2. A job's storm stop still to do, on any storm; and on another storm than this one. */
const openStorm: Prisma.VisitWhereInput = { snowEventId: { not: null }, isReturn: false, isRedo: false, state: { in: OPEN_VISIT } };
const openElsewhere = (snowEventId: string): Prisma.VisitWhereInput => ({ ...openStorm, NOT: { snowEventId } });
/** When round `push` of a storm began: the storm's start, or when that round was added (it's in the activity). One not added yet begins now. */
async function roundStart(tx: Tx | typeof db, ev: { id: string; activatedAt: Date | null }, push: number) {
  if (push <= 1) return ev.activatedAt ?? new Date();
  const added = await tx.activityEvent.findFirst({ where: { entityType: "SnowEvent", entityId: ev.id, type: "storm.push", data: { path: ["push"], equals: push } }, orderBy: { at: "asc" }, select: { at: true } });
  return added?.at ?? new Date();
}
/**
 * When the round an address is in began: its plan's latest stop of this storm. Another plan's extra day, or a push this
 * one got no stop in, starts no new round here. No plan stop there: the storm's latest round.
 */
async function addressRound(tx: Tx | typeof db, ev: { id: string; activatedAt: Date | null; pushCount: number }, propertyId: string) {
  const last = await tx.visit.findFirst({ where: { snowEventId: ev.id, propertyId, isReturn: false, isRedo: false, job: { kind: "SNOW_PLAN" } }, orderBy: { pushNumber: "desc" }, select: { pushNumber: true } });
  return roundStart(tx, ev, last?.pushNumber ?? ev.pushCount);
}
/** Not while a storm is starting, or another change to who it visits is being made. Take it before any row of a visit or job. */
export const stormLock = (tx: Tx, businessId: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`storm:${businessId}`}))`;

/** The plans a round at this depth goes to. Not one whose driveway a one-time shovel of this storm covers for that round. */
async function plansHit(tx: Tx | typeof db, ev: Storm, cm: number, push: number) {
  const plans = await tx.job.findMany({
    where: { businessId: ev.businessId, kind: "SNOW_PLAN", seasonId: ev.seasonId, closedAt: null, planPausedAt: null, sizeHoldAt: null, ...(push > 1 ? { oneVisitPerStorm: false } : {}), // held = waiting on a new-price OK
      NOT: [{ property: { visits: { some: { ...covers(ev.id, await roundStart(tx, ev, push)), job: { kind: "ONE_OFF" } } } } },
        // Nor one with a stop of another storm on a route now (that storm is going, or someone is on the way or there). One left on a storm that is over: planStops.
        { visits: { some: { ...openElsewhere(ev.id), OR: [{ snowEvent: { status: "ACTIVE" } }, { state: { not: "SCHEDULED" } }] } } }] },
  });
  return plansTriggered(plans, cm, ev.season.defaultTriggerCm);
}
const depthOf = (ev: SnowEvent) => ev.measuredCm ?? ev.forecastCm ?? 0;

/** The plans a push added by hand goes to: the ones this depth triggers, less any that still has a visit of this storm to do
 *  (that visit covers it, as it does when the depth changes or a day is added). `triggered`: before leaving those out. */
async function plansForPush(tx: Tx | typeof db, ev: Storm) {
  const hit = await plansHit(tx, ev, depthOf(ev), ev.pushCount + 1);
  const toDo = new Set((await tx.visit.findMany({ where: { snowEventId: ev.id, isReturn: false, isRedo: false, state: { in: OPEN_VISIT } }, select: { jobId: true } })).map((v) => v.jobId));
  return { triggered: hit.length, ids: new Set(hit.filter((p) => !toDo.has(p.id)).map((p) => p.id)) };
}
/** A plan's visit in round `push` of this storm. */
const stormVisit = (ev: SnowEvent, p: { id: string; propertyId: string; iceMelt: boolean }, push: number, day: string) => ({
  businessId: ev.businessId, jobId: p.id, propertyId: p.propertyId, snowEventId: ev.id, pushNumber: push,
  scheduledDate: toDbDate(day), anytime: true, source: "SNOW_EVENT" as const,
  iceMeltApplied: p.iceMelt || null,
});
/**
 * A plan's stops for a round (plansHit chose the plans). Rule 2: a stop one of them still has to do on a storm that is over
 * becomes this round's, not a second one beside it (and any more of them left there are cancelled). How many the round gained.
 */
async function planStops(tx: Tx, ev: SnowEvent, plans: { id: string; propertyId: string; iceMelt: boolean }[], push: number, day: string) {
  const left = await tx.visit.findMany({ where: { ...openElsewhere(ev.id), jobId: { in: plans.map((p) => p.id) } }, orderBy: { createdAt: "asc" }, select: { id: true, jobId: true, job: { select: { clientId: true } } } });
  const here = new Set((await tx.visit.findMany({ where: { snowEventId: ev.id, pushNumber: push, jobId: { in: left.map((v) => v.jobId) } }, select: { jobId: true } })).map((v) => v.jobId));
  const has = new Set<string>();
  let taken = 0;
  for (const v of left) {
    if (here.has(v.jobId)) continue; // it has this round's already (skipped, done): nothing is added, as before
    if (has.has(v.jobId)) await tx.visit.update({ where: { id: v.id }, data: { state: "CANCELLED" } });
    else { await tx.visit.update({ where: { id: v.id }, data: { snowEventId: ev.id, pushNumber: push, scheduledDate: toDbDate(day), depthCm: null, routeSort: null } }); taken++; }
    await logActivity(tx, { businessId: ev.businessId, type: has.has(v.jobId) ? "visit.cancelled" : "visit.taken_over", entityType: "Visit", entityId: v.id, actorType: "SYSTEM", clientId: v.job.clientId, jobId: v.jobId, snowEventId: ev.id });
    has.add(v.jobId);
  }
  const fresh = plans.filter((p) => !left.some((v) => v.jobId === p.id));
  return taken + (await tx.visit.createMany({ skipDuplicates: true, data: fresh.map((p) => stormVisit(ev, p, push, day)) })).count;
}
/** One-time shovelling bookings waiting for snow: "as soon as possible", dated on/before `day`, or left on a storm that is
 *  over with its day still to come (booked behind the crew: tomorrow's). ponytail: one left there from a day gone by stays
 *  as it was, off every route; it isn't brought back by itself. Which of them a storm takes: rideAlong. */
const waitingForSnow = (businessId: string, day: string) => ({
  businessId, state: "SCHEDULED" as const, isRedo: false, isReturn: false, // a redo keeps the day it was booked for
  job: { kind: "ONE_OFF" as const, closedAt: null, sizeHoldAt: null, title: { startsWith: "Snow" } },
  OR: [{ snowEventId: null, OR: [{ scheduledDate: null }, { scheduledDate: { lte: toDbDate(day) } }] }, { snowEvent: { status: { not: "ACTIVE" as const } }, scheduledDate: { gte: toDbDate(day) } }],
});
/** Of those, the ones booked with no day ("as soon as possible"): a plan at the address takes the next snowfall instead. */
const UNDATED = { snowEventId: null, scheduledDate: null };

/**
 * Rule 1 for one-time shovels waiting for snow (`which` of them): the ones this storm takes, from `day`. By address:
 *  - another one-time shovel's stop of this storm is still to do there, or the plan's was done in the address's own round:
 *    it waits for the next snow;
 *  - the plan's stop is still to do there: one booked for "the next snowfall" waits (the plan takes it: supersede). One with
 *    a day of its own rides, and the plan's stop nobody has started on comes off, as it is never made when a storm starts
 *    (plansHit): one stop, the one-time's price, in the plan stop's place: whoever had that stop has this one, and it
 *    is today's whatever the route check says (tookPlace). A plan stop someone is on the way to or at stays: the first
 *    Done there takes the other off, or saves the second with no charge (doneCovers).
 * `actorId`: whoever was already on one of those bookings is told it is today's.
 */
async function rideAlong(tx: Tx, ev: SnowEvent, day: string, which: Prisma.VisitWhereInput, actorId?: string) {
  const ids = (await tx.visit.findMany({ where: { AND: [waitingForSnow(ev.businessId, day), which] }, select: { id: true } })).map((w) => w.id);
  if (!ids.length) return;
  // Locked, then read again, before anything is decided: an "on my way" or the office's change of people on one of
  // them waits for this, or is seen (it is then no longer waiting, and takes nothing).
  await tx.$queryRaw`SELECT id FROM "Visit" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
  const waiting = await tx.visit.findMany({ where: { AND: [waitingForSnow(ev.businessId, day), which, { id: { in: ids } }] }, select: { id: true, propertyId: true, scheduledDate: true, snowEventId: true } });
  if (!waiting.length) return;
  const there = await tx.visit.findMany({
    where: { snowEventId: ev.id, isReturn: false, isRedo: false, propertyId: { in: waiting.map((w) => w.propertyId) } },
    select: { id: true, jobId: true, propertyId: true, state: true, completedAt: true, pushNumber: true, job: { select: { kind: true, clientId: true } } },
  });
  const ride: string[] = [], place: { of: string; to: string }[] = [];
  for (const w of waiting) {
    const at = there.filter((v) => v.propertyId === w.propertyId), plan = at.filter((v) => v.job.kind === "SNOW_PLAN"), toDo = plan.filter((v) => OPEN_VISIT.includes(v.state));
    const since = await roundStart(tx, ev, plan.length ? Math.max(...plan.map((v) => v.pushNumber ?? 1)) : ev.pushCount); // as addressRound
    if (at.some((v) => v.job.kind !== "SNOW_PLAN" && OPEN_VISIT.includes(v.state)) || plan.some((v) => v.state === "COMPLETED" && v.completedAt! >= since)) continue;
    if (toDo.length && w.snowEventId === null && w.scheduledDate === null) continue;
    ride.push(w.id);
    for (const v of toDo.filter((v) => v.state === "SCHEDULED")) {
      // Someone set off there since it was read ("on my way" takes no storm lock): it stays, and this one rides beside it.
      if (!(await tx.visit.updateMany({ where: { id: v.id, state: "SCHEDULED" }, data: { state: "CANCELLED" } })).count) continue;
      await logActivity(tx, { businessId: ev.businessId, type: "visit.cancelled", entityType: "Visit", entityId: v.id, actorType: "SYSTEM", clientId: v.job.clientId, jobId: v.jobId, snowEventId: ev.id, data: { coveredBy: w.id } });
      place.push({ of: v.id, to: w.id });
    }
  }
  const where = { id: { in: ride }, state: "SCHEDULED" as const };
  // Whoever was already on one of those bookings (on another day, or none) now has it today.
  const riders = actorId ? await tx.visitAssignee.findMany({ where: { visit: { ...where, OR: [{ scheduledDate: null }, { scheduledDate: { not: toDbDate(day) } }] } }, select: { userId: true } }) : [];
  await tx.visit.updateMany({ where, data: { snowEventId: ev.id, scheduledDate: toDbDate(day) } });
  if (actorId) await alertAssigned(tx, ev.businessId, actorId, riders.map((r) => r.userId), day);
  // The address had a stop on that route and still has one: same people, same place in their day. Nobody is alerted.
  // One the office already gave someone keeps them, and its own place: never on two routes. (Its row is locked by the
  // update above, and the office's change of people locks it first too (moveVisit): one of the two waits for the other.)
  for (const p of place) {
    if (await tx.visitAssignee.count({ where: { visitId: p.to, user: { active: true } } })) continue; // someone who has left sends no crew
    const was = await tx.visit.findUniqueOrThrow({ where: { id: p.of }, select: { routeSort: true, assignees: { select: { userId: true } } } });
    await tx.visitAssignee.createMany({ skipDuplicates: true, data: was.assignees.map((a) => ({ visitId: p.to, userId: a.userId })) });
    if (was.routeSort != null) await tx.visit.updateMany({ where: { id: p.to, routeSort: null }, data: { routeSort: was.routeSort } });
  }
}
/** Did this stop take another job's stop off the route (rideAlong)? Then it is today's stop at an address that had one: never "behind the crew". */
export const tookPlace = async (visitId: string) => !!(await db.activityEvent.count({ where: { type: "visit.cancelled", data: { path: ["coveredBy"], equals: visitId } } }));
/** Did this stop come off the route because another job's stop covered its address (rideAlong, doneCovers), and not by a person since? */
async function cameOff(tx: Tx, visitId: string) {
  const last = await tx.activityEvent.findFirst({ where: { entityType: "Visit", entityId: visitId, type: "visit.cancelled" }, orderBy: { at: "desc" }, select: { data: true } });
  return !!(last?.data as { coveredBy?: string } | null)?.coveredBy;
}

/**
 * A one-time shovel still waiting for snow, with no day of its own, where an every-snowfall plan covers that snowfall: it
 * would be a second visit and a second charge (or the dearer of the two). Closed the way the office closes a job, so
 * reopening brings the visit back. `by`: the client who bought the plan; nobody = a storm found the plan's stop there.
 */
export async function supersede(tx: Tx, businessId: string, where: Prisma.JobWhereInput, planAt: (propertyId: string) => { jobId: string; visitId?: string } | undefined, by?: string) {
  const waiting = await tx.job.findMany({
    where: { ...where, businessId, kind: "ONE_OFF", closedAt: null, title: { startsWith: "Snow" }, visits: { some: {}, every: { state: "SCHEDULED", ...UNDATED, isRedo: false } } },
    select: REPLACED,
  });
  for (const w of waiting) {
    const to = planAt(w.propertyId), add = await closeReplaced(tx, businessId, w, w.visits.map((v) => v.id), to, by);
    if (!add) continue;
    const body = `Their one-time shovel (job #${w.number}) was waiting for snow with this on it: ${add.asked}. This storm their every-snowfall plan’s visit is the one on the route, so the one-time job was closed as replaced. ${add.outcome}`;
    for (const email of env.ownerEmails) await enqueue(tx, { businessId, template: "owner.notice", to: email, priority: 2, dedupeKey: `job:${w.id}:replaced:addons:${email}`, props: { title: `${w.property.formatted.split(",")[0]}: the plan took over a one-time shovel that had add-ons`, body, path: to?.visitId ? `/visits/${to.visitId}` : `/jobs/${to?.jobId ?? w.id}` } });
  }
  return waiting.length;
}
/**
 * The same when the take-over happens at the door: the plan's stop was done first, so the one-time shovel's stop there
 * came off the route (doneCovers `off`). A one-time snow job left with nothing but cancelled stops is closed as replaced
 * and the client is told once. What they ordered on it is NOT carried onto the plan's visit: that visit is done, and the
 * crew were never shown it there, so it may not have been done and is not billed. The owner is told what it was.
 * Returns what to add to the owner's notice about that Done, per job closed.
 */
export async function planDoneReplaces(tx: Tx, businessId: string, plan: { id: string; jobId: string }, off: { id: string; jobId: string; job: { kind: string } }[]) {
  const said: string[] = [];
  for (const jobId of new Set(off.filter((o) => o.job.kind === "ONE_OFF").map((o) => o.jobId))) {
    const w = await tx.job.findFirst({ where: { id: jobId, businessId, closedAt: null, title: { startsWith: "Snow" }, visits: { every: { state: "CANCELLED" } } }, select: REPLACED });
    if (!w) continue;
    const add = await closeReplaced(tx, businessId, w, off.filter((o) => o.jobId === jobId).map((o) => o.id), { jobId: plan.jobId }); // no visit: nothing is carried
    said.push(`That one-time job (#${w.number}) was closed as replaced by their plan.${add ? ` It had this on it: ${add.asked}. Nothing was added to the bill: the crew weren’t shown it on the plan’s stop. If it was done, add it with “Add what they booked” on this visit before it’s invoiced; if not, add a return visit.` : ""}`);
  }
  return said;
}
/** The one-time shovels a plan visit's Done closed as replaced (planDoneReplaces): their stops came off for it (doneCovers). */
export async function replacedBy(tx: Tx | typeof db, businessId: string, visitId: string) {
  const off = await tx.activityEvent.findMany({ where: { businessId, type: "visit.cancelled", data: { path: ["coveredBy"], equals: visitId } }, select: { entityId: true } });
  return tx.job.findMany({ where: { businessId, kind: "ONE_OFF", closeReason: "Replaced by their every-snowfall plan", visits: { some: { id: { in: off.map((e) => e.entityId) } } } }, select: REPLACED });
}
/**
 * The owner says what those had on them was done: it goes on the plan's visit as carryAddOns puts it on one before the
 * work (at the price they booked it at, less what the plan has, never twice). The caller locks the visit and re-prices it.
 */
export async function carryReplaced(tx: Tx, businessId: string, plan: { id: string; jobId: string }) {
  for (const w of await replacedBy(tx, businessId, plan.id)) await carryAddOns(tx, businessId, w, { jobId: plan.jobId, visitId: plan.id });
}
const REPLACED = { id: true, number: true, clientId: true, propertyId: true, lineItems: { orderBy: { sortOrder: "asc" } }, visits: { select: { id: true, extras: true } }, property: { select: { formatted: true } } } satisfies Prisma.JobSelect;
type Replaced = Prisma.JobGetPayload<{ select: typeof REPLACED }>;
/**
 * Close a one-time shovel as replaced by the address's plan: its stops (`cancelled`: kept, so reopening the job brings
 * them back) come off, the client is told once (not one who bought the plan just now, `by`: they were told then), and
 * what they ordered on top is carried (carryAddOns: its answer, for the owner's notice).
 */
async function closeReplaced(tx: Tx, businessId: string, w: Replaced, cancelled: string[], to?: { jobId: string; visitId?: string }, by?: string) {
  await tx.visit.updateMany({ where: { id: { in: cancelled } }, data: { state: "CANCELLED" } });
  await tx.job.update({ where: { id: w.id }, data: { closedAt: new Date(), closeReason: "Replaced by their every-snowfall plan" } });
  await logActivity(tx, { businessId, type: "job.closed", entityType: "Job", entityId: w.id, clientId: w.clientId, jobId: w.id, data: { cancelled, replacedBy: to?.jobId }, ...(by ? { actorType: "CLIENT" as const, actorClientId: by } : { actorType: "SYSTEM" as const }) });
  if (by) return null; // they bought the plan just now, and were told then
  // A storm did it: they are told once, as their booking was confirmed (email; a text only if they opted in). No price.
  const client = await tx.client.findUniqueOrThrow({ where: { id: w.clientId } }), m = { businessId, props: { jobId: w.id }, entityType: "Job", entityId: w.id };
  if (client.email && !client.emailBouncedAt) await enqueue(tx, { ...m, template: "booking.replaced", to: client.email, replyTo: env.helpEmail, priority: 4, dedupeKey: `job:${w.id}:replaced`, clientId: client.id });
  await enqueueSms(tx, { ...m, template: "sms.booking_replaced", client, dedupeKey: `job:${w.id}:replaced:sms` });
  return carryAddOns(tx, businessId, w, to);
}
/**
 * What the client ordered on top of a one-time shovel closed as replaced (ice melt, cars, an extra added to the visit)
 * isn't dropped: it goes on the plan's stop for that storm as that visit's extras, at the price they booked it at
 * (VisitExtra: billed once with that visit), less what the plan itself lists: its ice melt, and as many cars as it
 * has (3 asked for where the plan has 1: 2 are carried). A season price with add-ons included covers what the plan
 * lists, nothing more. Any other line the one-time job had is named for the owner to add by hand. Returns the words
 * for the owner's notice, or null when there was nothing on top.
 * ponytail: an extra of the same kind already on the plan's visit is left as it is; what was asked is then "not added".
 */
async function carryAddOns(tx: Tx, businessId: string, w: Replaced, to?: { jobId: string; visitId?: string }) {
  const [, ...top] = w.lineItems; // the first line is the clearing itself
  const asked = [
    ...top.filter((l) => !l.name.startsWith(WALK_PREFIX)).map((l) => ({ serviceKey: l.name === "Ice melt" ? ICE_MELT : isCars(l.name) ? CARS_KEY : null, name: l.name, quantity: Number(l.quantity), unitPriceCents: l.unitPriceCents })), // the sidewalk is the address's: the plan has its own line
    ...w.visits.flatMap((v) => v.extras.map((e) => ({ serviceKey: e.serviceKey as string | null, name: e.name, quantity: e.quantity, unitPriceCents: e.unitPriceCents }))),
  ].filter((a, i, all) => !a.serviceKey || all.findIndex((o) => o.serviceKey === a.serviceKey) === i);
  if (!asked.length) return null;
  // What the plan's visit already bills: as it was priced when done (pricedAs), else the plan as it stands.
  const snap = to?.visitId ? (await tx.visit.findUnique({ where: { id: to.visitId }, select: { pricedAs: true } }))?.pricedAs as PricedAs | null | undefined : null;
  const plan = !to?.visitId ? null : snap && typeof snap === "object" && Array.isArray(snap.lineItems) ? { iceMelt: snap.iceMelt, lineItems: snap.lineItems }
    : await tx.job.findUnique({ where: { id: to.jobId }, select: { iceMelt: true, lineItems: { select: { name: true, quantity: true } } } });
  const onVisit = to?.visitId ? (await tx.visitExtra.findMany({ where: { visitId: to.visitId }, select: { serviceKey: true } })).map((e) => e.serviceKey) : [];
  // Of each thing asked for: how much the plan already has, and whether the rest can go on its visit.
  const rows = asked.map((a) => {
    const quantity = Math.max(1, Math.round(a.quantity));
    const has = !plan ? 0 : a.serviceKey === ICE_MELT ? Number(plan.iceMelt || plan.lineItems.some((l) => l.name === "Ice melt")) : a.serviceKey === CARS_KEY ? carsOn(plan.lineItems) : 0;
    return { a, has: Math.min(quantity, has), rest: quantity - Math.min(quantity, has), carry: !!plan && !!a.serviceKey && !onVisit.includes(a.serviceKey) };
  });
  const part = (list: typeof rows, n: (r: (typeof rows)[number]) => number) => list.filter((r) => n(r) > 0).map((r) => ({ ...r.a, quantity: n(r) }));
  const carried = part(rows.filter((r) => r.carry), (r) => r.rest), theirs = part(rows, (r) => r.has), left = part(rows.filter((r) => !r.carry), (r) => r.rest);
  if (carried.length) await tx.visitExtra.createMany({ skipDuplicates: true, data: carried.map((a) => ({ businessId, visitId: to!.visitId!, serviceKey: a.serviceKey!, name: a.name, quantity: a.quantity, unitPriceCents: a.unitPriceCents })) });
  const words = (list: { name: string; quantity: number }[]) => list.map((a) => (a.quantity > 1 ? `${a.name} × ${a.quantity}` : a.name)).join(", ");
  return {
    asked: words(asked),
    outcome: [
      carried.length && `Added to the plan’s visit for this storm only, at the price they booked it at: ${words(carried)}.`,
      theirs.length && `Already part of their plan: ${words(theirs)}.`,
      left.length && `Not added: ${words(left)}. Add it to the visit if they still want it.`,
    ].filter(Boolean).join(" "),
  };
}
/** The round that's on now: the last one a person added (not one a long storm added by itself). */
const onNow = (ev: SnowEvent) => Array.from({ length: ev.pushCount }, (_, i) => i + 1).findLast((n) => !ev.autoPushes.includes(n)) ?? 1;

/** Create visits for push `push` of this storm. Returns how many new visits were created. `last`: no other round follows in this change. */
async function generate(tx: Tx, ev: Storm, cm: number, push: number, day: string, actorId: string, only: (p: { id: string; oneVisitPerStorm: boolean }) => boolean = () => true, last = true) {
  // One-time shovelling bookings waiting for snow ride along.
  const ride = (which: Prisma.VisitWhereInput) => rideAlong(tx, ev, day, which, actorId);
  // First, the ones with a day of their own (or left on a storm that is over): a plan at the same address then adds no second stop.
  if (push === 1) await ride({ NOT: UNDATED });
  const hit = (await plansHit(tx, ev, cm, push)).filter(only);
  const made = await planStops(tx, ev, hit, push, day);
  if (!last) return made;
  // Then the ones for "the next snowfall". Where the address's plan has this storm's stop to do, the plan takes it (its
  // price), and the one-time shovel is closed as replaced; the rest ride.
  const plans = await tx.visit.findMany({ where: { snowEventId: ev.id, isReturn: false, isRedo: false, state: { in: OPEN_VISIT }, job: { kind: "SNOW_PLAN" } }, select: { id: true, jobId: true, propertyId: true } });
  await supersede(tx, ev.businessId, { propertyId: { in: plans.map((v) => v.propertyId) } }, (at) => { const v = plans.find((p) => p.propertyId === at); return v && { jobId: v.jobId, visitId: v.id }; });
  await ride(UNDATED);
  return made;
}

/**
 * Snow work booked while a storm is going joins it now, the way the next change of depth would have added it: a plan
 * the storm's depth triggers gets a visit in the round that's on, and a one-time shovel waiting for snow rides along.
 * Nothing when no storm is going, or it wouldn't visit this job (held, paused, a deeper trigger, already on it).
 */
export async function joinStorm(tx: Tx, businessId: string, jobId: string) {
  await stormLock(tx, businessId);
  const ev = await tx.snowEvent.findFirst({ where: { businessId, status: "ACTIVE" }, orderBy: { activatedAt: "desc" }, include: { season: true } });
  const job = ev && await tx.job.findFirst({ where: { id: jobId, businessId }, select: { kind: true, oneVisitPerStorm: true } });
  if (!ev || !job) return;
  const day = todayLocal();
  if (job.kind !== "SNOW_PLAN") return rideAlong(tx, ev, day, { jobId });
  const mine = await tx.visit.findMany({ where: { jobId, snowEventId: ev.id, isReturn: false, isRedo: false }, orderBy: { pushNumber: "desc" }, select: { ...STOP, state: true } });
  // On it already: nothing, but for its latest stop that came off because a one-time shovel's covered the address. With that
  // one gone (planTakesOver), the plan's stop goes back, where it is no second one.
  const back = mine.length ? mine[0].state === "CANCELLED" && await cameOff(tx, mine[0].id) && !(await inTheWay(tx, mine[0])) && mine[0] : null;
  if (mine.length && !back) return;
  const push = job.oneVisitPerStorm ? 1 : onNow(ev);
  const plan = (await plansHit(tx, ev, depthOf(ev), back ? back.pushNumber ?? 1 : push)).find((p) => p.id === jobId);
  if (!plan) return;
  if (!back) return void await planStops(tx, ev, [plan], push, day);
  await tx.visit.update({ where: { id: back.id }, data: { state: "SCHEDULED", scheduledDate: toDbDate(day), routeSort: null } });
  await logActivity(tx, { businessId, type: "visit.scheduled", entityType: "Visit", entityId: back.id, actorType: "SYSTEM", jobId, snowEventId: ev.id });
}

/**
 * A one-time shovel booked just now, for "as soon as possible", that the storm that's going didn't take because the
 * address's plan stop was already done this round: that done stop (a return visit is added to it), else null. It waits
 * for the next snowfall, and whoever tells the client when must say so.
 */
export async function stillCleared(businessId: string, jobId: string) {
  const ev = await db.snowEvent.findFirst({ where: { businessId, status: "ACTIVE" }, orderBy: { activatedAt: "desc" } });
  const v = ev && await db.visit.findFirst({ where: { businessId, jobId, state: "SCHEDULED", ...UNDATED, job: { kind: "ONE_OFF", title: { startsWith: "Snow" } } }, select: { propertyId: true } });
  if (!ev || !v) return null;
  return db.visit.findFirst({ where: { ...covers(ev.id, await addressRound(db, ev, v.propertyId)), state: "COMPLETED", propertyId: v.propertyId, job: { kind: "SNOW_PLAN" } }, orderBy: { completedAt: "desc" }, select: { id: true } });
}

/** What inTheWay reads of a stop. */
export const STOP = { id: true, jobId: true, propertyId: true, pushNumber: true, isReturn: true, isRedo: true, job: { select: { kind: true } }, snowEvent: { select: { id: true, activatedAt: true, pushCount: true, status: true } } } satisfies Prisma.VisitSelect;
type Stop = { id: string; jobId: string; propertyId: string; pushNumber: number | null; isReturn: boolean; isRedo: boolean; job: { kind: string }; snowEvent: { id: string; activatedAt: Date | null; pushCount: number; status: string } | null };
/** Rules 1 and 2 for a stop about to go back on the route of a storm that's going: would it be a second one (another
 *  job's covers the address for that round by now, or its own job has one to do: another round's, or on another storm)? Call stormLock first. */
export async function inTheWay(tx: Tx, v: Stop) {
  const ev = v.snowEvent;
  if (ev?.status !== "ACTIVE" || v.isReturn || v.isRedo) return false;
  const since = v.job.kind === "SNOW_PLAN" ? await roundStart(tx, ev, v.pushNumber ?? 1) : await addressRound(tx, ev, v.propertyId);
  return !!(await tx.visit.count({ where: { OR: [{ ...covers(ev.id, since), propertyId: v.propertyId, jobId: { not: v.jobId } }, { ...openStorm, jobId: v.jobId, id: { not: v.id } }] } }));
}

/**
 * Rule 1 when a stop is done, however late its Done reaches us: the address is cleared for this round. `off`: another
 * job's stops there that nobody has reached, taken off the route (a second clearing, a second charge). `charged`: another
 * job's stop there already done this round and carrying the charge, so this one is saved as done with no charge of its own
 * (the stop done first keeps the charge, whichever was tapped first).
 * Two Dones at one address at once: the second waits for the first (addressLock, taken before either visit's row) and
 * then sees it. `off` is what this Done really took off: a stop someone reached meanwhile stays.
 * ponytail: no storm lock (every Done would wait on a storm starting); a stop added there at this very moment is not seen.
 */
export async function doneCovers(tx: Tx, v: { id: string; businessId: string; jobId: string; propertyId: string; pushNumber: number | null; snowEventId: string | null; isReturn: boolean; isRedo: boolean; job: { kind: string } }) {
  if (!v.snowEventId || v.isReturn || v.isRedo) return { off: [], charged: null };
  const ev = await tx.snowEvent.findUniqueOrThrow({ where: { id: v.snowEventId }, select: { id: true, activatedAt: true, pushCount: true } });
  const since = v.job.kind === "SNOW_PLAN" ? await roundStart(tx, ev, v.pushNumber ?? 1) : await addressRound(tx, ev, v.propertyId);
  const done = await tx.visit.findMany({ where: { ...covers(ev.id, since), state: "COMPLETED", businessId: v.businessId, propertyId: v.propertyId, jobId: { not: v.jobId } }, orderBy: { completedAt: "asc" }, select: { id: true, pricedAs: true, job: { select: { kind: true, number: true } } } });
  const charged = done.find((o) => !(o.pricedAs as { coveredBy?: string } | null)?.coveredBy) ?? null; // not one that is itself saved with no charge
  const where = { businessId: v.businessId, snowEventId: v.snowEventId, propertyId: v.propertyId, jobId: { not: v.jobId }, isReturn: false, isRedo: false, state: { in: ["SCHEDULED", "EN_ROUTE"] satisfies VisitState[] } };
  const off = [];
  for (const o of await tx.visit.findMany({ where, select: { id: true, jobId: true, job: { select: { kind: true, clientId: true } } } })) {
    if ((await tx.visit.updateMany({ where: { ...where, id: o.id }, data: { state: "CANCELLED" } })).count) off.push(o);
  }
  for (const o of off) await logActivity(tx, { businessId: v.businessId, type: "visit.cancelled", entityType: "Visit", entityId: o.id, actorType: "SYSTEM", clientId: o.job.clientId, jobId: o.jobId, snowEventId: v.snowEventId, data: { coveredBy: v.id } });
  return { off, charged };
}

/**
 * Rule 1 when the stop carrying an address's charge for a round is cancelled or skipped (reopened first): the stops done
 * there that were saved with no charge because of it (doneCovers `charged`) aren't left with none. The first done of them
 * carries it now, priced as it was done; any others point at that one. A stop reopened and done again needs nothing: its
 * Done sees those as uncharged, and charges itself.
 */
export async function chargeMoves(tx: Tx, visitId: string) {
  const where = { state: "COMPLETED" as const, pricedAs: { path: ["coveredBy"], equals: visitId } };
  const ids = (await tx.visit.findMany({ where, select: { id: true } })).map((v) => v.id);
  if (!ids.length) return;
  await tx.$queryRaw`SELECT id FROM "Visit" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR NO KEY UPDATE`; // a reopen of one of them waits, or is seen
  const [to, ...rest] = await tx.visit.findMany({ where: { ...where, id: { in: ids } }, orderBy: { completedAt: "asc" }, select: { id: true, pricedAs: true } });
  if (!to) return;
  for (const v of [to, ...rest]) {
    await tx.visit.update({ where: { id: v.id }, data: { pricedAs: asJson({ ...(v.pricedAs as PricedAs), coveredBy: v === to ? undefined : to.id }) } });
  }
  await rebuildCharges(tx, to.id);
}

/**
 * Every Done takes this first, before the visit's row: see doneCovers. By address only, not storm: a stop can join a
 * storm between this read and its row lock, and must still wait for another Done there.
 */
export async function addressLock(tx: Tx, visitId: string) {
  const v = await tx.visit.findUnique({ where: { id: visitId }, select: { propertyId: true } });
  if (v) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`done:${v.propertyId}`}))`;
}

/**
 * A one-time shovel's stop of a storm was cancelled (its job closed, the stop cancelled or deleted): the every-snowfall plan
 * at that address, which had no stop because that one covered it, joins the storm. Call stormLock first.
 */
export async function planTakesOver(tx: Tx, businessId: string, propertyId: string) {
  for (const p of await tx.job.findMany({ where: { businessId, propertyId, kind: "SNOW_PLAN", closedAt: null }, select: { id: true } })) await joinStorm(tx, businessId, p.id);
}

/**
 * Of these storm stops taken off the route (their plan paused or ended), the ones to put back: not where another job's
 * stop of that storm covers the address for that round by now. The rest: `covered`.
 */
export async function putBack(tx: Tx, ids: string[]) {
  const back: string[] = [], covered: string[] = [];
  for (const v of await tx.visit.findMany({ where: { id: { in: ids } }, select: STOP })) ((await inTheWay(tx, v)) ? covered : back).push(v.id);
  return { back, covered };
}

const load = (tx: Tx, user: Actor, id: string) =>
  tx.snowEvent.findFirstOrThrow({ where: { id, businessId: user.businessId }, include: { season: true } });

type NewStorm = { forecastCm: number | null; day?: string; notes?: string };
async function create(tx: Tx, user: Actor, input: NewStorm) {
  const day = input.day || todayLocal();
  const season = await seasonFor(tx, user.businessId, day);
  const ev = await tx.snowEvent.create({
    data: {
      businessId: user.businessId, seasonId: season.id, number: await nextNumber(tx, user.businessId, "SNOW_EVENT"),
      name: `${prettyDate(day)} storm`, forecastCm: input.forecastCm, notes: input.notes || null, snowStartedAt: toDbDate(day),
    },
  });
  await logActivity(tx, { businessId: user.businessId, type: "storm.created", entityType: "SnowEvent", entityId: ev.id, actorType: "USER", actorUserId: user.id, snowEventId: ev.id });
  return ev;
}
export const createStorm = (user: Actor, input: NewStorm) => db.$transaction((tx) => create(tx, user, input));

/** `another`: they were shown the storm already going and asked for a second one all the same. */
type Start = { another?: boolean };
export async function startStorm(user: Actor, id: string, cm: number, o: Start = {}) {
  const periods = await forecast(); // network: outside the transaction
  return db.$transaction((tx) => start(tx, user, id, cm, periods, o));
}

/** "It's snowing": a storm for today, started at this depth. All or nothing: a refused start leaves no storm behind. */
export async function startNewStorm(user: Actor, input: NewStorm, cm: number, o: Start = {}) {
  const periods = await forecast();
  return db.$transaction(async (tx) => {
    const ev = await create(tx, user, input);
    return { ev, created: await start(tx, user, ev.id, cm, periods, o) };
  });
}

async function start(tx: Tx, user: Actor, id: string, cm: number, periods: Awaited<ReturnType<typeof forecast>>, o: Start) {
  await stormLock(tx, user.businessId); // two taps can't both find nothing active
  const ev = await load(tx, user, id);
  if (ev.status !== "FORECAST" && ev.status !== "ACTIVE") throw new TransitionError("This storm is already finished");
  // A second storm is rarely meant: its stops are only for plans the one going has none left to do for (rule 2), and it texts those clients again.
  const other = o.another || ev.status === "ACTIVE" ? null : await tx.snowEvent.findFirst({ where: { businessId: user.businessId, status: "ACTIVE", NOT: { id } }, orderBy: { number: "desc" } });
  if (other) throw new TransitionError(`${other.name} is still going. Open it to add a push, or tick the box to start another storm`);
  const day = todayLocal();
  await tx.snowEvent.update({ where: { id }, data: { status: "ACTIVE", measuredCm: cm, activatedAt: ev.activatedAt ?? new Date() } });
  const created = await generate(tx, ev, cm, 1, day, user.id);
  if (periods) await tx.snowEvent.update({ where: { id }, data: { snowLog: mergeLog(readLog(ev.snowLog), periods, new Date()) } });
  // Keep what the forecast said, for "you said it would snow" conversations.
  if (periods && !ev.forecastSnapshot) await tx.snowEvent.update({ where: { id }, data: { forecastSnapshot: periods.slice(0, 48) as unknown as Prisma.InputJsonValue } });
  if ((await getSettings(tx, user.businessId)).smsUpdates) {
    const plans = await tx.visit.findMany({ where: { snowEventId: id, pushNumber: 1, job: { kind: "SNOW_PLAN" } }, include: { job: { include: { client: true } } } });
    for (const v of plans) {
      await enqueueSms(tx, { businessId: user.businessId, template: "sms.storm_heads_up", client: v.job.client, props: { visitId: v.id }, dedupeKey: `storm:${id}:sms:${v.job.clientId}`, entityType: "SnowEvent", entityId: id });
    }
  }
  if ((await getSettings(tx, user.businessId)).stormHeadsUp) {
    const visits = await tx.visit.findMany({ where: { snowEventId: id, pushNumber: 1, job: { kind: "SNOW_PLAN" } }, include: { job: { include: { client: true } } } });
    for (const v of visits) {
      if (!v.job.client.email || v.job.client.emailBouncedAt || v.job.client.marketingOptOut) continue;
      await enqueue(tx, {
        businessId: user.businessId, template: "storm.heads_up", to: v.job.client.email, replyTo: env.helpEmail, priority: 7, props: { visitId: v.id },
        dedupeKey: `storm:${id}:headsup:${v.job.clientId}`, clientId: v.job.clientId, entityType: "SnowEvent", entityId: id,
      });
    }
  }
  await logActivity(tx, { businessId: user.businessId, type: "storm.started", entityType: "SnowEvent", entityId: id, actorType: "USER", actorUserId: user.id, snowEventId: id, data: { cm, created } });
  return created;
}

/** Change the depth. Deeper: plans that now qualify get visits. Shallower: visits not yet started are skipped.
 *  Clearings already done keep the depth they were done at (Visit.pricedAs); correcting one is setVisitDepth. */
export async function setStormDepth(user: Actor, id: string, cm: number) {
  return db.$transaction(async (tx) => {
    const ev = await load(tx, user, id);
    await tx.snowEvent.update({ where: { id }, data: { measuredCm: cm } });
    if (ev.status !== "ACTIVE") return;
    const day = todayLocal();
    // A round added because the storm went past a day goes by its own new snow (addStormDays), not the storm's total.
    const auto = ev.autoPushes;
    // A plan that now qualifies joins the round that's on now, not the earlier ones as well (one visit, one charge). A plan
    // that wants one visit a storm only ever has the first.
    const now = onNow(ev);
    const toDo = new Set((await tx.visit.findMany({ where: { snowEventId: id, isReturn: false, isRedo: false, state: { in: OPEN_VISIT } }, select: { jobId: true } })).map((v) => v.jobId));
    await generate(tx, ev, cm, 1, day, user.id, (p) => now === 1 || p.oneVisitPerStorm, now === 1);
    if (now > 1) await generate(tx, ev, cm, now, day, user.id, (p) => !toDo.has(p.id));
    const visits = await tx.visit.findMany({ where: { snowEventId: id, isReturn: false, isRedo: false, job: { kind: "SNOW_PLAN" } }, include: { job: true } }); // a return visit was asked for by hand: the trigger doesn't matter
    const keep = new Set(plansTriggered(visits.map((v) => v.job), cm, ev.season.defaultTriggerCm).map((j) => j.id));
    const drop = visits.filter((v) => v.state === "SCHEDULED" && !auto.includes(v.pushNumber ?? 0) && !keep.has(v.jobId)).map((v) => v.id);
    if (drop.length) await tx.visit.updateMany({ where: { id: { in: drop }, state: "SCHEDULED" }, data: { state: "SKIPPED", skippedAt: new Date(), skipReason: "BELOW_TRIGGER" } });
    // ...and a plan's latest one that a depth skipped (nobody who went there) comes back when it qualifies again, if it has none to do.
    const person = await skippedByPerson(tx, visits.map((v) => v.id));
    // ...nor where a one-time shovel booked since covers the address (in the storm's latest round: the earliest any of these can be).
    const once = new Set((await tx.visit.findMany({ where: { ...covers(id, await roundStart(tx, ev, now)), job: { kind: "ONE_OFF" } }, select: { propertyId: true } })).map((v) => v.propertyId));
    const back = visits.filter((v) => v.state === "SKIPPED" && v.skipReason === "BELOW_TRIGGER" && !auto.includes(v.pushNumber ?? 0) && keep.has(v.jobId) && !person.has(v.id) && !once.has(v.propertyId)
      && !visits.some((o) => o.jobId === v.jobId && (OPEN_VISIT.includes(o.state) || (o.pushNumber ?? 0) > (v.pushNumber ?? 0)))).map((v) => v.id);
    if (back.length) await tx.visit.updateMany({ where: { id: { in: back }, state: "SKIPPED" }, data: { state: "SCHEDULED", skippedAt: null, skipReason: null } });
    await logActivity(tx, { businessId: user.businessId, type: "storm.depth", entityType: "SnowEvent", entityId: id, actorType: "USER", actorUserId: user.id, snowEventId: id, data: { cm } });
  });
}

/** How many visits another push would add, for the confirm. */
export const pushSize = async (ev: Storm) => (await plansForPush(db, ev)).ids.size;

/** Snow kept falling: another round for every plan this depth triggers that has no visit still to do. `push` and `visits` are what they were shown and agreed to. */
export async function addPush(user: Actor, id: string, agreed: { push: number; visits: number }) {
  return db.$transaction(async (tx) => {
    const ev = await load(tx, user, id);
    if (ev.status !== "ACTIVE") throw new TransitionError("Start the storm first");
    const push = ev.pushCount + 1, { triggered, ids } = await plansForPush(tx, ev), visits = ids.size;
    const changed = () => new TransitionError("The storm changed since you looked. Check the number of visits and add the push again");
    if (agreed.push !== push || agreed.visits !== visits) throw changed();
    if (!visits) throw new TransitionError(triggered ? "Every plan this depth triggers still has a visit to do, so a push would add no visits" : "No plan's trigger is met at this depth, so a push would add no visits");
    const { count } = await tx.snowEvent.updateMany({ where: { id, status: "ACTIVE", pushCount: ev.pushCount }, data: { pushCount: push } }); // a second tap finds it already added
    if (!count) throw changed();
    const created = await generate(tx, ev, depthOf(ev), push, todayLocal(), user.id, (p) => ids.has(p.id));
    if (created !== visits) throw changed(); // a plan was paused, added or re-triggered at this very moment: undone, and asked again
    await logActivity(tx, { businessId: user.businessId, type: "storm.push", entityType: "SnowEvent", entityId: id, actorType: "USER", actorUserId: user.id, snowEventId: id, data: { push, created } });
    return created;
  });
}

export async function finishStorm(user: Actor, id: string) {
  await db.$transaction(async (tx) => {
    const ev = await load(tx, user, id);
    if (ev.status !== "ACTIVE") throw new TransitionError("Only an active storm can be finished");
    await tx.snowEvent.update({ where: { id }, data: { status: "COMPLETED", completedAt: new Date() } }); // snowEndedAt is the owner's to record (bylaw clock)
    // Plans bill once per storm: one draft invoice per client, reviewed and sent from Billing.
    const clients = await tx.visitCharge.findMany({
      where: { businessId: user.businessId, invoiceLineItemId: null, visit: { snowEventId: id, job: { kind: "SNOW_PLAN", invoiceSchedule: "PER_SNOW_EVENT" } } },
      select: { visit: { select: { job: { select: { clientId: true } } } } },
    });
    for (const clientId of new Set(clients.map((c) => c.visit.job.clientId))) await invoiceUnbilled(user, { clientId, snowEventId: id }, tx);
    await logActivity(tx, { businessId: user.businessId, type: "storm.finished", entityType: "SnowEvent", entityId: id, actorType: "USER", actorUserId: user.id, snowEventId: id });
  });
}

/**
 * Hourly: storms that go past a day. A plan cleared (or tried) 24 hours ago gets another visit today when its trigger depth of
 * new snow has fallen since (snow/days.ts). The visit carries that depth, so a deep-snow price goes by the new snow only.
 * Safe to re-run: a plan with a visit still to do is left alone.
 */
export async function addStormDays(now = new Date(), periods?: Awaited<ReturnType<typeof forecast>>, only?: string) {
  const storms = await db.snowEvent.findMany({ where: { status: "ACTIVE", activatedAt: { not: null }, ...(only ? { businessId: only } : {}) }, select: { id: true, businessId: true } }); // `only`: one business (tests sharing a database)
  if (!storms.length) return 0;
  const fresh = periods === undefined ? await forecast() : periods; // network: outside the transaction
  let added = 0;
  for (const s of storms) {
    if (!(await getSettings(db, s.businessId)).stormDays) continue;
    added += await db.$transaction((tx) => addDay(tx, s, now, fresh ?? []), { timeout: 30_000 });
  }
  if (added) kickOutbox();
  return added;
}

async function addDay(tx: Tx, s: { id: string; businessId: string }, now: Date, periods: Parameters<typeof mergeLog>[1]) {
  await stormLock(tx, s.businessId);
  // Lock the storm's row too: a push, a new depth or Finish at this very moment waits, or is seen here.
  await tx.$queryRaw`SELECT id FROM "SnowEvent" WHERE id = ${s.id} FOR UPDATE`;
  const ev = await tx.snowEvent.findUniqueOrThrow({ where: { id: s.id }, include: { season: true } });
  if (ev.status !== "ACTIVE" || !ev.activatedAt) return 0;
  const log = mergeLog(readLog(ev.snowLog), periods, now);
  const until = ev.snowEndedAt && ev.snowEndedAt < now ? ev.snowEndedAt : now;
  const onceAt = { isReturn: false, isRedo: false, state: { in: [...OPEN_VISIT, "COMPLETED" as const] }, job: { kind: "ONE_OFF" as const } };
  const plans = await tx.job.findMany({
    where: { businessId: ev.businessId, kind: "SNOW_PLAN", seasonId: ev.seasonId, closedAt: null, planPausedAt: null, sizeHoldAt: null, oneVisitPerStorm: false,
      // On this storm already; or its driveway was, as a one-time shovel that covered it: that clearing counts as the plan's.
      OR: [{ visits: { some: { snowEventId: ev.id } } }, { property: { visits: { some: { ...onceAt, snowEventId: ev.id } } } }] },
    include: { visits: { where: { snowEventId: ev.id, isReturn: false, isRedo: false } } },
  });
  const once = await tx.visit.findMany({ where: { ...onceAt, snowEventId: ev.id, propertyId: { in: plans.map((p) => p.propertyId) } }, select: { propertyId: true, state: true, completedAt: true } });
  // Two storms going at once: the 24 hours, and the new snow, run from a driveway's last clearing, whichever storm it was
  // for; and one another storm still has to do, going or over, is covered (rule 2).
  const near = await tx.visit.findMany({
    where: { jobId: { in: plans.map((p) => p.id) }, snowEventId: { not: ev.id }, isReturn: false, isRedo: false,
      OR: [{ state: { in: OPEN_VISIT }, snowEventId: { not: null } }, { state: "COMPLETED", snowEventId: { not: null }, completedAt: { gt: ev.activatedAt } }, { state: "SKIPPED", snowEventId: { not: null }, skippedAt: { gt: ev.activatedAt } }] },
    select: { id: true, jobId: true, state: true, completedAt: true, skippedAt: true, skipReason: true },
  });
  // Skipped as too shallow by a depth, nobody went; by a person (it's in the activity), they looked, and it counts.
  const shallow = near.filter((v) => v.skipReason === "BELOW_TRIGGER").map((v) => v.id);
  const looked = await skippedByPerson(tx, shallow);
  const others = near.filter((v) => v.skipReason !== "BELOW_TRIGGER" || looked.has(v.id));
  const day = todayLocal(now);
  let count = ev.pushCount;
  const auto = [...ev.autoPushes];
  const data: Prisma.VisitCreateManyInput[] = [];
  for (const p of plans) {
    const elsewhere = [...others.filter((v) => v.jobId === p.id), ...once.filter((v) => v.propertyId === p.propertyId).map((v) => ({ ...v, skippedAt: null }))].map((v) => ({ ...v, pushNumber: 0, skipReason: null }));
    const cm = dueDepth([...p.visits, ...elsewhere], log, { activatedAt: ev.activatedAt, until }, now, p.triggerCm ?? ev.season.defaultTriggerCm);
    if (cm == null) continue;
    const last = Math.max(...p.visits.map((v) => v.pushNumber ?? 0));
    if (!(auto.includes(count) && last < count)) auto.push(++count); // else it joins the round the other plans got
    data.push({
      businessId: ev.businessId, jobId: p.id, propertyId: p.propertyId, snowEventId: ev.id, pushNumber: count,
      scheduledDate: toDbDate(day), anytime: true, source: "SNOW_EVENT", iceMeltApplied: p.iceMelt || null, depthCm: cm,
    });
  }
  await tx.snowEvent.update({ where: { id: ev.id }, data: { snowLog: log, pushCount: count, autoPushes: auto } });
  if (!data.length) return 0;
  // Everything cleared so far is priced by the snow there was then: a storm total measured later has this day's in it too.
  // Not a plan billed once a storm: its one charge is for the whole storm. Nor a visit that kept its depth when it was done.
  if (depthOf(ev)) await tx.visit.updateMany({
    where: { snowEventId: ev.id, state: "COMPLETED", depthCm: null, pricedAs: { equals: Prisma.DbNull }, isReturn: false, job: { OR: [{ snowBillingMode: null }, { snowBillingMode: { not: "PER_EVENT" } }] } },
    data: { depthCm: depthOf(ev) },
  });
  const { count: created } = await tx.visit.createMany({ data, skipDuplicates: true });
  await logActivity(tx, { businessId: ev.businessId, type: "storm.push", entityType: "SnowEvent", entityId: ev.id, actorType: "SYSTEM", snowEventId: ev.id, data: { push: count, created, automatic: true } });
  for (const to of env.ownerEmails) {
    await enqueue(tx, { businessId: ev.businessId, template: "owner.notice", to, priority: 2, dedupeKey: `storm:${ev.id}:day:${day}:${to}`, props: {
      title: `${ev.name}: another day of snow`, body: "The storm has gone past 24 hours, so plans with enough new snow since they were last cleared are being added to today's route. New snow is worked out from the forecast: check it on site, and skip a stop as below its trigger if there isn't enough.", path: `/snow/${ev.id}`,
    } });
  }
  return created;
}

/** Forecast bust: cancel visits nobody has started. Done visits stay done (and billable). */
/** When the snow stopped: starts the 24-hour sidewalk clock (see snow/bylaw.ts). Null clears it. */
export async function setSnowEnded(user: Actor, id: string, at: Date | null) {
  if (at && at.getTime() > Date.now() + 5 * 60_000) throw new TransitionError("That time is in the future");
  const { count } = await db.snowEvent.updateMany({ where: { id, businessId: user.businessId }, data: { snowEndedAt: at } });
  if (!count) throw new TransitionError("Storm not found");
}

export async function cancelStorm(user: Actor, id: string) {
  await db.$transaction(async (tx) => {
    const ev = await load(tx, user, id);
    if (ev.status === "COMPLETED") throw new TransitionError("A finished storm can't be cancelled");
    await tx.snowEvent.update({ where: { id }, data: { status: "CANCELLED" } });
    await tx.visit.updateMany({ where: { snowEventId: id, state: { in: ["SCHEDULED", "EN_ROUTE"] }, OR: [{ source: "SNOW_EVENT" }, { isReturn: true }] }, data: { state: "CANCELLED" } });
    // One-time bookings that rode along go back to waiting for snow.
    await tx.visit.updateMany({ where: { snowEventId: id, state: "SCHEDULED", source: { not: "SNOW_EVENT" }, isReturn: false }, data: { snowEventId: null, scheduledDate: null } });
    await logActivity(tx, { businessId: user.businessId, type: "storm.cancelled", entityType: "SnowEvent", entityId: id, actorType: "USER", actorUserId: user.id, snowEventId: id });
  });
}
