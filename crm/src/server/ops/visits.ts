// Visit operations: the field flow (on my way -> arrived -> done / skip), scheduling and reopening.
import { autoInsert } from "./auto-insert";
import { cad } from "../money";
import { visitInvoice, type DoneProps } from "./visit-invoice";
import { assertChecklistDone } from "./checklists";
import { assertSigned } from "./signatures";
import { Prisma, type SkipReason, type VisitState } from "@/generated/prisma/client";
import { CARS_KEY, extrasOffered, MAX_CARS, STORM_CHARGE, type OverrideLine } from "../billing/charges";
import { visitLinesLock } from "../status/job";
import { dateOnly, todayLocal, toDbDate } from "../dates";
import { invoiceFixedJob, invoiceUnbilled, issueInvoice, sendInvoice, lockDone, voidInvoice } from "./invoices";
import { priceForDone, asJson, depthForDone, pricedNow, rebuildCharges, rebuildStormCharges, type PricedAs } from "./visit-charges";
import { db, type Tx } from "../db";
import { enqueue, enqueueSms, kickOutbox } from "../email/outbox";
import { env } from "../env";
import { logActivity } from "../records";
import { getSettings } from "../settings";
import { assertTransition, OPEN_VISIT, skipNotice, TransitionError } from "../status/visit";
import { alertAssigned, withAssignAlert, type Assigned } from "./assign-alerts";
import { returnVisitPrice } from "../snow/tiers";
import { addressLock, carryReplaced, chargeMoves, doneCovers, inTheWay, planDoneReplaces, planTakesOver, STOP, stormLock } from "./storms";

/** Of these visits, the ones a person skipped (and nobody has put back since), not a storm's depth. */
export async function skippedByPerson(tx: Pick<typeof db, "activityEvent">, ids: string[]) {
  const out = new Set<string>();
  if (ids.length) for (const e of await tx.activityEvent.findMany({ where: { entityType: "Visit", entityId: { in: ids }, type: { in: ["visit.skipped", "visit.scheduled"] } }, orderBy: { at: "asc" }, select: { entityId: true, type: true } })) {
    if (e.type === "visit.skipped") out.add(e.entityId); else out.delete(e.entityId);
  }
  return out;
}
type Actor = { id: string; businessId: string };
const DAY = 86_400_000;
export type TransitionExtra = {
  skipReason?: SkipReason; skipNote?: string; depthCm?: number | null; iceMeltApplied?: boolean | null;
  lat?: number | null; lng?: number | null; iceMeltBags?: number | null; carsCleared?: number | null;
  agoMs?: number | null; // how long before it reached us it was tapped (a phone with no signal)
  passed?: boolean | null; // "on my way" from a phone that has a later step for this stop waiting to send: they're there, or gone
  closedSince?: boolean; // a Done tapped before its job was closed and sent after (api/run): the owner's one notice says so
};
/** An "on my way" that reaches us this long after it was tapped is recorded, and the client isn't told. */
export const LATE_ON_MY_WAY_MS = 10 * 60_000;

export async function transitionVisit(user: Actor, visitId: string, to: VisitState, extra: TransitionExtra = {}) {
  const updated = await transitionTx(user, visitId, to, extra);
  kickOutbox();
  return updated;
}

function transitionTx(user: Actor, visitId: string, to: VisitState, extra: TransitionExtra) {
  return db.$transaction(async (tx) => {
    // Address first, then storm, then the visit's row. Two Dones at one address (doneCovers); a cancel or skip moving the
    // charge (chargeMoves) and a Done there: the second waits and sees what the first did.
    if (to === "COMPLETED" || to === "CANCELLED" || to === "SKIPPED") await addressLock(tx, visitId);
    if (to === "CANCELLED" || to === "SCHEDULED") await stormLock(tx, user.businessId); // before the visit's row (planTakesOver and inTheWay, below)
    await tx.$queryRaw`SELECT id FROM "Visit" WHERE id = ${visitId} FOR NO KEY UPDATE`; // two people at once (Done and Skip): the second sees the first
    const v = await tx.visit.findFirstOrThrow({
      where: { id: visitId, businessId: user.businessId },
      include: { job: { include: { lineItems: true } }, charges: true, snowEvent: { select: { measuredCm: true, autoPushes: true } } },
    });
    assertTransition(v.state, to);
    // When it happened. A phone out of signal sends it later: up to a day back, and never before the step it follows.
    const before = Math.max(v.enRouteAt?.getTime() ?? 0, v.arrivedAt?.getTime() ?? 0);
    const now = new Date(Math.max(Date.now() - Math.min(DAY, Math.max(0, extra.agoMs ?? 0)), Math.min(before, Date.now())));

    if (to === "SCHEDULED" && v.charges.some((c) => c.invoiceLineItemId)) throw new TransitionError("Already invoiced: void the invoice line first");
    // A storm stop taken off the route goes back only where it wouldn't be a second one (storms.ts, ONE CLEARING).
    if (to === "SCHEDULED" && (v.state === "CANCELLED" || v.state === "SKIPPED") && await inTheWay(tx, await tx.visit.findUniqueOrThrow({ where: { id: visitId }, select: STOP }))) {
      throw new TransitionError("Another stop already covers this address for this storm (or this job already has a storm stop to do). Cancel that one first, or add a return visit");
    }
    // Any un-invoiced charges are rebuilt from scratch, so completing twice never double-bills (and a cancelled visit bills nothing).
    if (v.state === "CANCELLED" && v.job.closedAt && !v.redoReopenedJob) throw new TransitionError("This job is closed: reopen the job first");
    if (to === "SCHEDULED" || to === "COMPLETED" || to === "CANCELLED") await tx.visitCharge.deleteMany({ where: { visitId, invoiceLineItemId: null } });

    const data: Parameters<typeof tx.visit.update>[0]["data"] = { state: to };
    if (to === "EN_ROUTE") data.enRouteAt = now;
    if (to === "IN_PROGRESS") data.arrivedAt = now;
    if (to === "COMPLETED") await assertChecklistDone(tx, user.businessId, visitId);
    if (to === "COMPLETED") await assertSigned(user.businessId, visitId, v.job.requireSignature);
    const priced = to === "COMPLETED" ? await priceForDone(tx, v, now) : null;
    // One clearing an address a round (storms.ts): another job's stop there nobody has reached comes off, and where one
    // was already done and charged, this one is saved as done with no charge.
    const cover = to === "COMPLETED" ? await doneCovers(tx, v) : null;
    // Nobody said: the plan's answer, as the plan stood when this was tapped (changing the plan re-stamps its open visits).
    const melt = extra.iceMeltApplied ?? (priced && priced.iceMelt !== v.job.iceMelt && !v.isReturn && !v.isRedo ? priced.iceMelt || null : v.iceMeltApplied);
    if (priced) Object.assign(data, {
      completedAt: now, completedById: user.id, completedLat: extra.lat ?? null, completedLng: extra.lng ?? null,
      depthCm: extra.depthCm ?? v.depthCm, iceMeltApplied: melt,
      // How much went down, when someone said. Never without ice melt; the charge is flat either way.
      iceMeltBags: melt === false ? null : extra.iceMeltBags ?? v.iceMeltBags,
      carsCleared: extra.carsCleared ?? v.carsCleared,
      pricedAs: asJson({ ...priced, depthCm: depthForDone(v, extra.depthCm), ...(cover?.charged ? { coveredBy: cover.charged.id } : {}) }),
      ...(v.scheduledDate ? {} : { scheduledDate: toDbDate(todayLocal(now)) }),
    });
    if (to === "SKIPPED") Object.assign(data, { skippedAt: now, skipReason: extra.skipReason ?? "OTHER", skipNote: extra.skipNote || null });
    if (to === "SCHEDULED") Object.assign(data, { completedAt: null, skippedAt: null, skipReason: null, skipNote: null, enRouteAt: null, arrivedAt: null, iceMeltBags: null, carsCleared: null });
    const updated = await tx.visit.update({ where: { id: visitId }, data });
    // A redo that reopened a closed job closes it again, unless something else is planned on it.
    if (to === "SCHEDULED" && v.isRedo && v.redoReopenedJob) await tx.job.update({ where: { id: v.jobId }, data: { closedAt: null } });
    if ((to === "COMPLETED" || to === "SKIPPED" || to === "CANCELLED") && v.isRedo && v.redoReopenedJob && !(await tx.visit.count({ where: { jobId: v.jobId, state: { in: ["SCHEDULED", "EN_ROUTE", "IN_PROGRESS"] } } }))) await tx.job.update({ where: { id: v.jobId }, data: { closedAt: now } });
    // A one-time shovel's stop that covered the driveway in a storm: their every-snowfall plan takes it.
    if (to === "CANCELLED" && v.snowEventId && v.job.kind === "ONE_OFF" && !v.isReturn && !v.isRedo) await planTakesOver(tx, user.businessId, v.propertyId);
    // It carried its address's charge for the round: another stop done there, saved with no charge, carries it now.
    if ((to === "CANCELLED" || to === "SKIPPED") && v.snowEventId) await chargeMoves(tx, visitId);
    // This push carried the once-per-storm charge and is no longer done: the charge moves to another completed push.
    if ((to === "SCHEDULED" || to === "CANCELLED") && v.snowEventId && v.charges.some((c) => !c.invoiceLineItemId && c.name.startsWith(STORM_CHARGE))) await rebuildStormCharges(tx, v.snowEventId, v.jobId);

    if (to === "COMPLETED") {
      // The owner hears of it once, in one notice, whatever happened: done after its job was closed, not charged, a stop taken off.
      const { off, charged } = cover!, words = (kind: string) => (kind === "SNOW_PLAN" ? "their every-snowfall plan’s" : "a one-time shovel’s");
      // The plan's stop done first: the one-time shovel whose stop came off is closed as replaced. What was ordered on it
      // is named for the owner and not billed here: the crew weren't shown it on this stop.
      const replaced = v.job.kind === "SNOW_PLAN" ? await planDoneReplaces(tx, user.businessId, v, off) : [];
      if (extra.closedSince || charged || off.length) {
        const street = (await tx.property.findUniqueOrThrow({ where: { id: v.propertyId }, select: { formatted: true } })).formatted.split(",")[0];
        const taken = off.length ? words(off.some((o) => o.job.kind === "SNOW_PLAN") ? "SNOW_PLAN" : "ONE_OFF") : "";
        const body = [
          extra.closedSince && `The crew’s phone had no signal, so its Done reached us after the job was closed. The work was done, so the visit is saved as done${charged ? "" : " and billed as usual"}. The job stays closed.`,
          charged && `Nothing was billed for this visit: the address was already cleared this round, and the charge is on ${words(charged.job.kind)} visit (job #${charged.job.number}). One clearing, one charge.`,
          taken && `${taken[0].toUpperCase()}${taken.slice(1)} stop there for the same round was taken off the route, so the address isn’t cleared and billed a second time. If it does need a second visit, add a return visit to this one.`,
          ...replaced,
        ].filter(Boolean).join(" ");
        for (const to of env.ownerEmails) await enqueue(tx, {
          businessId: user.businessId, template: "owner.notice", to, priority: 2, dedupeKey: `visit:${visitId}:done-notice:${to}`,
          props: { title: `${street} ${extra.closedSince ? "was done before its job was closed" : charged ? "was done twice this round" : "was on the route twice"}`, body, path: `/visits/${visitId}` },
        });
      }
      const lines = (await rebuildCharges(tx, visitId)) ?? [];
      const settings = await getSettings(tx, user.businessId);
      // Invoiced now, so the "all done" email can carry it: a job billed per visit, or a one-off fixed price whose last
      // visit this was (not yet invoiced, and only when invoices on Done are on).
      const perVisit = lines.length > 0 && v.job.invoiceSchedule === "AFTER_EACH_VISIT";
      // Two people finishing its last two visits at once: the second waits here, then sees the first one done.
      if (v.job.kind === "ONE_OFF" && v.job.billingType === "FIXED_PRICE") await lockDone(tx, v.jobId);
      const last = settings.autoSendVisitInvoices && !v.isRedo && v.job.kind === "ONE_OFF" && v.job.billingType === "FIXED_PRICE"
        && !(await tx.visit.count({ where: { jobId: v.jobId, isRedo: false, state: { in: OPEN_VISIT } } }));
      const others = last ? await tx.invoice.findMany({ where: { jobId: v.jobId, status: { not: "VOID" } }, select: { id: true, kind: true, lineItems: { select: { totalCents: true } } } }) : [];
      const price = v.job.totalCents ?? v.job.lineItems.reduce((n, l) => n + l.totalCents, 0);
      const fixed = last && !others.length && v.job.lineItems.some((l) => l.totalCents > 0);
      // Some other invoice is on the job already, so the price isn't billed on its own: if those don't come to it, say so.
      if (others.length && others.filter((i) => i.kind === "STANDARD").flatMap((i) => i.lineItems).reduce((n, l) => n + Math.max(0, l.totalCents), 0) < price) {
        for (const to of env.ownerEmails) await enqueue(tx, {
          businessId: user.businessId, template: "owner.notice", to, priority: 4, dedupeKey: `job:${v.jobId}:under-billed:${to}`,
          props: { title: `Job #${v.job.number} is done: check what was billed`, body: `Its price is ${cad(price)}, and the invoices already on it come to less, so nothing more was billed by itself.`, path: `/jobs/${v.jobId}` },
        });
      }
      let issuedId: string | null = null;
      if (perVisit || fixed) {
        // A savepoint: if a deposit or credit is taken by a payment at this very moment, the invoice waits for the billing
        // run (the charges stay unbilled) and the crew's Done still goes through.
        await tx.$executeRawUnsafe("SAVEPOINT visit_invoice");
        try {
          const inv = fixed ? await invoiceFixedJob(user, v.jobId, tx) : await invoiceUnbilled(user, { clientId: v.job.clientId, visitId }, tx);
          if (settings.autoSendVisitInvoices && (await issueInvoice(tx, inv.id)).status === "AWAITING_PAYMENT") issuedId = inv.id; // same rules as Send: settles a zero balance, stamps auto-pay
          await tx.$executeRawUnsafe("RELEASE SAVEPOINT visit_invoice");
        } catch (e) {
          if (!(e instanceof TransitionError)) throw e;
          await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT visit_invoice");
          await logActivity(tx, { businessId: user.businessId, type: "invoice.deferred", entityType: "Visit", entityId: visitId, actorType: user.id ? "USER" : "SYSTEM", actorUserId: user.id ?? undefined, clientId: v.job.clientId, jobId: v.jobId, data: { reason: "A deposit or credit was in use at that moment; the next billing run will invoice it." } });
        }
      }
      // "All done" email: the before & after video, the charges and a pay button, in place of the invoice email. With no
      // after photo yet it waits 5 minutes so photos taken right after tapping Done make it in; with one, the client hears now.
      // The dedupe key means reopening and completing again never sends it twice.
      const client = await tx.client.findUniqueOrThrow({ where: { id: v.job.clientId } });
      const doneAfter = await doneSendAfter(tx, visitId);
      if (settings.visitDoneEmail && client.email && !client.emailBouncedAt) {
        await enqueue(tx, {
          businessId: user.businessId, template: "visit.done", to: client.email, replyTo: env.helpEmail, priority: issuedId ? 3 : 5, props: { visitId, invoiceId: issuedId ?? (await visitInvoice(tx, user.businessId, v))?.id ?? null, auto: fixed && !!issuedId },
          dedupeKey: `visit:${visitId}:done`, sendAfter: doneAfter, clientId: client.id, entityType: "Visit", entityId: visitId,
        });
      }
      // The invoice itself (its email and PDF spell out the e-Transfer) is never sent from here: the client pays from the
      // "all done" page, where the tip is, and gets the invoice with the receipt. The office can send it from the job.
    }
    // "On my way" from a phone with no signal can reach us after the crew got there. The time above stands; the client
    // isn't texted or emailed about something that's over.
    const late = to === "EN_ROUTE" && ((extra.agoMs ?? 0) > LATE_ON_MY_WAY_MS || !!extra.passed);
    if ((to === "EN_ROUTE" || to === "COMPLETED") && !late && (await getSettings(tx, user.businessId)).smsUpdates) {
      const client = await tx.client.findUniqueOrThrow({ where: { id: v.job.clientId } });
      await enqueueSms(tx, {
        businessId: user.businessId, client, props: { visitId }, entityType: "Visit", entityId: visitId,
        ...(to === "EN_ROUTE"
          ? { template: "sms.on_my_way" as const, dedupeKey: `visit:${visitId}:sms-omw` }
          : { template: "sms.visit_done" as const, dedupeKey: `visit:${visitId}:sms-done`, sendAfter: to === "COMPLETED" ? await doneSendAfter(tx, visitId) : undefined }),
      });
    }
    if (to === "EN_ROUTE" && !late && (await getSettings(tx, user.businessId)).onMyWayEmail) {
      const client = await tx.client.findUniqueOrThrow({ where: { id: v.job.clientId } });
      if (client.email && !client.emailBouncedAt) {
        await enqueue(tx, {
          businessId: user.businessId, template: "visit.on_my_way", to: client.email, replyTo: env.helpEmail, priority: 3, props: { visitId },
          dedupeKey: `visit:${visitId}:omw`, clientId: client.id, entityType: "Visit", entityId: visitId,
        });
      }
    }
    // Skipped for a reason the client can fix (their choice of reasons, off by default): tell them what happened and what to do,
    // by the same channels and rules as "all done" (text if they opted in and text updates are on; email unless it bounced).
    // Held 3 minutes so a mis-tap can be undone: reopening the visit removes whatever hasn't gone yet.
    // "All done" the same: it would go out for a visit that isn't, and without the invoice it was to carry.
    const skipKeys = [`visit:${visitId}:skipped`, `visit:${visitId}:sms-skipped`, `visit:${visitId}:sms-done`];
    if (to === "SCHEDULED") {
      // The row as it was when it went: a send leaving its invoice to this email at the same moment is either in it, or finds it gone.
      // One sent again by hand (job-messages.ts) can be carrying the invoice too.
      const gone = await tx.$queryRaw<{ props: DoneProps }[]>`DELETE FROM "EmailMessage" WHERE "businessId" = ${user.businessId} AND status = 'QUEUED'
        AND ("dedupeKey" = ${`visit:${visitId}:done`} OR (template = 'visit.done' AND "entityId" = ${visitId} AND "dedupeKey" LIKE 'resend:%')) RETURNING props`;
      const held = gone.find((m) => m.props.invoiceId)?.props;
      await tx.emailMessage.deleteMany({ where: { businessId: user.businessId, entityId: visitId, dedupeKey: { startsWith: "resend:" }, status: "QUEUED" } });
      await tx.emailMessage.deleteMany({ where: { businessId: user.businessId, dedupeKey: { in: skipKeys }, status: "QUEUED" } });
      // That email was to carry an invoice nobody has seen. Made by Done: taken back, and the next Done makes a new one.
      // The owner's own: it goes out by itself.
      const inv = held?.invoiceId ? await tx.invoice.findFirst({ where: { id: held.invoiceId, status: "AWAITING_PAYMENT", amountPaidCents: 0, payments: { none: {} } } }) : null;
      if (inv && !(await tx.activityEvent.count({ where: { entityType: "Invoice", entityId: inv.id, type: "invoice.sent" } }))
        && !(await tx.emailMessage.count({ where: { businessId: user.businessId, template: "visit.done", status: { in: ["SENT", "SENDING"] }, props: { path: ["invoiceId"], equals: inv.id } } }))
        // The "all done" text links to the same page, invoice and all: once it has gone, the client may have seen it (or signed it).
        && !(await tx.emailMessage.count({ where: { businessId: user.businessId, template: { in: ["sms.visit_done", "sms.email_link"] }, entityId: visitId, status: { in: ["SENT", "SENDING"] } } }))
        && !(await tx.signature.count({ where: { invoiceId: inv.id } }))) {
        if (held!.auto) await voidInvoice(user, inv.id, "The visit was reopened before this was sent", tx); else await sendInvoice({ id: null, businessId: user.businessId }, inv.id, tx); // no actor: a client with no email doesn't stop the reopen
      }
      // A price already billed (sent, part-paid, covered by a credit) is the owner's to keep or take back: tell them.
      const stands = v.state === "COMPLETED" && v.job.kind === "ONE_OFF" && v.job.billingType === "FIXED_PRICE" && !v.isRedo
        ? await tx.invoice.findFirst({ where: { jobId: v.jobId, kind: "STANDARD", status: { in: ["AWAITING_PAYMENT", "PAID"] } }, orderBy: { number: "desc" } }) : null;
      if (stands) for (const to of env.ownerEmails) await enqueue(tx, {
        businessId: user.businessId, template: "owner.notice", to, priority: 4, dedupeKey: `invoice:${stands.id}:reopened:${visitId}:${to}`,
        props: { title: `Job #${v.job.number} was reopened after it was invoiced`, body: `Invoice #${stands.number} (${cad(stands.totalCents)}) still stands. Keep it if the work will be finished, or void it if it won't.`, path: `/invoices/${stands.id}` },
      });
    }
    if (to === "SKIPPED") {
      const settings = await getSettings(tx, user.businessId);
      if (settings.skipNotice && skipNotice(updated.skipReason, settings.skipNoticeReasons)) {
        const client = await tx.client.findUniqueOrThrow({ where: { id: v.job.clientId } });
        const m = { businessId: user.businessId, props: { visitId }, sendAfter: new Date(Date.now() + 3 * 60_000), entityType: "Visit", entityId: visitId };
        if (client.email && !client.emailBouncedAt) await enqueue(tx, { ...m, template: "visit.skipped", to: client.email, replyTo: env.helpEmail, priority: 4, dedupeKey: skipKeys[0], clientId: client.id });
        if (settings.smsUpdates) await enqueueSms(tx, { ...m, template: "sms.visit_skipped", client, dedupeKey: skipKeys[1] });
      }
    }
    await logActivity(tx, {
      businessId: user.businessId, type: `visit.${to.toLowerCase()}`, entityType: "Visit", entityId: visitId,
      actorType: "USER", actorUserId: user.id, clientId: v.job.clientId, jobId: v.jobId, snowEventId: v.snowEventId ?? undefined,
      data: extra.skipReason ? { reason: extra.skipReason, note: extra.skipNote ?? null } : {},
    });
    return updated;
  });
}

// ---------- one-off extras from the client hub ----------
/** Fixed-price add-on services: what a client may add to a visit. */
export const addOnServices = (businessId: string) =>
  db.service.findMany({ where: { businessId, active: true, isAddon: true, pricingMode: "FIXED", unitPriceCents: { not: null } }, orderBy: { sortOrder: "asc" } });

/** The client adds an add-on to one of their own visits that hasn't started. Charged when the visit is completed (chargesForVisit). */
export async function addVisitExtra(client: { id: string; businessId: string }, visitId: string, serviceId: string, count = 1) {
  return db.$transaction(async (tx) => {
    const service = (await addOnServices(client.businessId)).find((s) => s.id === serviceId);
    // Locks the visit row, so this can't slip in while the visit is being completed (see transitionTx).
    const locked = await tx.visit.updateMany({ where: { id: visitId, businessId: client.businessId, state: "SCHEDULED", isRedo: false, job: { clientId: client.id, closedAt: null, sizeHoldAt: null } }, data: { state: "SCHEDULED" } });
    if (!service || locked.count !== 1) throw new TransitionError("That can't be added to this visit any more");
    const v = await tx.visit.findUniqueOrThrow({ where: { id: visitId }, include: { job: { include: { lineItems: true } }, extras: true } });
    const quantity = service.key === CARS_KEY ? count : 1; // only cars are priced each
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_CARS) throw new TransitionError(`Cars to clean off must be 1 to ${MAX_CARS}`);
    if (!extrasOffered([service], v.job, v.extras).length) throw new TransitionError("That's already part of this visit");
    await tx.visitExtra.create({ data: { businessId: client.businessId, visitId, serviceKey: service.key, name: service.name, quantity, unitPriceCents: service.unitPriceCents!, addedByClientId: client.id } });
    await logActivity(tx, { businessId: client.businessId, type: "visit.extra_added", entityType: "Visit", entityId: visitId, actorType: "CLIENT", actorClientId: client.id, clientId: client.id, jobId: v.jobId, data: { name: service.name, cents: service.unitPriceCents! * quantity, ...(quantity > 1 ? { quantity } : {}) } });
    return { visit: v, name: service.name, quantity, cents: service.unitPriceCents! * quantity };
  });
}

/** The client takes one back, while the visit still hasn't started. */
export async function removeVisitExtra(client: { id: string; businessId: string }, extraId: string) {
  return db.$transaction(async (tx) => {
    const e = await tx.visitExtra.findFirst({ where: { id: extraId, addedByClientId: client.id, visit: { businessId: client.businessId, state: "SCHEDULED", job: { clientId: client.id } } }, include: { visit: true } }); // only what they added themselves, never an extra the owner put on
    if (!e || (await tx.visit.updateMany({ where: { id: e.visitId, state: "SCHEDULED" }, data: { state: "SCHEDULED" } })).count !== 1) throw new TransitionError("That visit has already started");
    await tx.visitExtra.delete({ where: { id: e.id } });
    await logActivity(tx, { businessId: client.businessId, type: "visit.extra_removed", entityType: "Visit", entityId: e.visitId, actorType: "CLIENT", actorClientId: client.id, clientId: client.id, jobId: e.visit.jobId, data: { name: e.name } });
    return e;
  });
}

/** What an assignment alert watches on a visit that is still to be done (ops/assign-alerts.ts). */
const visitSnap = (user: Actor, visitId: string) => async (): Promise<Assigned | null> => {
  const v = await db.visit.findFirst({ where: { id: visitId, businessId: user.businessId, state: { in: ["SCHEDULED", "EN_ROUTE", "IN_PROGRESS"] } }, select: { scheduledDate: true, startAt: true, anytime: true, assignees: { select: { userId: true } } } });
  return v && { date: dateOnly(v.scheduledDate), at: v.anytime ? null : v.startAt?.getTime() ?? null, userIds: v.assignees.map((a) => a.userId) };
};

export async function scheduleVisit(user: Actor, visitId: string, date: string | null) {
  await withAssignAlert(user, visitSnap(user, visitId), () => scheduleTx(user, visitId, date));
  await toRoute(user, visitId, date);
  kickOutbox();
}

/** Moved to today by the office: onto a route that's out (auto-insert.ts), as if it had been booked for today. */
async function toRoute(user: Actor, visitId: string, date: string | null) {
  const v = date === todayLocal() && await db.visit.findFirst({ where: { id: visitId, businessId: user.businessId }, select: { jobId: true } });
  if (v) await autoInsert(user.businessId, v.jobId, visitId);
}

async function scheduleTx(user: Actor, visitId: string, date: string | null, notify = true) {
  const v = await db.visit.findFirstOrThrow({ where: { id: visitId, businessId: user.businessId }, include: { job: true } });
  let emailed = false;
  await db.$transaction(async (tx) => {
    const moved = (v.scheduledDate?.toISOString().slice(0, 10) ?? null) !== date;
    // A new day voids the client's confirmation / reschedule request for the old one.
    await tx.visit.update({ where: { id: visitId }, data: { scheduledDate: date ? toDbDate(date) : null, ...(v.recurrenceDate ? { detachedFromRecurrence: true } : {}), ...(moved && v.state !== "COMPLETED" ? { pricedAs: Prisma.DbNull } : {}), ...(moved ? { confirmedAt: null, rescheduleRequest: null, rescheduleRequestedAt: null } : {}) } });
    const client = await tx.client.findUniqueOrThrow({ where: { id: v.job.clientId } });
    if (notify && date && v.job.kind !== "SNOW_PLAN" && (await getSettings(tx, user.businessId)).visitReminders && !client.emailBouncedAt) {
      const dedupeKey = `visit:${visitId}:scheduled:${date}`;
      // Reported back so the calendar can say whether this move told the client (a repeat for the same day queues nothing).
      const already = await tx.emailMessage.findUnique({ where: { businessId_dedupeKey: { businessId: user.businessId, dedupeKey } }, select: { id: true } });
      const queued = await enqueue(tx, {
        businessId: user.businessId, template: "visit.scheduled", to: client.email, replyTo: env.helpEmail, priority: 4, props: { visitId },
        dedupeKey, clientId: client.id, entityType: "Visit", entityId: visitId,
      });
      emailed = !already && !!queued;
    }
    await logActivity(tx, { businessId: user.businessId, type: "visit.scheduled_for", entityType: "Visit", entityId: visitId, actorType: "USER", actorUserId: user.id, clientId: v.job.clientId, jobId: v.jobId, data: { date } });
  });
  return emailed;
}

export async function addVisit(user: Actor, jobId: string, date: string | null) {
  const job = await db.job.findFirstOrThrow({ where: { id: jobId, businessId: user.businessId } });
  const v = await db.visit.create({
    data: { businessId: user.businessId, jobId, propertyId: job.propertyId, scheduledDate: date ? toDbDate(date) : null, source: "MANUAL" },
  });
  await autoInsert(user.businessId, jobId, v.id);
  return v;
}

/**
 * The city plough came back and buried the driveway end: one more visit to the same property on the same storm, on
 * today's route with the same people. Billable = the return price as it stands now (kept on the visit, charged once
 * when it's done); otherwise included. Safe to replay: while a return visit is still open, asking again returns it.
 * `scope` limits which visits the caller may act on (crew: visitScope).
 */
export async function addReturnVisit(user: Actor, visitId: string, billable: boolean, scope: Prisma.VisitWhereInput = {}) {
  const made = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Visit" WHERE id = ${visitId} FOR UPDATE`; // two taps (or an offline replay) make one visit
    const v = await tx.visit.findFirst({ where: { id: visitId, businessId: user.businessId, ...scope }, include: { job: { include: { lineItems: true } }, assignees: true } });
    if (!v) throw new TransitionError("Visit not found");
    if (v.state !== "COMPLETED" || !v.snowEventId) throw new TransitionError("A return visit follows a completed storm visit");
    if (v.job.closedAt) throw new TransitionError("This job is closed");
    if (v.job.sizeHoldAt) throw new TransitionError("This job is waiting on the client to OK a new driveway price");
    const open = await tx.visit.findFirst({ where: { jobId: v.jobId, snowEventId: v.snowEventId, isReturn: true, state: { in: ["SCHEDULED", "EN_ROUTE", "IN_PROGRESS"] } } });
    if (open) return open;
    // The plan's clearing price before depth tiers and add-ons (a one-time booking: its per-visit lines).
    const base = v.job.kind === "SNOW_PLAN" ? v.job.pricePerPushCents ?? 3000 : v.job.lineItems.filter((l) => l.perVisit).reduce((a, l) => a + l.totalCents, 0);
    const today = todayLocal();
    const ret = await tx.visit.create({
      data: {
        businessId: user.businessId, jobId: v.jobId, propertyId: v.propertyId, snowEventId: v.snowEventId, scheduledDate: toDbDate(today), anytime: true, source: "MANUAL",
        isReturn: true, returnPriceCents: billable ? returnVisitPrice(base, (await getSettings(tx, user.businessId)).returnVisitPct) || null : null,
        assignees: { create: v.assignees.map((a) => ({ userId: a.userId })) },
      },
    });
    await alertAssigned(tx, user.businessId, user.id, v.assignees.map((a) => a.userId), today);
    await logActivity(tx, { businessId: user.businessId, type: "visit.return_added", entityType: "Visit", entityId: ret.id, actorType: "USER", actorUserId: user.id, clientId: v.job.clientId, jobId: v.jobId, snowEventId: v.snowEventId, data: { billable, from: visitId } });
    return ret;
  });
  kickOutbox();
  return made;
}

/**
 * The owner corrects the snow depth a done visit was priced on, and that visit is re-priced. Its own action: a storm's
 * depth changed later never does this (terms 4.4). Not once it's on an invoice.
 */
export async function setVisitDepth(user: Actor, visitId: string, cm: number) {
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Visit" WHERE id = ${visitId} FOR NO KEY UPDATE`; // an invoice run at this moment waits, or is seen
    const v = await tx.visit.findFirst({ where: { id: visitId, businessId: user.businessId }, include: { job: { include: { lineItems: true } }, charges: true } });
    if (v?.state !== "COMPLETED") throw new TransitionError("Only a done visit's depth can be corrected", "depthCm");
    if (v.charges.some((c) => c.invoiceLineItemId)) throw new TransitionError("Already on an invoice: void the invoice first", "depthCm");
    const was = (v.pricedAs as PricedAs | null) ?? (await pricedNow(tx, v.job));
    await tx.visit.update({ where: { id: visitId }, data: { depthCm: cm, pricedAs: asJson({ ...was, depthCm: cm }) } });
    await rebuildCharges(tx, visitId);
    await logActivity(tx, { businessId: user.businessId, type: "visit.depth_corrected", entityType: "Visit", entityId: visitId, actorType: "USER", actorUserId: user.id, clientId: v.job.clientId, jobId: v.jobId, snowEventId: v.snowEventId ?? undefined, data: { cm, was: was.depthCm ?? null } });
  });
}

/** What a one-time shovel this plan's done visit replaced had on it was done after all: it goes on this visit's charge. */
export async function addReplacedExtras(user: Actor, visitId: string) {
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Visit" WHERE id = ${visitId} FOR NO KEY UPDATE`; // an invoice run at this moment waits, or is seen
    const v = await tx.visit.findFirst({ where: { id: visitId, businessId: user.businessId }, include: { job: true, charges: { include: { invoiceLineItem: { select: { invoice: { select: { number: true } } } } } } } });
    if (v?.state !== "COMPLETED" || v.job.kind !== "SNOW_PLAN") throw new TransitionError("Only a plan's done visit takes these");
    const on = v.charges.find((c) => c.invoiceLineItem)?.invoiceLineItem;
    if (on) throw new TransitionError(`This visit is already on invoice #${on.invoice.number}: add the line on the invoice`);
    if ((v.pricedAs as PricedAs | null)?.coveredBy) throw new TransitionError("This visit carries no charge (the address’s charge is on another visit): add the line on that visit’s invoice");
    await carryReplaced(tx, user.businessId, v);
    await rebuildCharges(tx, visitId);
    await logActivity(tx, { businessId: user.businessId, type: "visit.lines_changed", entityType: "Visit", entityId: visitId, actorType: "USER", actorUserId: user.id, clientId: v.job.clientId, jobId: v.jobId, data: { addedBooked: true } });
  });
}

/** How much ice melt went down on a visit (bags; decimals fine). Reporting only: the charge stays flat per visit. */
export async function setIceMeltBags(user: Actor, visitId: string, bags: number | null) {
  const { count } = await db.visit.updateMany({ where: { id: visitId, businessId: user.businessId, state: "COMPLETED", iceMeltApplied: true }, data: { iceMeltBags: bags } });
  if (!count) throw new TransitionError("Ice melt wasn't put down on this visit");
}

/** Price this one visit differently from its job (extra work this time); null or no lines = back to the job's lines.
 *  Still to do: the charges are made from these lines when it's done. Already done: its charges are rebuilt from them
 *  now. Either way it bills once; once invoiced it can't change (visitLinesLock). */
export async function setVisitLines(user: Actor, visitId: string, lines: OverrideLine[] | null) {
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Visit" WHERE id = ${visitId} FOR NO KEY UPDATE`; // an invoice run at this moment waits, or is seen
    const v = await tx.visit.findFirstOrThrow({ where: { id: visitId, businessId: user.businessId }, include: { job: true, charges: true } });
    const lock = visitLinesLock({ isRedo: v.isRedo, state: v.state, invoiced: v.charges.some((c) => c.invoiceLineItemId), kind: v.job.kind, billingType: v.job.billingType, closedAt: v.job.closedAt });
    if (lock) throw new TransitionError(lock);
    const next = lines?.length ? lines.map((l) => ({ name: l.name, ...(l.description ? { description: l.description } : {}), quantity: l.quantity, unitPriceCents: l.unitPriceCents })) : null;
    await tx.visit.update({ where: { id: visitId }, data: { lineOverrides: next ?? Prisma.DbNull } });
    await rebuildCharges(tx, visitId); // a done visit is re-priced now; one still to do is left alone
    await logActivity(tx, { businessId: user.businessId, type: "visit.lines_changed", entityType: "Visit", entityId: visitId, actorType: "USER", actorUserId: user.id, clientId: v.job.clientId, jobId: v.jobId, data: { lines: next } });
  });
}

export async function deleteVisit(user: Actor, visitId: string) {
  const v = await db.visit.findFirstOrThrow({ where: { id: visitId, businessId: user.businessId }, include: { charges: true, job: { select: { kind: true, clientId: true } } } });
  const covering = !!v.snowEventId && v.job.kind === "ONE_OFF" && !v.isReturn && !v.isRedo && OPEN_VISIT.includes(v.state);
  if (v.state === "COMPLETED" || v.charges.length) throw new TransitionError("Completed visits can't be deleted; reopen it first");
  // A plan's storm visit, or one of a repeating job, stays as cancelled: gone altogether, the storm (its next day, or a new depth) or the nightly run would add it again.
  if (!v.isReturn && !v.isRedo && (v.recurrenceDate || (v.snowEventId && v.job.kind === "SNOW_PLAN"))) {
    await db.$transaction(async (tx) => {
      // Only as it was when read: a Done from the crew at this moment stands.
      if (!(await tx.visit.updateMany({ where: { id: visitId, state: v.state }, data: { state: "CANCELLED" } })).count) throw new TransitionError("This visit just changed. Look at it again first");
      await logActivity(tx, { businessId: user.businessId, type: "visit.cancelled", entityType: "Visit", entityId: visitId, actorType: "USER", actorUserId: user.id ?? undefined, clientId: v.job.clientId, jobId: v.jobId, snowEventId: v.snowEventId ?? undefined });
    });
    return;
  }
  await db.$transaction(async (tx) => {
    if (covering) await stormLock(tx, user.businessId);
    if (!(await tx.visit.deleteMany({ where: { id: visitId, state: v.state } })).count) throw new TransitionError("This visit just changed. Look at it again first");
    if (covering) await planTakesOver(tx, user.businessId, v.propertyId); // as cancelling it does
    // A redo that reopened a closed job: without it, and with nothing else planned, the job is closed again.
    if (v.redoReopenedJob && OPEN_VISIT.includes(v.state) && !(await tx.visit.count({ where: { jobId: v.jobId, state: { in: OPEN_VISIT } } }))) await tx.job.update({ where: { id: v.jobId }, data: { closedAt: new Date() } });
  });
}

/** Calendar drag with times (week/day view): date + optional start/end; no time = anytime that day. */
export const rescheduleVisitTimed = (user: Actor, visitId: string, m: VisitSlot, opts: { notify?: boolean } = {}) => moveVisit(user, visitId, m, null, opts);

/** Who's on a visit. */
export const setVisitAssignees = (user: Actor, visitId: string, userIds: string[]) => moveVisit(user, visitId, null, userIds);

type VisitSlot = { date: string | null; startAt?: Date | null; endAt?: Date | null };
/**
 * Reschedule and/or reassign a visit as ONE change (null = leave that part alone), so whoever is on it afterwards
 * gets a single assignment alert. Every reschedule and every assignee change goes through here.
 */
export async function moveVisit(user: Actor, visitId: string, when: VisitSlot | null, userIds: string[] | null, opts: { notify?: boolean } = {}) {
  const emailed = await withAssignAlert(user, visitSnap(user, visitId), async () => {
    let emailed = false;
    if (when) {
      emailed = await scheduleTx(user, visitId, when.date, opts.notify ?? true);
      await db.visit.update({ where: { id: visitId }, data: { startAt: when.startAt ?? null, endAt: when.endAt ?? null, anytime: !when.startAt } });
    }
    if (userIds) {
      await db.visit.findFirstOrThrow({ where: { id: visitId, businessId: user.businessId } });
      const ok = await db.user.findMany({ where: { id: { in: userIds }, businessId: user.businessId }, select: { id: true } });
      await db.$transaction(async (tx) => {
        // The visit's row first: a storm handing it another stop's people (rideAlong) waits for this, or this for it.
        await tx.$queryRaw`SELECT id FROM "Visit" WHERE id = ${visitId} FOR UPDATE`;
        await tx.visitAssignee.deleteMany({ where: { visitId } });
        await tx.visitAssignee.createMany({ data: ok.map((u) => ({ visitId, userId: u.id })) });
      });
    }
    return emailed;
  });
  if (when && !userIds) await toRoute(user, visitId, when.date); // people picked by hand stay as picked
  kickOutbox();
  /** How the client was told about the new time by this change, if they were. */
  return { notified: emailed ? ("email" as const) : null };
}

const DONE_WAIT_MS = 5 * 60_000;
/** "All done" goes now when the after photos are already in; otherwise it waits for the ones taken just after Done. */
export async function doneSendAfter(tx: Tx, visitId: string) {
  return (await tx.attachment.count({ where: { visitId, kind: "AFTER" } })) ? undefined : new Date(Date.now() + DONE_WAIT_MS);
}
