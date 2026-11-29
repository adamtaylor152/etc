// Storm operations (Aspire-style snow events). "Start storm" creates a visit for every every-snowfall plan
// whose trigger the storm meets. Everything here is safe to re-run: visits are unique per (job, storm, push).
import { skippedByPerson } from "./visits";
import { Prisma, type SnowEvent } from "@/generated/prisma/client";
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
import { invoiceUnbilled } from "./invoices";
import { alertAssigned } from "./assign-alerts";

type Actor = { id: string; businessId: string };
type Storm = SnowEvent & { season: { defaultTriggerCm: number } };

/**
 * A stop of this storm that covers its address for a round: still to do, or done since that round began (`since`). One
 * clearing there in a round, one charge, whichever job it is on. `doneBy`: only a done stop of that kind of job counts.
 */
const covers = (snowEventId: string, since: Date, doneBy?: "SNOW_PLAN"): Prisma.VisitWhereInput => ({
  snowEventId, isReturn: false, isRedo: false,
  OR: [{ state: { in: OPEN_VISIT } }, { state: "COMPLETED", completedAt: { gte: since }, ...(doneBy ? { job: { kind: doneBy } } : {}) }],
});
/** When round `push` of a storm began: the storm's start, or when that round was added (it's in the activity). One not added yet begins now. */
async function roundStart(tx: Tx | typeof db, ev: { id: string; activatedAt: Date | null }, push: number) {
  if (push <= 1) return ev.activatedAt ?? new Date();
  const added = await tx.activityEvent.findFirst({ where: { entityType: "SnowEvent", entityId: ev.id, type: "storm.push", data: { path: ["push"], equals: push } }, orderBy: { at: "asc" }, select: { at: true } });
  return added?.at ?? new Date();
}
/** Not while a storm is starting, or another change to who it visits is being made. Take it before any row of a visit or job. */
export const stormLock = (tx: Tx, businessId: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`storm:${businessId}`}))`;

/** The plans a round at this depth goes to. Not one whose driveway a one-time shovel of this storm covers for that round. */
async function plansHit(tx: Tx | typeof db, ev: Storm, cm: number, push: number) {
  const plans = await tx.job.findMany({
    where: { businessId: ev.businessId, kind: "SNOW_PLAN", seasonId: ev.seasonId, closedAt: null, planPausedAt: null, sizeHoldAt: null, ...(push > 1 ? { oneVisitPerStorm: false } : {}), // held = waiting on a new-price OK
      NOT: { property: { visits: { some: { ...covers(ev.id, await roundStart(tx, ev, push)), job: { kind: "ONE_OFF" } } } } } },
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
/** One-time shovelling bookings waiting for snow: "as soon as possible", or dated on/before `day`. Not where this storm
 *  has a stop to do at the address, or their plan's was done in the round that's on (`since`): it waits for the next snow. */
const waitingForSnow = (businessId: string, day: string, snowEventId: string, since: Date) => ({
  businessId, snowEventId: null, state: "SCHEDULED" as const, isRedo: false, // a redo keeps the day it was booked for
  job: { kind: "ONE_OFF" as const, closedAt: null, sizeHoldAt: null, title: { startsWith: "Snow" } },
  property: { visits: { none: covers(snowEventId, since, "SNOW_PLAN") } },
  OR: [{ scheduledDate: null }, { scheduledDate: { lte: toDbDate(day) } }],
});
/** The round that's on now: the last one a person added (not one a long storm added by itself). */
const onNow = (ev: SnowEvent) => Array.from({ length: ev.pushCount }, (_, i) => i + 1).findLast((n) => !ev.autoPushes.includes(n)) ?? 1;

/** Create visits for push `push` of this storm. Returns how many new visits were created. */
async function generate(tx: Tx, ev: Storm, cm: number, push: number, day: string, actorId: string, only: (p: { id: string; oneVisitPerStorm: boolean }) => boolean = () => true) {
  if (push === 1) {
    // One-time shovelling bookings waiting for snow ride along. First: a plan at the same address then adds no second stop.
    const where = waitingForSnow(ev.businessId, day, ev.id, await roundStart(tx, ev, ev.pushCount));
    // Whoever was already on one of those bookings (on another day, or none) now has it today.
    const riders = await tx.visitAssignee.findMany({ where: { visit: { ...where, OR: [{ scheduledDate: null }, { scheduledDate: { lt: toDbDate(day) } }] } }, select: { userId: true } });
    await tx.visit.updateMany({ where, data: { snowEventId: ev.id, scheduledDate: toDbDate(day) } });
    await alertAssigned(tx, ev.businessId, actorId, riders.map((r) => r.userId), day);
  }
  const hit = (await plansHit(tx, ev, cm, push)).filter(only);
  return (await tx.visit.createMany({ skipDuplicates: true, data: hit.map((p) => stormVisit(ev, p, push, day)) })).count;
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
  if (job.kind !== "SNOW_PLAN") return void await tx.visit.updateMany({ where: { ...waitingForSnow(businessId, day, ev.id, await roundStart(tx, ev, ev.pushCount)), jobId }, data: { snowEventId: ev.id, scheduledDate: toDbDate(day) } });
  if (await tx.visit.count({ where: { jobId, snowEventId: ev.id, isReturn: false, isRedo: false } })) return;
  const push = job.oneVisitPerStorm ? 1 : onNow(ev);
  const plan = (await plansHit(tx, ev, depthOf(ev), push)).find((p) => p.id === jobId);
  if (plan) await tx.visit.create({ data: stormVisit(ev, plan, push, day) });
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
  for (const v of await tx.visit.findMany({ where: { id: { in: ids } }, select: { id: true, jobId: true, propertyId: true, pushNumber: true, isReturn: true, isRedo: true, job: { select: { kind: true } }, snowEvent: { select: { id: true, activatedAt: true, pushCount: true, status: true } } } })) {
    const ev = v.snowEvent;
    const other = ev?.status === "ACTIVE" && !v.isReturn && !v.isRedo
      && await tx.visit.count({ where: { ...covers(ev.id, await roundStart(tx, ev, v.job.kind === "SNOW_PLAN" ? v.pushNumber ?? 1 : ev.pushCount)), propertyId: v.propertyId, jobId: { not: v.jobId } } });
    (other ? covered : back).push(v.id);
  }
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
  // A second storm books the stops still to do all over again, and texts their clients again.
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
    await generate(tx, ev, cm, 1, day, user.id, (p) => now === 1 || p.oneVisitPerStorm);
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
export async function addStormDays(now = new Date(), periods?: Awaited<ReturnType<typeof forecast>>) {
  const storms = await db.snowEvent.findMany({ where: { status: "ACTIVE", activatedAt: { not: null } }, select: { id: true, businessId: true } });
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
  // for; and one the other storm still has to do is covered.
  const near = await tx.visit.findMany({
    where: { jobId: { in: plans.map((p) => p.id) }, snowEventId: { not: ev.id }, isReturn: false, isRedo: false,
      OR: [{ state: { in: OPEN_VISIT }, snowEvent: { status: "ACTIVE" } }, { state: "COMPLETED", snowEventId: { not: null }, completedAt: { gt: ev.activatedAt } }, { state: "SKIPPED", snowEventId: { not: null }, skippedAt: { gt: ev.activatedAt } }] },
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
