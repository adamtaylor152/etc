// Job operations from the back office: new one-off jobs, every-snowfall plans, pause/close.
import type { VisitState } from "@/generated/prisma/client";
import { autoInsert } from "./auto-insert";
import { alertAssigned } from "./assign-alerts";
import { CARS_NAME, carsOn, isCars, MAX_CARS, WALK_PREFIX } from "../billing/charges";
import { defaultChecklistFor } from "./checklists";
import { Prisma, type SnowBillingMode } from "@/generated/prisma/client";
import { maxInstalments, planBillingLocked, seasonalTermsError } from "../billing/instalments";
import { recurringBillingError, type RecurringBilling } from "../billing/periods";
import { change, lineChanges, type Change } from "../changes";
import { addDays, dateOnly, fromLocalInput, todayLocal, toDbDate } from "../dates";
import { lastRecurrenceDate, outsidePause, recurrenceDates, toRRule, type Repeat } from "../recurrence";
import { db, type Tx } from "../db";
import { logActivity, nextNumber } from "../records";
import { seasonFor } from "../booking/create";
import { carsPrice, currentCharge, setWalkLine, snowPrices, setCarsLine } from "./drive-size";
import { pricedNow } from "./visit-charges";
import { planTakesOver, putBack, stormLock } from "./storms";
import { jobEditLocks } from "../status/job";
import { OPEN_VISIT, TransitionError } from "../status/visit";
import { draftMissedInstalments } from "./invoices";
import { checkTimes } from "../refused";
import { getSettings } from "../settings";
import { cad, lineTotal } from "../money";
import { parseTiers, type DepthTier } from "../snow/tiers";

type Actor = { id: string; businessId: string };
export type LineInput = { name: string; description?: string; unitPriceCents: number; quantity: number };

/** How a snow plan is billed. The seasonal fields only matter for SEASONAL. */
export type PlanBilling = { mode: SnowBillingMode; seasonalPriceCents?: number | null; instalments?: number | null; firstDueOn?: string | null; addonsIncluded?: boolean };

/** Job columns for a billing mode. Seasonal terms must fit the season; the first payment defaults to today (or the season's first day). */
function billingColumns(b: PlanBilling, season: { startsOn: Date; endsOn: Date }) {
  if (b.mode !== "SEASONAL") return { snowBillingMode: b.mode, seasonalPriceCents: null, seasonalInstalments: null, seasonalFirstDueOn: null, addonsIncluded: false };
  const today = todayLocal(), starts = dateOnly(season.startsOn)!;
  const firstDueOn = b.firstDueOn || (starts > today ? starts : today);
  const count = b.instalments ?? 1;
  const err = seasonalTermsError({ priceCents: b.seasonalPriceCents ?? null, count, firstDueOn, seasonEndsOn: dateOnly(season.endsOn)! });
  if (err) throw new TransitionError(err, /price/.test(err) ? "seasonPrice" : /instalment/.test(err) ? "instalments" : "firstDueOn");
  return { snowBillingMode: b.mode, seasonalPriceCents: b.seasonalPriceCents!, seasonalInstalments: count, seasonalFirstDueOn: toDbDate(firstDueOn), addonsIncluded: !!b.addonsIncluded };
}

/** What has already been billed under a plan's current terms (see planBillingLocked). */
export const planBillingUse = async (jobId: string) => ({
  visitCharges: await db.visitCharge.count({ where: { visit: { jobId } } }),
  instalmentInvoices: await db.invoice.count({ where: { instalmentKey: { startsWith: `${jobId}:` } } }),
});

export async function createOneOffJob(user: Actor, input: {
  clientId: string; propertyId: string; title: string; instructions?: string; lines: LineInput[]; date: string | null;
  billingType: "PER_VISIT" | "FIXED_PRICE";
  /** Jobber-style extras: a time on the first visit, more visit dates, who's going, and the request it came from. */
  startAt?: Date | null; endAt?: Date | null; moreDates?: string[]; assigneeIds?: string[]; requestId?: string | null;
  checklistTemplateId?: string | null;
}) {
  checkTimes(input.startAt, input.endAt);
  const checklistTemplateId = input.checklistTemplateId === undefined ? await defaultChecklistFor(user.businessId, input.lines.map((l) => l.name)) : input.checklistTemplateId;
  const prop = await db.property.findFirstOrThrow({ where: { id: input.propertyId, clientId: input.clientId, businessId: user.businessId } });
  const made = await db.$transaction(async (tx) => {
    const lines = input.lines.map((l, i) => ({ ...l, totalCents: lineTotal(l.quantity, l.unitPriceCents), sortOrder: i, perVisit: input.billingType === "PER_VISIT" }));
    const job = await tx.job.create({
      data: {
        businessId: user.businessId, number: await nextNumber(tx, user.businessId, "JOB"), clientId: input.clientId, propertyId: prop.id,
        kind: "ONE_OFF", title: input.title, instructions: input.instructions || null, billingType: input.billingType,
        invoiceSchedule: input.billingType === "PER_VISIT" ? "AFTER_EACH_VISIT" : "ON_COMPLETION",
        totalCents: input.billingType === "FIXED_PRICE" ? lines.reduce((a, l) => a + l.totalCents, 0) : null,
        lineItems: { create: lines }, requestId: input.requestId || null, checklistTemplateId,
      },
    });
    const assignees = { create: (input.assigneeIds ?? []).map((userId) => ({ userId })) };
    const dates = [input.date, ...(input.moreDates ?? []).filter((d) => d && d !== input.date)].slice(0, 20);
    for (const [i, d] of dates.entries()) {
      await tx.visit.create({
        data: {
          businessId: user.businessId, jobId: job.id, propertyId: prop.id, scheduledDate: d ? toDbDate(d) : null,
          ...(i === 0 && input.startAt ? { startAt: input.startAt, endAt: input.endAt ?? null, anytime: false } : {}), assignees,
        },
      });
    }
    await alertAssigned(tx, user.businessId, user.id, input.assigneeIds ?? [], dates.find((d) => d)); // first visit day only
    if (input.requestId) await tx.request.updateMany({ where: { id: input.requestId, businessId: user.businessId }, data: { status: "CONVERTED", convertedAt: new Date() } });
    await logActivity(tx, { businessId: user.businessId, type: "job.created", entityType: "Job", entityId: job.id, actorType: "USER", actorUserId: user.id, clientId: input.clientId, jobId: job.id });
    return job;
  });
  if (!input.assigneeIds?.length) await autoInsert(user.businessId, made.id); // people picked by hand stay as picked
  return made;
}

export async function createSnowPlan(user: Actor, input: { clientId: string; propertyId: string; triggerCm: number | null; pricePerPushCents: number; iceMelt: boolean; clearCars?: number; billing?: PlanBilling; depthTiers?: DepthTier[] }) {
  const prop = await db.property.findFirstOrThrow({ where: { id: input.propertyId, clientId: input.clientId, businessId: user.businessId } });
  let isNew = false;
  const plan = await db.$transaction(async (tx) => {
    const season = await seasonFor(tx, user.businessId, todayLocal());
    const existing = await tx.job.findFirst({ where: { propertyId: prop.id, seasonId: season.id, kind: "SNOW_PLAN", closedAt: null } });
    if (existing) return existing;
    isNew = true;
    const tiers = input.depthTiers ?? (await getSettings(tx, user.businessId)).depthTiers; // not given = the business's usual tiers
    const job = await tx.job.create({
      data: {
        businessId: user.businessId, number: await nextNumber(tx, user.businessId, "JOB"), clientId: input.clientId, propertyId: prop.id,
        seasonId: season.id, kind: "SNOW_PLAN", title: "Every snowfall", billingType: "PER_VISIT", invoiceSchedule: "PER_SNOW_EVENT",
        ...(tiers.length ? { depthTiers: tiers } : {}),
        ...billingColumns(input.billing ?? { mode: "PER_PUSH" }, season), triggerCm: input.triggerCm, pricePerPushCents: input.pricePerPushCents, iceMelt: input.iceMelt,
        lineItems: { create: [{ name: "Snow shovelling, every snowfall (per push)", unitPriceCents: input.pricePerPushCents, totalCents: input.pricePerPushCents }] },
      },
    });
    if (input.clearCars) await setCarsLine(tx, job.id, carsAllowed(input.clearCars), await carsOffered(tx, user.businessId));
    await logActivity(tx, { businessId: user.businessId, type: "plan.created", entityType: "Job", entityId: job.id, actorType: "USER", actorUserId: user.id, clientId: input.clientId, jobId: job.id });
    return job;
  });
  if (isNew) await autoInsert(user.businessId, plan.id); // a storm that's going covers it from now
  return plan;
}

/** A number of cars to clean off that makes sense. */
function carsAllowed(n: number) {
  if (!Number.isInteger(n) || n < 0 || n > MAX_CARS) throw new TransitionError(`Cars to clean off must be 0 to ${MAX_CARS}`, "clearCars");
  return n;
}
async function carsOffered(tx: Tx, businessId: string) {
  const cents = await carsPrice(tx, businessId);
  if (cents == null) throw new TransitionError("Cleaning off cars isn't in the price book right now");
  return cents;
}

const PLAN_BILLING: Record<SnowBillingMode, string> = { PER_PUSH: "per push", PER_EVENT: "per storm", SEASONAL: "season price" };

/** Change a plan. The owner (a user) may change anything; a client (from their hub) only the add-ons of their own open plan
 *  that isn't waiting on a price OK. Nothing already charged moves: ice melt and extra sidewalk are read when a visit is completed.
 *  billing omitted = leave the billing mode alone. Changing mode, season price or instalment plan is refused once the plan is locked. */
export async function updatePlan(by: Actor | { businessId: string; clientId: string }, jobId: string,
                                 input: { triggerCm?: number | null; pricePerPushCents?: number; iceMelt?: boolean; extraWalk?: boolean; oneVisitPerStorm?: boolean; clearCars?: number; billing?: PlanBilling; depthTiers?: DepthTier[] }) {
  const client = "clientId" in by ? by.clientId : null;
  const job = await db.job.findFirstOrThrow({
    where: { id: jobId, businessId: by.businessId, kind: "SNOW_PLAN", ...(client ? { clientId: client, closedAt: null, sizeHoldAt: null } : {}) },
    include: { lineItems: true, season: true },
  });
  if (client && job.snowBillingMode === "SEASONAL") throw new TransitionError("Add-ons on a season-price plan are set by the office"); // nothing is charged per visit
  const { billing, extraWalk, clearCars, depthTiers, ...rest } = input;
  const carsNow = carsOn(job.lineItems), carsChanged = clearCars != null && carsAllowed(clearCars) !== carsNow;
  // Tiers are the office's to set; like the price, a change applies to visits completed from now on.
  let cols: Prisma.JobUncheckedUpdateInput = depthTiers && !client ? { depthTiers: depthTiers.length ? depthTiers : Prisma.DbNull } : {};
  if (billing && !client) {
    if (!job.season) throw new TransitionError("This plan has no season");
    const next = billingColumns({ ...billing, firstDueOn: billing.firstDueOn || dateOnly(job.seasonalFirstDueOn) }, job.season);
    const changed = next.snowBillingMode !== (job.snowBillingMode ?? "PER_PUSH") || next.seasonalPriceCents !== job.seasonalPriceCents
      || next.seasonalInstalments !== job.seasonalInstalments || dateOnly(next.seasonalFirstDueOn) !== dateOnly(job.seasonalFirstDueOn);
    if (changed && planBillingLocked(await planBillingUse(job.id))) throw new TransitionError("This plan already has charges or instalment invoices, so its billing can't change. End it and start a new plan instead.");
    // A flat season price replaces any per-push price the client was still being asked to OK.
    cols = { ...cols, ...(!changed ? { addonsIncluded: next.addonsIncluded } : next.snowBillingMode === "SEASONAL" ? { ...next, sizeHoldAt: null, pendingPrice: Prisma.DbNull } : next) };
  }
  const price = (c: number | null | undefined) => (c == null ? c : cad(c));
  const changes = [
    ...change("Trigger (cm)", job.triggerCm, rest.triggerCm), ...change("Per push", price(job.pricePerPushCents), price(rest.pricePerPushCents)), ...change("Ice melt", job.iceMelt, rest.iceMelt),
    ...change("One visit per storm", job.oneVisitPerStorm, rest.oneVisitPerStorm),
    ...change("Extra sidewalk", currentCharge(job.lineItems).walk > 0, extraWalk),
    ...change("Cars to clean off", carsNow, clearCars),
    ...change("Billing", PLAN_BILLING[job.snowBillingMode ?? "PER_PUSH"], cols.snowBillingMode && PLAN_BILLING[cols.snowBillingMode as SnowBillingMode]),
    ...change("Season price", price(job.seasonalPriceCents), price(cols.seasonalPriceCents as number | null | undefined)),
    ...(cols.depthTiers !== undefined && JSON.stringify(job.depthTiers ?? []) !== JSON.stringify(depthTiers ?? []) ? [{ field: "Deep-snow prices", from: "", to: "changed" }] : []),
  ];
  const walkChanged = extraWalk != null && extraWalk !== currentCharge(job.lineItems).walk > 0;
  const priceChanged = (rest.pricePerPushCents != null && rest.pricePerPushCents !== job.pricePerPushCents) || walkChanged;
  await db.$transaction(async (tx) => {
    // What it charged until now, kept as a client's yes to a new price keeps it: a Done tapped before this and sent after
    // (a phone with no signal) is priced as it was when tapped, add-ons and deep-snow prices too (terms 3.6; priceForDone reads it).
    const priced = priceChanged || carsChanged || (rest.iceMelt != null && rest.iceMelt !== job.iceMelt) || changes.some((c) => c.field === "Deep-snow prices");
    const was = priced ? await pricedNow(tx, job) : undefined;
    await tx.job.update({ where: { id: job.id }, data: { ...rest, ...cols } });
    // Visits already on a storm's route carry the plan's answer: the ones still to do follow the change.
    if (rest.iceMelt != null && rest.iceMelt !== job.iceMelt) await tx.visit.updateMany({ where: { jobId: job.id, state: { in: OPEN_VISIT }, isReturn: false, isRedo: false }, data: { iceMeltApplied: rest.iceMelt || null } });
    // The plan's "per push" line is what the job page, the hub and the agreement show: it follows the new price.
    if (rest.pricePerPushCents != null && rest.pricePerPushCents !== job.pricePerPushCents) {
      await tx.jobLineItem.updateMany({ where: { jobId: job.id, name: { startsWith: "Snow shovelling" } }, data: { quantity: 1, unitPriceCents: rest.pricePerPushCents, totalCents: rest.pricePerPushCents } });
    }
    if (walkChanged) {
      await setWalkLine(tx, job.id, extraWalk ? (await snowPrices(tx, by.businessId)).walk : 0);
      await tx.property.update({ where: { id: job.propertyId }, data: { extraWalk } }); // what the size check and the next booking start from
    }
    // A plan that has cars keeps the price they were booked at, more of them or fewer. Fewer, or none, works after it leaves the price book too.
    if (carsChanged) {
      const now = clearCars > carsNow ? await carsOffered(tx, by.businessId) : 0;
      await setCarsLine(tx, job.id, clearCars, carsNow > 0 ? job.lineItems.find((l) => isCars(l.name))!.unitPriceCents : now);
    }
    await logActivity(tx, {
      businessId: by.businessId, type: "plan.updated", entityType: "Job", entityId: job.id, clientId: job.clientId, jobId: job.id, data: { ...rest, ...(extraWalk != null ? { extraWalk } : {}), ...(clearCars != null ? { clearCars } : {}), ...(billing ?? {}), ...(depthTiers && !client ? { depthTiers } : {}), changes, ...(was ? { was } : {}) } as unknown as Prisma.InputJsonValue,
      ...(client ? { actorType: "CLIENT" as const, actorClientId: client } : { actorType: "USER" as const, actorUserId: (by as Actor).id }),
    });
  });
  return job;
}

export async function setPlanPaused(user: Actor, jobId: string, paused: boolean) {
  const job = await db.job.findFirstOrThrow({ where: { id: jobId, businessId: user.businessId, kind: "SNOW_PLAN" } });
  await db.$transaction((tx) => pausePlan(tx, job, paused, { userId: user.id }));
  if (!paused) await autoInsert(user.businessId, jobId, null); // its storm stop put back: onto a route that's out
}

/**
 * Pause or resume a plan, whoever asks (the owner, the client on their page or on the phone). Pausing takes its storm
 * stops nobody has reached off the route, as ending it does (one being cleared stays: someone is there); which ones is
 * kept, so resuming while that storm is still on puts them back. Once: a second pause changes nothing.
 */
export async function pausePlan(tx: Tx, job: { id: string; businessId: string; clientId: string }, paused: boolean, by: { userId?: string; clientId?: string }, data: object = {}) {
  if (!(await tx.job.updateMany({ where: { id: job.id, planPausedAt: paused ? null : { not: null } }, data: { planPausedAt: paused ? new Date() : null } })).count) return;
  let cancelled: string[] = [];
  if (paused) {
    const planned = { jobId: job.id, snowEventId: { not: null }, isRedo: false, state: { in: ["SCHEDULED", "EN_ROUTE"] satisfies VisitState[] } }; // a free redo is still owed
    cancelled = (await tx.visit.findMany({ where: planned, select: { id: true } })).map((v) => v.id);
    await tx.visit.updateMany({ where: { id: { in: cancelled }, ...planned }, data: { state: "CANCELLED" } });
  } else {
    const last = await tx.activityEvent.findFirst({ where: { entityType: "Job", entityId: job.id, type: "plan.paused" }, orderBy: { at: "desc" } });
    // Not where a one-time shovel booked while it was paused covers the driveway now: one stop there, one charge.
    const kept = (await putBack(tx, (last?.data as { cancelled?: string[] } | null)?.cancelled ?? [])).back;
    await tx.visit.updateMany({ where: { id: { in: kept }, jobId: job.id, state: "CANCELLED", snowEvent: { status: "ACTIVE" }, job: { closedAt: null } }, data: { state: "SCHEDULED", enRouteAt: null } });
  }
  await logActivity(tx, {
    businessId: job.businessId, type: paused ? "plan.paused" : "plan.resumed", entityType: "Job", entityId: job.id, clientId: job.clientId, jobId: job.id, data: { ...data, ...(paused ? { cancelled } : {}) },
    ...(by.clientId ? { actorType: "CLIENT" as const, actorClientId: by.clientId } : { actorType: "USER" as const, actorUserId: by.userId }),
  });
}

/** Close or reopen a job. `drafts`: instalment invoices a reopened season plan made as drafts (nothing sends them by itself). */
export async function setJobClosed(user: Actor, jobId: string, closed: boolean, reason?: string) {
  const job = await db.job.findFirstOrThrow({ where: { id: jobId, businessId: user.businessId } });
  let drafts = 0;
  await db.$transaction(async (tx) => {
    let data: { cancelled?: string[] } = {};
    await stormLock(tx, user.businessId); // before the job's row: a storm starting now waits, or is seen
    // Once: two tabs closing it must not leave a second "closed" that cancelled nothing.
    const { count } = await tx.job.updateMany({ where: { id: jobId, closedAt: closed ? null : { not: null } }, data: closed ? { closedAt: new Date(), closeReason: reason || null } : { closedAt: null, closeReason: null } });
    if (!count) return;
    if (closed) {
      // Closing a job cancels whatever was still planned; which ones is kept, so reopening brings those back.
      const planned = { jobId, state: { in: ["SCHEDULED", "EN_ROUTE"] satisfies VisitState[] } };
      data = { cancelled: (await tx.visit.findMany({ where: planned, select: { id: true } })).map((v) => v.id) };
      await tx.visit.updateMany({ where: { id: { in: data.cancelled }, ...planned }, data: { state: "CANCELLED" } });
      // A one-time shovel that was covering the driveway in a storm: their every-snowfall plan takes the stop.
      if (job.kind !== "SNOW_PLAN" && data.cancelled?.length) await planTakesOver(tx, user.businessId, job.propertyId);
    } else {
      const last = await tx.activityEvent.findFirst({ where: { entityType: "Job", entityId: jobId, type: "job.closed" }, orderBy: { at: "desc" } });
      const kept = (last?.data as { cancelled?: string[] } | null)?.cancelled;
      // Closed before that was kept: a repeating job's coming visits, except ones somebody cancelled themselves.
      const byHand = kept ? [] : (await tx.activityEvent.findMany({ where: { jobId, type: "visit.cancelled" }, select: { entityId: true } })).map((e) => e.entityId);
      const from = toDbDate(todayLocal());
      const back = await tx.visit.findMany({
        where: {
          jobId, state: "CANCELLED", ...(kept ? { id: { in: kept } } : { recurrenceDate: { not: null }, id: { notIn: byHand } }),
          // Not a day gone by (a one-off keeps its day: it's late, not over), nor a round of a storm that has finished since.
          AND: [{ OR: [{ recurrenceDate: null }, { scheduledDate: null }, { scheduledDate: { gte: from } }] }, { OR: [{ source: { not: "SNOW_EVENT" }, isReturn: false }, { snowEventId: null }, { snowEvent: { status: "ACTIVE" } }] }],
        },
        select: { id: true },
      });
      // Another job's stop covers the driveway in that storm by now: a plan's stop stays off, a one-time shovel waits for the next snow.
      const put = await putBack(tx, back.map((v) => v.id));
      await tx.visit.updateMany({ where: { id: { in: job.kind === "SNOW_PLAN" ? put.back : [...put.back, ...put.covered] }, state: "CANCELLED" }, data: { state: "SCHEDULED", enRouteAt: null } });
      if (job.kind !== "SNOW_PLAN") await tx.visit.updateMany({ where: { id: { in: put.covered }, state: "SCHEDULED", source: { not: "SNOW_EVENT" } }, data: { snowEventId: null } });
      // A one-time shovel that was with a storm now over waits for the next one.
      await tx.visit.updateMany({ where: { jobId, state: "SCHEDULED", source: { not: "SNOW_EVENT" }, isReturn: false, snowEvent: { status: { not: "ACTIVE" } } }, data: { snowEventId: null } });
      drafts = await draftMissedInstalments(tx, jobId); // a season plan: what came due while it was ended is the owner's to send
    }
    await logActivity(tx, { businessId: user.businessId, type: closed ? "job.closed" : "job.reopened", entityType: "Job", entityId: jobId, actorType: "USER", actorUserId: user.id, clientId: job.clientId, jobId, data });
  });
  if (!closed && job.kind === "RECURRING") await generateRecurringVisits(user.businessId, jobId); // days that came into view while it was closed
  if (!closed) await autoInsert(user.businessId, jobId, null); // what came back for today: onto a route that's out
  return { drafts };
}

/** Facts for `jobEditLocks`. Voiding an invoice unlinks its charges, so only live invoices count. */
export async function jobEditFacts(tx: Tx | typeof db, job: { id: string; businessId: string }) {
  const [invoices, charges] = await Promise.all([
    tx.invoice.count({ where: { businessId: job.businessId, status: { not: "VOID" }, OR: [{ jobId: job.id }, { lineItems: { some: { OR: [{ jobId: job.id }, { visit: { jobId: job.id } }] } } }] } }),
    tx.visitCharge.count({ where: { visit: { jobId: job.id } } }),
  ]);
  return { invoiced: invoices > 0, hasCharges: charges > 0 };
}

const BILLING = { PER_VISIT: "per visit", FIXED_PRICE: "fixed price" } as const;

/** Edit a job after creation. Title and instructions always; property, line items and billing type only where
 *  `jobEditLocks` allows. Existing charges and invoices are never touched: new prices apply to visits done from now on. */
export async function updateJob(user: Actor, jobId: string, input: {
  title: string; instructions?: string; propertyId?: string; lines?: LineInput[]; billingType?: "PER_VISIT" | "FIXED_PRICE";
}) {
  await db.$transaction(async (tx) => {
    const job = await tx.job.findFirstOrThrow({ where: { id: jobId, businessId: user.businessId }, include: { property: true, lineItems: { orderBy: { sortOrder: "asc" } } } });
    const locks = jobEditLocks({ ...job, ...(await jobEditFacts(tx, job)) });
    const changes: Change[] = [];
    const data: Parameters<typeof tx.job.update>[0]["data"] = {};
    if (input.title !== job.title) { data.title = input.title; changes.push(...change("Title", job.title, input.title)); }
    if ((input.instructions || null) !== job.instructions) { data.instructions = input.instructions || null; changes.push(...change("Instructions", job.instructions, input.instructions || null)); }

    if (input.propertyId && input.propertyId !== job.propertyId) {
      if (locks.property) throw new TransitionError(locks.property);
      const prop = await tx.property.findFirst({ where: { id: input.propertyId, clientId: job.clientId, businessId: user.businessId } });
      if (!prop) throw new TransitionError("Pick one of this client's properties");
      data.property = { connect: { id: prop.id } };
      // Visits still to do follow the job; done, skipped, cancelled or already-arrived ones stay where they happened.
      await tx.visit.updateMany({ where: { jobId, state: { in: ["SCHEDULED", "EN_ROUTE"] } }, data: { propertyId: prop.id, routeSort: null } }); // a today-only order belonged to the old address
      changes.push(...change("Property", job.property.formatted, prop.formatted));
    }

    const billingType = input.billingType ?? job.billingType;
    if (billingType !== job.billingType) {
      if (locks.billing) throw new TransitionError(locks.billing);
      Object.assign(data, { billingType, invoiceSchedule: billingType === "PER_VISIT" ? "AFTER_EACH_VISIT" : "ON_COMPLETION" });
      changes.push(...change("Billing", BILLING[job.billingType], BILLING[billingType]));
    }
    const current: LineInput[] = job.lineItems.map((l) => ({ name: l.name, description: l.description ?? undefined, quantity: Number(l.quantity), unitPriceCents: l.unitPriceCents }));
    const key = (ls: LineInput[]) => JSON.stringify(ls.map((l) => [l.name, l.description || "", l.quantity, l.unitPriceCents]));
    const linesChanged = !!input.lines && key(input.lines) !== key(current);
    if (linesChanged) {
      if (locks.lines) throw new TransitionError(locks.lines);
      if (!input.lines!.length) throw new TransitionError("Add at least one line item", "lineName:0");
      changes.push(...lineChanges(current, input.lines!));
    }
    if (linesChanged || billingType !== job.billingType) {
      // Same shape as createOneOffJob: every line follows the billing type, and a fixed price is the sum of its lines.
      const rows = (linesChanged ? input.lines! : current).map((l, i) => ({
        jobId, name: l.name, description: l.description || null, quantity: l.quantity, unitPriceCents: l.unitPriceCents,
        totalCents: lineTotal(l.quantity, l.unitPriceCents), sortOrder: i, perVisit: billingType === "PER_VISIT",
      }));
      await tx.jobLineItem.deleteMany({ where: { jobId } });
      await tx.jobLineItem.createMany({ data: rows });
      data.totalCents = billingType === "FIXED_PRICE" ? Math.max(0, rows.reduce((a, l) => a + l.totalCents, 0) - job.discountCents) : null; // a quote's discount stays on it
    }
    if (!changes.length) return;
    await tx.job.update({ where: { id: jobId }, data });
    await logActivity(tx, { businessId: user.businessId, type: "job.updated", entityType: "Job", entityId: jobId, actorType: "USER", actorUserId: user.id, clientId: job.clientId, jobId, data: { changes } });
  });
}

// ---------- recurring jobs ----------
const HORIZON_DAYS = 90;
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const minuteOf = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3));
const clock = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

/** When and who for every generated visit ("HH:MM", Calgary time). No start time = any time that day. */
export type VisitDefaults = { startTime?: string | null; endTime?: string | null; assigneeIds?: string[] };

async function defaultColumns(user: Actor, d: VisitDefaults) {
  const start = d.startTime && HM.test(d.startTime) ? minuteOf(d.startTime) : null;
  if (start != null) checkTimes(d.startTime, d.endTime);
  const end = start != null && d.endTime && HM.test(d.endTime) ? minuteOf(d.endTime) : null;
  const people = d.assigneeIds?.length ? await db.user.findMany({ where: { id: { in: d.assigneeIds }, businessId: user.businessId }, select: { id: true } }) : [];
  return { anytime: start == null, defaultStartMinute: start, defaultDurationMin: start != null && end != null && end > start ? end - start : null, defaultAssigneeIds: people.map((p) => p.id) };
}

const scheduleColumns = (repeat: Repeat | null) => {
  const rrule = repeat ? toRRule(repeat) : null, last = rrule ? lastRecurrenceDate(rrule) : null;
  // recurrenceEndsOn = the last visit day of a rule that ends (on a date or after N visits): fixed-price billing stops with it.
  return { rrule, asNeeded: !repeat, recurrenceStartsOn: repeat ? toDbDate(repeat.startsOn) : null, recurrenceEndsOn: last ? toDbDate(last) : null };
};

/** Future visits of the series nobody has touched: safe to drop and rebuild. */
const untouched = (jobId: string) => ({
  jobId, source: "RECURRENCE" as const, state: "SCHEDULED" as const, detachedFromRecurrence: false, lineOverrides: { equals: Prisma.DbNull },
  scheduledDate: { gte: toDbDate(todayLocal()) }, charges: { none: {} }, attachments: { none: {} }, extras: { none: {} }, confirmedAt: null, // the client ordered something for it, or confirmed it
});

/** Create concrete visits for the next 90 days, with the job's time and people. Safe to re-run (unique on job + recurrenceDate). */
export async function generateRecurringVisits(businessId: string, jobId?: string) {
  const today = todayLocal();
  const jobs = await db.job.findMany({
    where: { businessId, kind: "RECURRING", closedAt: null, asNeeded: false, rrule: { not: null }, ...(jobId ? { id: jobId } : {}) },
  });
  let created = 0;
  for (const j of jobs) {
    const dates = outsidePause(recurrenceDates(j.rrule!, today, addDays(today, HORIZON_DAYS)), dateOnly(j.pausedFrom), dateOnly(j.pausedUntil));
    if (!dates.length) continue;
    const start = j.anytime ? null : j.defaultStartMinute;
    const made = await db.visit.createManyAndReturn({
      skipDuplicates: true, select: { id: true },
      data: dates.map((d) => ({
        businessId, jobId: j.id, propertyId: j.propertyId, scheduledDate: toDbDate(d), recurrenceDate: toDbDate(d), source: "RECURRENCE" as const,
        ...(start == null ? { anytime: true } : { anytime: false, startAt: fromLocalInput(`${d}T${clock(start)}`), endAt: j.defaultDurationMin ? fromLocalInput(`${d}T${clock(start + j.defaultDurationMin)}`) : null }),
      })),
    });
    if (made.length && j.defaultAssigneeIds.length) {
      // Someone taken off the team since simply isn't on the new visits.
      const people = await db.user.findMany({ where: { id: { in: j.defaultAssigneeIds }, businessId, active: true }, select: { id: true } });
      await db.visitAssignee.createMany({ skipDuplicates: true, data: made.flatMap((v) => people.map((p) => ({ visitId: v.id, userId: p.id }))) });
    }
    created += made.length;
  }
  return created;
}

export async function createRecurringJob(user: Actor, input: {
  clientId: string; propertyId: string; title: string; instructions?: string; lines: LineInput[]; repeat: Repeat | null;
  /** Parity with one-off jobs: time and people for each visit, the checklist (undefined = automatic), and how it's billed. */
  defaults?: VisitDefaults; checklistTemplateId?: string | null; billing?: RecurringBilling;
}) {
  const billing = input.billing ?? { method: "PER_VISIT", when: "MONTHLY" };
  const err = recurringBillingError(billing);
  if (err) throw new TransitionError(err, /from 1 to 28/.test(err) ? "invoiceDay" : "invoiceWhen");
  if (!input.lines.length) throw new TransitionError("Add at least one line item", "lineName:0");
  const checklistTemplateId = input.checklistTemplateId === undefined ? await defaultChecklistFor(user.businessId, input.lines.map((l) => l.name)) : input.checklistTemplateId;
  const prop = await db.property.findFirstOrThrow({ where: { id: input.propertyId, clientId: input.clientId, businessId: user.businessId } });
  const defaults = await defaultColumns(user, input.defaults ?? {});
  const job = await db.$transaction(async (tx) => {
    const fixed = billing.method === "FIXED_PRICE";
    const lines = input.lines.map((l, i) => ({ ...l, totalCents: lineTotal(l.quantity, l.unitPriceCents), sortOrder: i, perVisit: !fixed }));
    const j = await tx.job.create({
      data: {
        businessId: user.businessId, number: await nextNumber(tx, user.businessId, "JOB"), clientId: input.clientId, propertyId: prop.id,
        kind: "RECURRING", title: input.title, instructions: input.instructions || null, checklistTemplateId,
        // Fixed price = the lines' total, billed once a month whatever the visit count (invoiceRecurringPeriods).
        billingType: billing.method, invoiceSchedule: billing.when, invoiceDay: billing.when === "MONTHLY" ? billing.invoiceDay ?? null : null,
        totalCents: fixed ? lines.reduce((a, l) => a + l.totalCents, 0) : null,
        ...scheduleColumns(input.repeat), ...defaults, lineItems: { create: lines },
      },
    });
    await logActivity(tx, { businessId: user.businessId, type: "job.created", entityType: "Job", entityId: j.id, actorType: "USER", actorUserId: user.id, clientId: input.clientId, jobId: j.id });
    return j;
  });
  await generateRecurringVisits(user.businessId, job.id);
  const first = await db.visit.findFirst({ where: { jobId: job.id, scheduledDate: { not: null } }, orderBy: { scheduledDate: "asc" } });
  await alertAssigned(db, user.businessId, user.id, defaults.defaultAssigneeIds, dateOnly(first?.scheduledDate)); // first visit day only
  return job;
}

/** Change the schedule: future visits nobody touched are replaced; done, moved, re-priced or detached visits stay.
 *  defaults omitted = the job keeps its time and people (the rebuilt visits get them again). */
export async function updateRecurrence(user: Actor, jobId: string, repeat: Repeat | null, defaults?: VisitDefaults) {
  const job = await db.job.findFirstOrThrow({ where: { id: jobId, businessId: user.businessId, kind: "RECURRING" } });
  if (job.closedAt) throw new TransitionError("This job is closed: reopen it first");
  const cols = defaults ? await defaultColumns(user, defaults) : {};
  await db.$transaction(async (tx) => {
    await tx.visit.deleteMany({ where: untouched(jobId) });
    await tx.job.update({ where: { id: jobId }, data: { ...scheduleColumns(repeat), ...cols } });
    await logActivity(tx, { businessId: user.businessId, type: "job.schedule_changed", entityType: "Job", entityId: jobId, actorType: "USER", actorUserId: user.id, clientId: job.clientId, jobId });
  });
  await generateRecurringVisits(user.businessId, jobId);
  // A new rule with nothing to come but days taken off under the old one: those days are in it again. (Same rule, new time
  // or people: what was taken off stays off.)
  const coming = { jobId, recurrenceDate: { not: null }, scheduledDate: { gte: toDbDate(todayLocal()) } };
  if (repeat && toRRule(repeat) !== job.rrule && !job.pausedFrom && !(await db.visit.count({ where: { ...coming, state: { in: OPEN_VISIT } } }))) {
    await db.visit.deleteMany({ where: { ...coming, state: "CANCELLED", charges: { none: {} }, attachments: { none: {} }, extras: { none: {} } } });
    await generateRecurringVisits(user.businessId, jobId);
  }
}

/** Pause a recurring job between two days (inclusive): untouched visits in the range go and none are generated there.
 *  Both null = resume (the visits come back). Snow plans pause with a plain on/off switch instead (setPlanPaused). */
export async function setRecurringPause(user: Actor, jobId: string, from: string | null, until: string | null) {
  const job = await db.job.findFirstOrThrow({ where: { id: jobId, businessId: user.businessId, kind: "RECURRING" } });
  if (job.closedAt) throw new TransitionError("This job is closed: reopen it first");
  if (!from !== !until) throw new TransitionError("Pick both the first and the last day of the pause");
  if (from && until && until < from) throw new TransitionError("The pause has to end on or after the day it starts", "until");
  await db.$transaction(async (tx) => {
    const today = todayLocal();
    if (from && until) await tx.visit.deleteMany({ where: { ...untouched(jobId), scheduledDate: { gte: toDbDate(from > today ? from : today), lte: toDbDate(until) } } });
    await tx.job.update({ where: { id: jobId }, data: { pausedFrom: from ? toDbDate(from) : null, pausedUntil: until ? toDbDate(until) : null } });
    await logActivity(tx, { businessId: user.businessId, type: from ? "job.paused" : "job.resumed", entityType: "Job", entityId: jobId, actorType: "USER", actorUserId: user.id, clientId: job.clientId, jobId, data: { from, until } });
  });
  await generateRecurringVisits(user.businessId, jobId);
}

/** When a recurring job is invoiced. The method (per visit / fixed per month) is set when the job is made (jobEditLocks). */
export async function setRecurringInvoicing(user: Actor, jobId: string, when: RecurringBilling["when"], invoiceDay: number | null) {
  const job = await db.job.findFirstOrThrow({ where: { id: jobId, businessId: user.businessId, kind: "RECURRING" } });
  const err = recurringBillingError({ method: job.billingType, when, invoiceDay });
  if (err) throw new TransitionError(err, /from 1 to 28/.test(err) ? "invoiceDay" : "invoiceWhen");
  await db.$transaction(async (tx) => {
    await tx.job.update({ where: { id: jobId }, data: { invoiceSchedule: when, invoiceDay: when === "MONTHLY" ? invoiceDay : null } });
    await logActivity(tx, { businessId: user.businessId, type: "job.invoicing_changed", entityType: "Job", entityId: jobId, actorType: "USER", actorUserId: user.id, clientId: job.clientId, jobId, data: { when, invoiceDay } });
  });
}

// ---------- plan renewals ----------
/** The season renewals target: the next one if it's been set up, otherwise the current one. */
export async function renewalSeason(businessId: string) {
  const today = toDbDate(todayLocal());
  return (await db.season.findFirst({ where: { businessId, startsOn: { gt: today } }, orderBy: { startsOn: "asc" } }))
    ?? db.season.findFirst({ where: { businessId, startsOn: { lte: today }, endsOn: { gte: today } } });
}

/**
 * What there is to renew, one per property: each address's latest every-snowfall plan, where that address has no plan
 * running in the target season. A client with two driveways has two, and renewing one leaves the other.
 */
export async function renewable(businessId: string, seasonId: string, clientId?: string) {
  const plans = await db.job.findMany({ where: { businessId, kind: "SNOW_PLAN", ...(clientId ? { clientId } : {}), client: { doNotService: false }, property: { archivedAt: null } }, orderBy: { createdAt: "desc" }, include: { property: { select: { formatted: true } } } });
  const has = new Set(plans.filter((p) => p.seasonId === seasonId && !p.closedAt).map((p) => p.propertyId));
  const seen = new Set<string>();
  return plans.filter((p) => p.seasonId !== seasonId && !has.has(p.propertyId) && !seen.has(p.propertyId) && seen.add(p.propertyId));
}

/** Clients with an every-snowfall plan to renew into the target season (one email each, however many addresses). */
export const renewalCandidates = async (businessId: string, seasonId: string) => [...new Set((await renewable(businessId, seasonId)).map((p) => p.clientId))];

/** Copy a property's most recent plan (same address, trigger, price, ice melt) into the target season. No property named: the client's next one to renew. */
export async function renewPlan(businessId: string, clientId: string, actor: { userId?: string; clientId?: string }, propertyId?: string) {
  const season = await renewalSeason(businessId);
  if (!season) throw new Error("No season set up to renew into");
  propertyId ??= (await renewable(businessId, season.id, clientId))[0]?.propertyId;
  const last = await db.job.findFirst({ where: { businessId, clientId, kind: "SNOW_PLAN", property: { archivedAt: null }, ...(propertyId ? { propertyId } : {}) }, orderBy: { createdAt: "desc" }, include: { lineItems: true } });
  if (!last) throw new Error("No previous plan");
  return db.$transaction(async (tx) => {
    const existing = await tx.job.findFirst({ where: { propertyId: last.propertyId, seasonId: season.id, kind: "SNOW_PLAN", closedAt: null } });
    if (existing) return existing;
    // A seasonal plan keeps its season price and instalment plan (as many as still fit); the first payment is due when the new season starts.
    const today = todayLocal(), starts = dateOnly(season.startsOn)!, firstDueOn = starts > today ? starts : today;
    const billing = billingColumns({
      mode: last.snowBillingMode ?? "PER_PUSH", seasonalPriceCents: last.seasonalPriceCents, firstDueOn, addonsIncluded: last.addonsIncluded,
      instalments: Math.max(1, Math.min(last.seasonalInstalments ?? 1, maxInstalments(firstDueOn, dateOnly(season.endsOn)!))),
    }, season);
    const job = await tx.job.create({
      data: {
        businessId, number: await nextNumber(tx, businessId, "JOB"), clientId, propertyId: last.propertyId, seasonId: season.id, kind: "SNOW_PLAN",
        title: "Every snowfall", billingType: "PER_VISIT", invoiceSchedule: last.invoiceSchedule, ...billing,
        triggerCm: last.triggerCm, pricePerPushCents: last.pricePerPushCents, iceMelt: last.iceMelt, oneVisitPerStorm: last.oneVisitPerStorm, instructions: last.instructions,
        ...(parseTiers(last.depthTiers).length ? { depthTiers: parseTiers(last.depthTiers) } : {}), // same depth tiers as last season
        lineItems: { create: [
          { name: "Snow shovelling, every snowfall (per push)", unitPriceCents: last.pricePerPushCents ?? 3000, totalCents: last.pricePerPushCents ?? 3000 },
          ...last.lineItems.filter((l) => l.name.startsWith(WALK_PREFIX)).map((l) => ({ name: l.name, unitPriceCents: l.unitPriceCents, totalCents: l.totalCents, perVisit: true, sortOrder: 2 })), // the extra sidewalk carries over
          ...last.lineItems.filter((l) => isCars(l.name)).map((l) => ({ name: CARS_NAME, quantity: l.quantity, unitPriceCents: l.unitPriceCents, totalCents: l.totalCents, perVisit: true, sortOrder: 3 })), // and the cars
        ] },
      },
    });
    await logActivity(tx, { businessId, type: "plan.renewed", entityType: "Job", entityId: job.id, actorType: actor.clientId ? "CLIENT" : "USER", actorUserId: actor.userId, actorClientId: actor.clientId, clientId, jobId: job.id, data: { season: season.name } });
    return job;
  });
}
