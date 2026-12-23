// Invoices and payments: unbilled charges -> draft invoice -> send -> payment (cash / e-Transfer / card) -> receipt.
import type { PaymentMethod, PaymentTerms, Prisma } from "@/generated/prisma/client";
import { TERMS_LABEL, REFUND_KEPT_LINE, billingEmail, depositCents, depositCredit, depositOnJobInvoice, depositPastPrice, depositRefundSplit, draftEditProblem, dueDate, lateFeeDue, etransferRef, invoiceTotals, invoiceTotalsWithCredits, isCreditLine, refundSettleCents, statusAfterPayments, workNetCents } from "../billing/invoice";
import { etransferTips, splitOverpayment } from "../billing/adjustments";
import { instalmentKey, instalmentSchedule } from "../billing/instalments";
import { periodKey, periodLabel, periodsDue, prorate } from "../billing/periods";
import { change, lineChanges } from "../changes";
import { addDays, dateOnly, todayLocal, toDbDate } from "../dates";
import { db, type Db, type Tx } from "../db";
import { enqueue, kickOutbox, queuedRecently } from "../email/outbox";
import { env } from "../env";
import { logActivity, nextNumber } from "../records";
import { TransitionError } from "../status/visit";
import { parseSettings } from "../settings";
import { qualifyReferral, unqualifyReferral } from "./marketing";
import { autoPayChargeOn, autoPayReady } from "../billing/autopay";
import { stripeEnabled } from "../stripe";
import { bouncedTo } from "../email/bounce";
import { cad, lineTotal } from "../money";
import { visitInvoice, type DoneProps } from "./visit-invoice";
import { shareTip, visitsFor } from "./tips";

/** Address for invoices, receipts and reminders (see billingEmail). */
export const billingEmailFor = async (tx: Tx, client: { id: string; email: string }) =>
  billingEmail(client.email, await tx.clientContact.findMany({ where: { clientId: client.id }, orderBy: { id: "asc" } }));

type Actor = { id: string; businessId: string } | { id: null; businessId: string }; // id null = system (Stripe webhook)
type LineIn = { name: string; quantity: number; unitPriceCents: number; totalCents: number; serviceDate?: Date | null; jobId?: string | null; visitId?: string | null; chargeId?: string };

/**
 * Deposits on these jobs' quotes, and how each closes with `lines` billed (depositOnJobInvoice): one the job's invoices
 * take past its price closes (unpaid: void, part-paid: brought down to what was paid); a closed one not used yet is
 * `deposits`, to become a "Less deposit" line, once. An open one keeps its money until it closes, so a payment on it
 * later is never left uncounted. `except`: a draft being edited, whose old lines are replaced by `lines`.
 */
async function depositPlan(tx: Tx, jobIds: string[], lines: { jobId?: string | null; totalCents: number }[], except?: string) {
  const quotes = jobIds.length ? await tx.quote.findMany({ where: { jobId: { in: jobIds } }, select: { id: true, jobId: true } }) : [];
  // (Still asking but already used: credited while part-paid before this rule. It closes too, and is not credited again.)
  const open = quotes.length ? await tx.invoice.findMany({ where: { kind: "DEPOSIT", quoteId: { in: quotes.map((q) => q.id) }, OR: [{ appliedToInvoiceId: null, status: "PAID" }, { status: "AWAITING_PAYMENT" }] }, orderBy: { number: "asc" } }) : [];
  const closing = new Map<string, ReturnType<typeof depositOnJobInvoice>>();
  for (const d of open) {
    const jobId = quotes.find((q) => q.id === d.quoteId)!.jobId!;
    const job = await tx.job.findUniqueOrThrow({ where: { id: jobId }, select: { discountCents: true, lineItems: { select: { totalCents: true } } } });
    const earlier = (await tx.invoiceLineItem.aggregate({ where: { jobId, totalCents: { gt: 0 }, ...(except ? { invoiceId: { not: except } } : {}), invoice: { kind: "STANDARD", status: { not: "VOID" } } }, _sum: { totalCents: true } }))._sum.totalCents ?? 0;
    const billed = earlier + lines.filter((l) => l.jobId === jobId && l.totalCents > 0).reduce((n, l) => n + l.totalCents, 0);
    closing.set(d.id, depositOnJobInvoice(d, depositPastPrice(billed, d.totalCents, job.lineItems.reduce((n, l) => n + l.totalCents, 0) - job.discountCents)));
  }
  return { open, closing, deposits: open.filter((d) => !d.appliedToInvoiceId && d.amountPaidCents > 0 && (d.status === "PAID" || closing.get(d.id) === "shrink")) };
}

const taken = () => new TransitionError("The client's deposit or account credit just changed. Refresh and try again.");
/** A credit row changed between its read and its write (taken back, or used elsewhere). Nothing was saved. */
export const CREDIT_CHANGED = "The client's account credit changed while this was being saved. Nothing was changed. Refresh and try again.";
const lockInvoice = (tx: Tx, id: string) => tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${id} FOR UPDATE`;

/** Referrals (of `ids`) with some of their credit still used on an invoice. */
const stillUsed = async (tx: Tx, ids: string[]) =>
  (await tx.clientCredit.findMany({ where: { referralId: { in: ids }, appliedToInvoiceId: { not: null } }, select: { referralId: true } })).map((c) => c.referralId!);

/** The client's open account credits (referral rewards, overpayments, goodwill, a deposit's rest) that come off `owing`, oldest first. */
async function pickCredits(tx: Tx, clientId: string, owing: number) {
  const open = await tx.clientCredit.findMany({ where: { clientId, appliedToInvoiceId: null }, orderBy: { createdAt: "asc" } });
  const use = depositCredit(owing, open.map((c) => ({ id: c.id, paidCents: c.amountCents })));
  return { open, use, cents: use.reduce((n, c) => n + c.cents, 0), lines: use.map((c) => ({ name: open.find((x) => x.id === c.id)!.reason, quantity: 1, unitPriceCents: -c.cents, totalCents: -c.cents })) };
}

/** Mark the picked credits used on `invoiceId` (splitting one that is only partly used), and reward their referrals. */
async function claimCredits(tx: Tx, businessId: string, clientId: string, picked: Awaited<ReturnType<typeof pickCredits>>, invoiceId: string) {
  for (const c of picked.use) {
    const row = picked.open.find((x) => x.id === c.id)!;
    // Still unused and at the amount read: a refund that took some of it back since then makes this invoice try again.
    if ((await tx.clientCredit.updateMany({ where: { id: row.id, appliedToInvoiceId: null, amountCents: row.amountCents }, data: { appliedToInvoiceId: invoiceId, amountCents: c.cents } })).count !== 1) throw taken();
    if (c.cents < row.amountCents) await tx.clientCredit.create({ data: { businessId, clientId, amountCents: row.amountCents - c.cents, reason: row.reason, paymentId: row.paymentId, referralId: row.referralId } });
  }
  const refIds = picked.open.filter((c) => picked.use.some((u) => u.id === c.id) && c.referralId).map((c) => c.referralId!);
  if (refIds.length) await tx.referral.updateMany({ where: { id: { in: refIds }, status: "QUALIFIED" }, data: { status: "REWARDED" } });
}
/**
 * Writes what depositPlan decided for invoice `inv`, with `credits` the part of each deposit its "Less deposit" line
 * takes. Each is claimed only if still unused and unchanged (two invoices, or a payment, at once can't both count it),
 * and the part this invoice didn't need stays on the client's account. A deposit closed by voiding points here, so
 * voiding this invoice makes it payable again.
 */
async function claimDeposits(tx: Tx, plan: Awaited<ReturnType<typeof depositPlan>>, credits: { id: string; cents: number }[], inv: { id: string; number: number }) {
  for (const d of plan.open) {
    const close = plan.closing.get(d.id), at = { id: d.id, appliedToInvoiceId: d.appliedToInvoiceId, status: d.status, amountPaidCents: d.amountPaidCents };
    if (close === "void" && (await tx.invoice.updateMany({ where: at, data: { status: "VOID", voidedAt: new Date(), voidReason: `Billed in full on invoice #${inv.number}`, appliedToInvoiceId: inv.id, autoPayState: null, autoPayOn: null } })).count !== 1) throw taken();
    if (close === "shrink") {
      if ((await tx.invoice.updateMany({ where: at, data: { subtotalCents: d.amountPaidCents, totalCents: d.amountPaidCents, status: "PAID", paidAt: new Date(), autoPayState: null, autoPayOn: null } })).count !== 1) throw taken();
      await tx.invoiceLineItem.updateMany({ where: { invoiceId: d.id }, data: { unitPriceCents: d.amountPaidCents, totalCents: d.amountPaidCents, description: `The rest is billed on invoice #${inv.number}` } });
    }
  }
  for (const c of credits) {
    const d = plan.deposits.find((x) => x.id === c.id)!;
    if ((await tx.invoice.updateMany({ where: { id: d.id, appliedToInvoiceId: null, status: "PAID", amountPaidCents: d.amountPaidCents }, data: { appliedToInvoiceId: inv.id } })).count !== 1) throw taken();
    if (c.cents < d.amountPaidCents) await tx.clientCredit.create({ data: { businessId: d.businessId, clientId: d.clientId, amountCents: d.amountPaidCents - c.cents, reason: `Rest of deposit (invoice #${d.number})` } });
  }
}
const lessDeposit = (d: { number: number }, cents: number) => ({ name: `Less deposit (invoice #${d.number})`, quantity: 1, unitPriceCents: -cents, totalCents: -cents });

/** The quote discount on a job not yet taken off its live invoices (`except`: a draft being edited). */
async function discountLeft(tx: Tx, jobId: string, except?: string) {
  const job = await tx.job.findUnique({ where: { id: jobId }, select: { discountCents: true } });
  if (!job?.discountCents) return 0;
  const used = (await tx.invoice.aggregate({ where: { status: { not: "VOID" }, ...(except ? { id: { not: except } } : {}), OR: [{ jobId }, { lineItems: { some: { jobId } } }] }, _sum: { discountCents: true } }))._sum.discountCents ?? 0;
  return Math.max(0, job.discountCents - used);
}

async function createDraft(tx: Tx, user: Actor, input: {
  clientId: string; propertyId?: string | null; jobId?: string | null; snowEventId?: string | null; subject: string; lines: LineIn[];
  instalmentKey?: string; priorNetCents?: number; // earlier instalments of the same price (their tax is already charged)
}) {
  if (!input.lines.length) throw new TransitionError("Nothing to invoice");
  const biz = await tx.business.findUniqueOrThrow({ where: { id: user.businessId } });
  const jobIds = [...new Set([input.jobId, ...input.lines.map((l) => l.jobId)].filter((x): x is string => !!x))];
  const plan = await depositPlan(tx, jobIds, input.lines);
  const deposits = plan.deposits;
  const work = input.lines.map((l) => l.totalCents);
  // A discount agreed on the quote this job came from comes off the job's invoices until it is all used: what a small
  // first invoice couldn't take comes off the next.
  const discountCents = jobIds.length === 1 ? Math.min(await discountLeft(tx, jobIds[0]), work.reduce((a, b) => a + b, 0)) : 0;
  // Deposits and credits are money already paid (tax included), so they come off what the work totals WITH tax.
  let owing = invoiceTotals(work, discountCents, biz, input.priorNetCents).totalCents;
  const credits = depositCredit(owing, deposits.map((d) => ({ id: d.id, paidCents: d.amountPaidCents })));
  owing -= credits.reduce((n, c) => n + c.cents, 0);
  // Account credits (referral rewards, overpayments, goodwill) come off next.
  const picked = await pickCredits(tx, input.clientId, owing);
  const creditCents = credits.reduce((n, c) => n + c.cents, 0) + picked.cents;
  input = { ...input, lines: [...input.lines, ...credits.map((c) => lessDeposit(deposits.find((d) => d.id === c.id)!, c.cents)), ...picked.lines] };
  const number = await nextNumber(tx, user.businessId, "INVOICE");
  const totals = invoiceTotalsWithCredits(work, creditCents, discountCents, biz, input.priorNetCents);
  const inv = await tx.invoice.create({
    data: {
      businessId: user.businessId, number, clientId: input.clientId, propertyId: input.propertyId, jobId: input.jobId, snowEventId: input.snowEventId,
      subject: input.subject, instalmentKey: input.instalmentKey, paymentTerms: biz.defaultPaymentTerms, etransferRef: etransferRef(number), allowPartial: parseSettings(biz.settings).allowPartialPayments,
      subtotalCents: totals.subtotalCents, discountCents, taxCents: totals.taxCents, totalCents: totals.totalCents,
    },
  });
  for (const [i, l] of input.lines.entries()) {
    const line = await tx.invoiceLineItem.create({
      data: { invoiceId: inv.id, name: l.name, quantity: l.quantity, unitPriceCents: l.unitPriceCents, totalCents: l.totalCents, serviceDate: l.serviceDate, jobId: l.jobId, visitId: l.visitId, sortOrder: i },
    });
    if (l.chargeId) {
      const res = await tx.visitCharge.updateMany({ where: { id: l.chargeId, invoiceLineItemId: null }, data: { invoiceLineItemId: line.id } });
      if (res.count !== 1) throw new TransitionError("Some charges were already invoiced. Refresh and try again.");
    }
  }
  await claimDeposits(tx, plan, credits, inv);
  await claimCredits(tx, user.businessId, input.clientId, picked, inv.id);
  await logActivity(tx, { businessId: user.businessId, type: "invoice.created", entityType: "Invoice", entityId: inv.id, actorType: user.id ? "USER" : "SYSTEM", actorUserId: user.id ?? undefined, clientId: input.clientId, jobId: input.jobId ?? undefined });
  return inv;
}

const chargeInclude = { visit: { include: { job: true, snowEvent: true } } } satisfies Prisma.VisitChargeInclude;
type ChargeRow = Prisma.VisitChargeGetPayload<{ include: typeof chargeInclude }>;
const chargeLines = (charges: ChargeRow[]): LineIn[] => charges.map((c) => ({
  name: c.visit.snowEvent ? `${c.name} · ${c.visit.snowEvent.name}${c.visit.pushNumber && c.visit.pushNumber > 1 ? ` (push ${c.visit.pushNumber})` : ""}` : c.name,
  quantity: Number(c.quantity), unitPriceCents: c.unitPriceCents, totalCents: c.totalCents,
  serviceDate: c.visit.scheduledDate, jobId: c.visit.jobId, visitId: c.visitId, chargeId: c.id,
}));

/** Draft invoice for a client's unbilled charges (optionally only one job, visit or storm). */
/** A hand-made invoice (Create → Invoice): any lines, not tied to visit charges. */
export async function createCustomInvoice(user: Actor & { id: string }, input: { clientId: string; propertyId?: string | null; jobId?: string | null; subject: string; lines: { name: string; quantity: number; unitPriceCents: number; serviceDate?: Date | null }[] }) {
  const client = await db.client.findFirst({ where: { id: input.clientId, businessId: user.businessId } });
  if (!client) throw new TransitionError("Pick a client");
  if (input.jobId && !(await db.job.findFirst({ where: { id: input.jobId, clientId: client.id } }))) throw new TransitionError("That job isn't this client's");
  const lines = input.lines.filter((l) => l.name.trim() && l.quantity > 0).map((l) => ({ ...l, name: l.name.trim().slice(0, 200), totalCents: lineTotal(l.quantity, l.unitPriceCents), jobId: input.jobId ?? null }));
  if (!lines.length) throw new TransitionError("Add at least one line", "lineName:0");
  return db.$transaction((tx) => createDraft(tx, user, { clientId: client.id, propertyId: input.propertyId, jobId: input.jobId, subject: input.subject.trim() || "Services", lines }));
}

export async function invoiceUnbilled(user: Actor, where: { clientId: string; jobId?: string; visitId?: string; snowEventId?: string }, tx?: Tx) {
  const run = async (t: Tx) => {
    const charges = await t.visitCharge.findMany({
      where: {
        businessId: user.businessId, invoiceLineItemId: null,
        visit: { job: { clientId: where.clientId }, ...(where.jobId ? { jobId: where.jobId } : {}), ...(where.visitId ? { id: where.visitId } : {}), ...(where.snowEventId ? { snowEventId: where.snowEventId } : {}) },
      },
      include: chargeInclude, orderBy: { createdAt: "asc" },
    });
    const jobs = [...new Set(charges.map((c) => c.visit.jobId))];
    const first = charges[0]?.visit;
    return createDraft(t, user, {
      clientId: where.clientId, propertyId: first?.propertyId, jobId: jobs.length === 1 ? jobs[0] : null, snowEventId: where.snowEventId ?? null,
      subject: where.snowEventId && first?.snowEvent ? `Snow clearing · ${first.snowEvent.name}` : jobs.length === 1 ? first!.job.title : "Services",
      lines: chargeLines(charges),
    });
  };
  return tx ? run(tx) : db.$transaction(run);
}

/** Fixed-price job: invoice the job's line items once. */
/** The job's last Done and its "Create invoice" button, one at a time: only one of them bills the price. */
export const lockDone = (tx: Tx, jobId: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`done:${jobId}`}))`;
export async function invoiceFixedJob(user: Actor, jobId: string, outer?: Tx) {
  const run = async (tx: Tx) => {
    const job = await tx.job.findFirstOrThrow({ where: { id: jobId, businessId: user.businessId }, include: { lineItems: { orderBy: { sortOrder: "asc" } } } });
    if (job.billingType !== "FIXED_PRICE") throw new TransitionError("This job is billed per visit");
    await lockDone(tx, jobId); // a crew's last Done at this moment
    if (job.kind === "RECURRING") throw new TransitionError("This job's fixed price is invoiced automatically each month");
    if (await tx.invoice.count({ where: { jobId, status: { not: "VOID" } } })) throw new TransitionError("This job already has an invoice");
    return createDraft(tx, user, {
      clientId: job.clientId, propertyId: job.propertyId, jobId, subject: job.title,
      lines: job.lineItems.map((l) => ({ name: l.name, quantity: Number(l.quantity), unitPriceCents: l.unitPriceCents, totalCents: l.totalCents, jobId })),
    });
  };
  return outer ? run(outer) : db.$transaction(run);
}

/** Fixed-price jobs with every visit over, some work done, and no invoice yet. */
export const fixedToInvoice = (businessId: string) => ({
  businessId, billingType: "FIXED_PRICE", kind: { not: "RECURRING" }, closedAt: null, invoices: { none: { status: { not: "VOID" } } },
  visits: { some: { state: "COMPLETED", isRedo: false }, every: { state: { in: ["COMPLETED", "SKIPPED", "CANCELLED"] } } },
}) satisfies Prisma.JobWhereInput;

/** Billing run: one draft per client for everything unbilled (snow-plan charges grouped per storm), and one per finished fixed-price job. */
export async function billingRun(user: Actor) {
  const groups = await db.visitCharge.findMany({
    where: { businessId: user.businessId, invoiceLineItemId: null },
    select: { visit: { select: { snowEventId: true, job: { select: { clientId: true, kind: true } } } } },
  });
  const keys = new Map<string, { clientId: string; snowEventId?: string }>();
  for (const g of groups) {
    const storm = g.visit.job.kind === "SNOW_PLAN" ? g.visit.snowEventId ?? undefined : undefined;
    keys.set(`${g.visit.job.clientId}:${storm ?? ""}`, { clientId: g.visit.job.clientId, snowEventId: storm });
  }
  let made = 0;
  for (const k of keys.values()) { await invoiceUnbilled(user, k); made++; }
  for (const j of await db.job.findMany({ where: fixedToInvoice(user.businessId), select: { id: true } })) {
    try { await invoiceFixedJob(user, j.id); made++; } catch (e) { if (!(e instanceof TransitionError)) throw e; } // no lines, or invoiced a moment ago
  }
  await invoiceSeasonalInstalments({ businessId: user.businessId }); // sent, not drafts: not part of the count
  return made + await invoiceRecurringPeriods({ businessId: user.businessId });
}

/**
 * Recurring jobs on a fixed price per month: one draft invoice per month that has come due (periodsDue), whatever the
 * visit count. Same guard as seasonal instalments: each invoice carries a unique instalmentKey ("<jobId>:<YYYY-MM>"),
 * so the hourly run and the billing run can both call this and never bill a month twice (a voided month is not
 * re-issued). Closed jobs are skipped; nothing before the job was created is back-billed.
 */
export async function invoiceRecurringPeriods(where: { businessId?: string; id?: string } = {}) {
  const today = todayLocal();
  const jobs = await db.job.findMany({
    where: { ...where, kind: "RECURRING", billingType: "FIXED_PRICE", closedAt: null, totalCents: { gt: 0 } },
    include: { lineItems: { orderBy: { sortOrder: "asc" } } },
  });
  let made = 0;
  for (const job of jobs) {
    const created = todayLocal(job.createdAt), starts = dateOnly(job.recurrenceStartsOn);
    const closed: { from: string; until: string }[] = [];
    let shut = "";
    for (const ev of await db.activityEvent.findMany({ where: { entityType: "Job", entityId: job.id, type: { in: ["job.closed", "job.reopened"] } }, orderBy: { at: "asc" }, select: { type: true, at: true } })) {
      if (ev.type === "job.closed") shut ||= addDays(todayLocal(ev.at), 1);
      else if (shut) { closed.push({ from: shut, until: addDays(todayLocal(ev.at), -1) }); shut = ""; }
    }
    const due = periodsDue({
      startsOn: starts && starts > created ? starts : created, endsOn: dateOnly(job.recurrenceEndsOn), invoiceDay: job.invoiceDay,
      pausedFrom: dateOnly(job.pausedFrom), pausedUntil: dateOnly(job.pausedUntil), closed,
    }, today);
    for (const p of due) {
      const key = periodKey(job.id, p.period);
      if (await db.invoice.count({ where: { businessId: job.businessId, instalmentKey: key } })) continue;
      try {
        await db.$transaction((tx) => createDraft(tx, { id: null, businessId: job.businessId }, {
          clientId: job.clientId, propertyId: job.propertyId, jobId: job.id, subject: `${job.title} · ${periodLabel(p.period)}`, instalmentKey: key,
          // A part month (the job starts or ends in it) is billed for the days it runs.
          lines: job.lineItems.map((l) => (p.days ? { name: `${l.name} (${p.days} of ${p.ofDays} days)`, quantity: 1, unitPriceCents: prorate(l.totalCents, p), totalCents: prorate(l.totalCents, p) }
            : { name: l.name, quantity: Number(l.quantity), unitPriceCents: l.unitPriceCents, totalCents: l.totalCents })).map((l) => ({ ...l, serviceDate: toDbDate(p.dueOn), jobId: job.id })),
        }));
        made++;
      } catch (e) {
        if ((e as { code?: string }).code !== "P2002") throw e; // unique instalmentKey: another run invoiced it first
      }
    }
  }
  return made;
}

type SeasonalPlan = Prisma.JobGetPayload<{ include: { season: true } }>;
/** A seasonal plan's instalments that have come due and have no invoice yet (not even a void one): each makes its own draft. */
async function instalmentsDue(t: Db | Tx, job: SeasonalPlan) {
  const today = todayLocal(), count = job.seasonalInstalments!;
  const schedule = instalmentSchedule(job.seasonalPriceCents!, count, dateOnly(job.seasonalFirstDueOn)!);
  const due: ((tx: Tx) => Promise<{ id: string }>)[] = [];
  for (const i of schedule) {
    const key = instalmentKey(job.id, i.n);
    if (i.dueOn > today || (await t.invoice.count({ where: { businessId: job.businessId, instalmentKey: key } }))) continue;
    const name = `Snow clearing · ${job.season?.name ?? "season"}${count > 1 ? ` (instalment ${i.n} of ${count})` : " (full season)"}`;
    due.push(async (tx) => {
      // The earlier instalments as billed (after the discount the first one took), so their tax adds up to the season's.
      const earlier = await tx.invoice.findMany({ where: { jobId: job.id, status: { not: "VOID" }, instalmentKey: { in: schedule.filter((x) => x.n < i.n).map((x) => instalmentKey(job.id, x.n)) } }, include: { lineItems: true } });
      return createDraft(tx, { id: null, businessId: job.businessId }, {
        clientId: job.clientId, propertyId: job.propertyId, jobId: job.id, subject: name, instalmentKey: key,
        priorNetCents: earlier.reduce((n, e) => n + workNetCents(e.lineItems, e.discountCents), 0),
        lines: [{ name, quantity: 1, unitPriceCents: i.amountCents, totalCents: i.amountCents, serviceDate: toDbDate(i.dueOn), jobId: job.id }],
      });
    });
  }
  return due;
}
const seasonal = { kind: "SNOW_PLAN", snowBillingMode: "SEASONAL", closedAt: null, seasonalPriceCents: { gt: 0 }, seasonalInstalments: { gt: 0 } } as const;

/**
 * Seasonal snow plans: invoice and send every instalment that has come due. Each invoice carries a unique
 * instalmentKey, so the hourly run, the billing run and saving a plan can all call this and never bill one twice
 * (a voided instalment is not re-issued either). Ended plans are skipped: no more instalments after a plan is cancelled.
 */
export async function invoiceSeasonalInstalments(where: { businessId?: string; id?: string } = {}) {
  const jobs = await db.job.findMany({ where: { ...where, ...seasonal, seasonalFirstDueOn: { lte: toDbDate(todayLocal()) } }, include: { season: true } });
  let made = 0;
  for (const job of jobs) {
    for (const draft of await instalmentsDue(db, job)) {
      try {
        await db.$transaction(async (tx) => { await sendInvoice({ id: null, businessId: job.businessId }, (await draft(tx)).id, tx); });
        made++;
      } catch (e) {
        if ((e as { code?: string }).code !== "P2002") throw e; // unique instalmentKey: another run invoiced it first
      }
    }
  }
  if (made) kickOutbox();
  return made;
}

/**
 * A seasonal plan ended and reopened: the instalments that came due meanwhile are made as drafts, not sent, for the
 * owner to check and send (or void). In the reopening's own transaction, so the hourly run finds them invoiced already.
 */
export async function draftMissedInstalments(tx: Tx, jobId: string) {
  const job = await tx.job.findFirst({ where: { id: jobId, ...seasonal, seasonalFirstDueOn: { not: null } }, include: { season: true } });
  const due = job ? await instalmentsDue(tx, job) : [];
  for (const draft of due) await draft(tx);
  return due.length; // how many drafts: said to the owner, who has them to send
}

/**
 * Adds the late fee (Settings) to invoices that have earned one. Once per invoice, claimed with a conditional update so two
 * runs can't both add it. The fee is not taxed (a late-payment charge isn't a taxable supply) and never chases a client
 * who turned invoice follow-ups off, has a refund on the invoice, or whose saved card is still being tried.
 */
export async function applyLateFees() {
  const today = todayLocal();
  let added = 0;
  for (const biz of await db.business.findMany({ select: { id: true, settings: true } })) {
    const s = parseSettings(biz.settings);
    if (!s.lateFee) continue;
    const invs = await db.invoice.findMany({
      where: {
        businessId: biz.id, status: "AWAITING_PAYMENT", kind: "STANDARD", lateFeeAppliedAt: null, dueOn: { lt: toDbDate(today) },
        client: { followUpInvoices: true }, payments: { none: { refundedCents: { gt: 0 } } }, OR: [{ autoPayState: null }, { autoPayState: { notIn: ["SCHEDULED", "RETRYING"] } }],
      },
      include: { client: true, _count: { select: { lineItems: true } } },
    });
    for (const inv of invs) {
      const fee = lateFeeDue({ ...inv, dueOn: dateOnly(inv.dueOn) }, today, s);
      if (fee <= 0) continue;
      await db.$transaction(async (tx) => {
        const claimed = await tx.invoice.updateMany({ where: { id: inv.id, lateFeeAppliedAt: null, status: "AWAITING_PAYMENT" }, data: { lateFeeAppliedAt: new Date(), subtotalCents: { increment: fee }, totalCents: { increment: fee } } });
        if (claimed.count !== 1) return;
        await tx.invoiceLineItem.create({ data: { invoiceId: inv.id, name: "Late fee", description: `Unpaid ${s.lateFeeDays} days past the due date`, quantity: 1, unitPriceCents: fee, totalCents: fee, serviceDate: toDbDate(today), sortOrder: inv._count.lineItems } });
        await logActivity(tx, { businessId: biz.id, type: "invoice.late_fee", entityType: "Invoice", entityId: inv.id, actorType: "SYSTEM", clientId: inv.clientId, data: { cents: fee } });
        for (const to of env.ownerEmails) await enqueue(tx, { businessId: biz.id, template: "owner.notice", to, priority: 5, dedupeKey: `invoice:${inv.id}:late-fee:${to}`, props: { title: `Late fee added to invoice #${inv.number}`, body: `${inv.client.firstName} ${inv.client.lastName}: $${(fee / 100).toFixed(2)} added. Their next reminder shows the new balance.`, path: `/invoices/${inv.id}` } });
        added++;
      });
    }
  }
  if (added) kickOutbox();
  return added;
}

/**
 * A draft becomes a real invoice: issued today, due per its terms. Used by every path that issues one (send, mark sent,
 * invoice-on-Done), so they all agree on two things:
 * - nothing left to pay (a deposit or credit covered it) means it is PAID now, not "awaiting payment" forever;
 * - a client who opted in to auto-pay gets the day their card is charged stamped here (the scheduler does the charging).
 *   Only when the invoice is emailed to them (terms 14.4: "We email the invoice before the charge"): never with
 *   `emailed` false (Mark as sent), no billing address, or one that bounces. Those are paid the usual way.
 *   (The scheduler checks again on the day that the email really went: ops/autopay.ts emailedFirst.)
 */
export async function issueInvoice(t: Tx, invoiceId: string, emailed = true) {
  await lockInvoice(t, invoiceId); // as void, edit and payment do: a void or edit at this moment waits, or is waited for and read
  const inv = await t.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { client: true } });
  if (inv.status !== "DRAFT") return inv;
  const today = todayLocal(), due = dueDate(today, inv.paymentTerms);
  const settled = inv.totalCents - inv.amountPaidCents <= 0;
  const to = emailed && !settled && stripeEnabled() && inv.client.autoPayConsentAt ? (await billingEmailFor(t, inv.client)).trim() : "";
  const s = to && !(await bouncedTo(inv.businessId, to, inv.client)) ? parseSettings((await t.business.findUniqueOrThrow({ where: { id: inv.businessId } })).settings) : null;
  const chargeOn = s && autoPayChargeOn({ kind: inv.kind, issuedOn: today, dueOn: due }, autoPayReady(inv.client, s, true), s.autoPayGraceDays);
  return t.invoice.update({
    where: { id: inv.id },
    data: {
      status: settled ? "PAID" : "AWAITING_PAYMENT", paidAt: settled ? new Date() : null, issuedOn: toDbDate(today), dueOn: toDbDate(due), sentAt: new Date(),
      ...(chargeOn ? { autoPayState: "SCHEDULED" as const, autoPayOn: toDbDate(chargeOn) } : {}),
    },
  });
}

export async function sendInvoice(user: Actor, invoiceId: string, tx?: Tx) {
  const run = async (t: Tx) => {
    await lockInvoice(t, invoiceId); // so a void at the same moment can't land between this check and the email
    const inv = await t.invoice.findFirstOrThrow({ where: { id: invoiceId, businessId: user.businessId }, include: { client: true } });
    if (inv.status === "VOID" || inv.status === "BAD_DEBT") throw new TransitionError("Void invoices can't be sent");
    if (inv.status === "DRAFT") await issueInvoice(t, inv.id);
    const to = await billingEmailFor(t, inv.client);
    if (user.id && !to.trim()) throw new TransitionError(`${inv.client.firstName} has no email address. Add one first${inv.status === "DRAFT" ? ", or mark the invoice sent" : ""}.`);
    // The "all done" email for this work is still waiting to go to the same address: it shows the charges and the pay button,
    // so nothing more goes by itself. A person pressing Send wants the invoice out: it goes as well.
    const waiting = await t.emailMessage.findMany({ where: { businessId: user.businessId, template: "visit.done", status: "QUEUED", to, entityId: { in: (await visitsFor(t, inv.id)).filter((v) => v.state === "COMPLETED").map((v) => v.id) } } });
    for (const m of waiting) {
      const p = m.props as DoneProps;
      if (p.invoiceId === inv.id) {
        if (!user.id) return;
        if (p.auto) await t.emailMessage.updateMany({ where: { id: m.id, status: "QUEUED" }, data: { props: { ...p, auto: false } } }); // sent by a person: a reopen doesn't take it back
        continue;
      }
      const v = p.invoiceId ? null : await t.visit.findUnique({ where: { id: p.visitId }, select: { id: true, jobId: true, isRedo: true } });
      if (!v || (await visitInvoice(t, user.businessId, v))?.id !== inv.id) continue;
      // It carries nothing yet: it takes this one. Gone out or taken by another meanwhile = this invoice goes out on its own.
      if ((await t.emailMessage.updateMany({ where: { id: m.id, status: "QUEUED", props: { equals: m.props! } }, data: { props: { ...p, invoiceId: inv.id }, priority: Math.min(m.priority, 3) } })).count && !user.id) return; // an invoice's priority
    }
    if (await queuedRecently(t, { businessId: user.businessId, template: "invoice.sent", entityId: inv.id, to })) return; // a double click
    await enqueue(t, {
      businessId: user.businessId, template: "invoice.sent", to, replyTo: env.helpEmail, priority: 3, props: { invoiceId: inv.id },
      dedupeKey: `invoice:${inv.id}:sent:${to}:${Math.floor(Date.now() / 60_000)}`, clientId: inv.clientId, entityType: "Invoice", entityId: inv.id,
    });
    await logActivity(t, { businessId: user.businessId, type: "invoice.sent", entityType: "Invoice", entityId: inv.id, actorType: user.id ? "USER" : "SYSTEM", actorUserId: user.id ?? undefined, clientId: inv.clientId, jobId: inv.jobId ?? undefined });
  };
  if (tx) return run(tx);
  await db.$transaction(run);
  kickOutbox();
}

/** Mark a draft as issued without emailing it (handed over in person). No email, so no automatic charge either. */
export async function markSent(user: Actor, invoiceId: string) {
  const inv = await db.invoice.findFirstOrThrow({ where: { id: invoiceId, businessId: user.businessId } });
  if (inv.status !== "DRAFT") return;
  await db.$transaction((tx) => issueInvoice(tx, inv.id, false));
}

/** Re-derive paid amount and status after a payment or refund changes. */
// A transaction is required: the invoice lock recompute takes only protects anything inside one.
export const recomputeInvoice = (invoiceId: string, tx: Tx) => recompute(tx, invoiceId);

async function recompute(tx: Db, invoiceId: string) {
  await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${invoiceId} FOR UPDATE`;
  const inv = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  const agg = await tx.payment.aggregate({ where: { invoiceId }, _sum: { amountCents: true, refundedCents: true } });
  const paid = (agg._sum.amountCents ?? 0) - (agg._sum.refundedCents ?? 0);
  const status = statusAfterPayments(inv.status, inv.totalCents, paid);
  const today = todayLocal();
  return tx.invoice.update({
    where: { id: invoiceId },
    data: {
      amountPaidCents: paid, status, paidAt: status === "PAID" ? inv.paidAt ?? new Date() : null,
      // A draft paid at the door becomes a real, issued invoice.
      ...(inv.status === "DRAFT" && status === "PAID" ? { issuedOn: toDbDate(today), dueOn: toDbDate(today) } : {}),
    },
  });
}

export async function recordPayment(user: Actor, input: {
  invoiceId: string; method: PaymentMethod; amountCents: number; reference?: string; note?: string;
  stripePaymentIntentId?: string; stripeCheckoutSessionId?: string; feeCents?: number; unmatchedPaymentId?: string; receivedAt?: Date; tipCents?: number;
}, outerTx?: Tx) {
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) throw new TransitionError("Enter an amount");
  const run = async (tx: Tx) => {
    // Locked first (as settleRefund does): two payments landing at once (the Tap to Pay app and its webhook, or two
    // different payments) each wait their turn, so the second sees the first's payment and balance. A job invoice
    // bringing this deposit down at the same moment either finishes first, and this payment sees what is left (the
    // extra becomes credit), or waits and finds the deposit changed.
    await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${input.invoiceId} FOR UPDATE`;
    const inv = await tx.invoice.findFirstOrThrow({ where: { id: input.invoiceId, businessId: user.businessId } });
    if (inv.status === "VOID") throw new TransitionError("This invoice is void");
    if (input.stripePaymentIntentId && await tx.payment.findUnique({ where: { stripePaymentIntentId: input.stripePaymentIntentId } })) return null; // webhook replay
    // More than is owed (two payments crossing, an e-Transfer for the wrong amount): the invoice takes its balance and
    // the rest is kept as account credit, linked to this payment. The owner's own form asks first (recordPaymentKeepingExtra).
    const { appliedCents, creditCents } = splitOverpayment(inv.totalCents - inv.amountPaidCents, input.amountCents);
    let extraCents = creditCents;
    // An e-Transfer that is over by exactly the tip they picked is the tip, not an overpayment.
    let tip = input.tipCents ?? 0;
    if (!tip && input.method === "ETRANSFER" && extraCents > 0 && appliedCents > 0 && etransferTips(inv, parseSettings((await tx.business.findUniqueOrThrow({ where: { id: inv.businessId } })).settings).tipsEnabled).includes(extraCents)) {
      tip = extraCents;
      extraCents = 0;
    }
    // A deposit already credited (part-paid, before the rule that credits only closed deposits): what comes in now is
    // that deposit's leftover credit, which the next invoice takes off and a refund takes back (takeBackDeposit).
    if (inv.kind === "DEPOSIT" && inv.appliedToInvoiceId && appliedCents > 0) await tx.clientCredit.create({ data: { businessId: user.businessId, clientId: inv.clientId, amountCents: appliedCents, reason: `Rest of deposit (invoice #${inv.number})` } });
    const p = await tx.payment.create({
      data: {
        businessId: user.businessId, clientId: inv.clientId, invoiceId: inv.id, method: input.method, amountCents: appliedCents,
        reference: input.reference || null, note: input.note || null, stripePaymentIntentId: input.stripePaymentIntentId,
        stripeCheckoutSessionId: input.stripeCheckoutSessionId, feeCents: input.feeCents, tipCents: tip || null, recordedById: user.id ?? undefined,
        unmatchedPaymentId: input.unmatchedPaymentId, ...(input.receivedAt ? { receivedAt: input.receivedAt } : {}),
      },
    });
    if (extraCents > 0) {
      const reason = `Credit from overpayment on invoice #${inv.number}`;
      await tx.clientCredit.create({ data: { businessId: user.businessId, clientId: inv.clientId, amountCents: extraCents, reason, paymentId: p.id } });
      await logActivity(tx, { businessId: user.businessId, type: "payment.credit_added", entityType: "Client", entityId: inv.clientId, actorType: user.id ? "USER" : "SYSTEM", actorUserId: user.id ?? undefined, clientId: inv.clientId, data: { amountCents: extraCents, reason } });
      for (const to of env.ownerEmails) await enqueue(tx, { businessId: user.businessId, template: "owner.notice", to, priority: 4, dedupeKey: `payment:${p.id}:overpaid:${to}`, props: { title: `Invoice #${inv.number} was overpaid`, body: `$${(extraCents / 100).toFixed(2)} more than it owed came in. It is saved as account credit and comes off their next invoice; refund it instead if you prefer.`, path: `/invoices/${inv.id}` } });
    }
    await shareTip(tx, p);
    await recompute(tx, inv.id);
    await qualifyReferral(tx, inv.clientId);
    const client = await tx.client.findUniqueOrThrow({ where: { id: inv.clientId } });
    await enqueue(tx, {
      businessId: user.businessId, template: "payment.receipt", to: await billingEmailFor(tx, client), replyTo: env.helpEmail, priority: 2, props: { paymentId: p.id },
      dedupeKey: `payment:${p.id}:receipt`, clientId: client.id, entityType: "Payment", entityId: p.id,
    });
    if (input.method === "CARD") {
      for (const to of env.ownerEmails) {
        await enqueue(tx, { businessId: user.businessId, template: "owner.payment_received", to, priority: 4, props: { paymentId: p.id }, dedupeKey: `payment:${p.id}:owner:${to}`, entityType: "Payment", entityId: p.id });
      }
    }
    await logActivity(tx, {
      businessId: user.businessId, type: "payment.received", entityType: "Invoice", entityId: inv.id, actorType: user.id ? "USER" : "SYSTEM",
      actorUserId: user.id ?? undefined, clientId: inv.clientId, jobId: inv.jobId ?? undefined, data: { method: input.method, amountCents: appliedCents },
    });
    return p;
  };
  if (outerTx) return run(outerTx);
  const result = await db.$transaction(run);
  kickOutbox();
  return result;
}

/** Undo a manually recorded payment (typo, cheque bounced). Card payments are refunded in Stripe instead. */
export async function deletePayment(user: Actor, paymentId: string) {
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${paymentId} FOR UPDATE`; // as a refund does: one of them waits for the other
    const p = await tx.payment.findFirstOrThrow({ where: { id: paymentId, businessId: user.businessId } });
    if (p.method === "CARD") throw new TransitionError("Card payments can't be removed. Refund it instead.");
    const held = p.amountCents - p.refundedCents;
    if (await takeBackDeposit(tx, p.invoiceId, held, false)) throw new TransitionError(DEPOSIT_SPENT); // locks the job invoice, then the deposit
    // An overpayment's extra went to account credit: it leaves with the payment, unless it has been spent. Its invoice,
    // then its credit rows are locked, so it can't be spent between this check and the delete.
    await lockInvoice(tx, p.invoiceId);
    await tx.$queryRaw`SELECT id FROM "ClientCredit" WHERE "paymentId" = ${p.id} ORDER BY id FOR UPDATE`;
    const extra = await tx.clientCredit.findMany({ where: { paymentId: p.id } });
    if (extra.some((c) => c.appliedToInvoiceId)) throw new TransitionError("The extra from this payment was already used as credit on another invoice. Refund it instead.");
    if ((await tx.clientCredit.deleteMany({ where: { id: { in: extra.map((c) => c.id) }, appliedToInvoiceId: null } })).count !== extra.length) throw new TransitionError(CREDIT_CHANGED);
    await tx.payment.delete({ where: { id: p.id } });
    await takeBackDeposit(tx, p.invoiceId, held, true); // a deposit taken off the job invoice: that invoice asks for it again
    await recompute(tx, p.invoiceId);
    await unqualifyReferral(tx, p.clientId);
    await logActivity(tx, { businessId: user.businessId, type: "payment.deleted", entityType: "Invoice", entityId: p.invoiceId, actorType: "USER", actorUserId: user.id ?? undefined, clientId: p.clientId, data: { amountCents: p.amountCents } });
  });
}

/** Void: charges go back to unbilled so they can be invoiced again. */
export async function voidInvoice(user: Actor, invoiceId: string, reason: string, outer?: Tx) {
  const run = async (tx: Tx) => {
    await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${invoiceId} FOR UPDATE`; // same lock order as an edit or a payment
    const inv = await tx.invoice.findFirstOrThrow({ where: { id: invoiceId, businessId: user.businessId }, include: { payments: true } });
    if (inv.payments.some((p) => p.refundedCents < p.amountCents)) throw new TransitionError("Remove or refund its payments first"); // fully refunded payments hold no money
    await tx.visitCharge.updateMany({ where: { invoiceLineItem: { invoiceId } }, data: { invoiceLineItemId: null } });
    // Deposits and account credits this invoice used up go back to unused, so the re-issued invoice gets them again.
    const negatives = await tx.invoiceLineItem.findMany({ where: { invoiceId, totalCents: { lt: 0 } } });
    for (const d of await tx.invoice.findMany({ where: { kind: "DEPOSIT", appliedToInvoiceId: invoiceId } })) {
      // An unpaid deposit this invoice closed (it billed the job in full) is payable again.
      if (d.status === "VOID") { await tx.invoice.update({ where: { id: d.id }, data: { status: "AWAITING_PAYMENT", voidedAt: null, voidReason: null, appliedToInvoiceId: null } }); continue; }
      const used = -(negatives.find((l) => l.name === `Less deposit (invoice #${d.number})`)?.totalCents ?? -d.amountPaidCents);
      if (used >= d.amountPaidCents) await tx.invoice.update({ where: { id: d.id }, data: { appliedToInvoiceId: null } });
      else if (used > 0) await tx.clientCredit.create({ data: { businessId: user.businessId, clientId: inv.clientId, amountCents: used, reason: `Deposit returned (void invoice #${inv.number})` } });
    }
    const credits = await tx.clientCredit.findMany({ where: { appliedToInvoiceId: invoiceId } });
    await tx.clientCredit.updateMany({ where: { appliedToInvoiceId: invoiceId }, data: { appliedToInvoiceId: null } });
    const refIds = credits.flatMap((c) => (c.referralId ? [c.referralId] : []));
    if (refIds.length) await tx.referral.updateMany({ where: { id: { in: refIds }, status: "REWARDED", NOT: { id: { in: await stillUsed(tx, refIds) } } }, data: { status: "QUALIFIED" } });
    await tx.invoice.update({ where: { id: invoiceId }, data: { status: "VOID", voidedAt: new Date(), voidReason: reason || null } });
    await logActivity(tx, { businessId: user.businessId, type: "invoice.voided", entityType: "Invoice", entityId: invoiceId, actorType: user.id ? "USER" : "SYSTEM", actorUserId: user.id ?? undefined, clientId: inv.clientId });
  };
  return outer ? run(outer) : db.$transaction(run);
}

export type DraftLineIn = { id?: string; name: string; description?: string; quantity: number; unitPriceCents: number; serviceDate?: Date | null };
/**
 * Edit a draft: lines, discount, terms, message. Sent invoices stay locked (void and re-issue).
 * A removed line releases its visit charge, exactly as void does, so a later invoice picks it up. A kept line may be
 * re-priced: only the invoice line changes, the charge keeps its own amount and stays linked (still billed, never twice).
 * Credit lines (deposits, account credits) are not touched.
 */
export async function updateDraftInvoice(user: Actor & { id: string }, invoiceId: string, input: { lines: DraftLineIn[]; discountCents: number; paymentTerms: PaymentTerms; message: string }) {
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${invoiceId} FOR UPDATE`; // two saves of one draft at once: one waits
    const inv = await tx.invoice.findFirstOrThrow({ where: { id: invoiceId, businessId: user.businessId }, include: { lineItems: { orderBy: { sortOrder: "asc" } } } });
    const locked = new TransitionError("Only draft invoices can be edited. Void a sent invoice and re-issue it.");
    if (inv.status !== "DRAFT" || inv.kind !== "STANDARD") throw locked;
    const depositLine = (l: { name: string; totalCents: number }) => isCreditLine(l) && l.name.startsWith("Less deposit");
    let credits = inv.lineItems.filter(isCreditLine);
    const editable = inv.lineItems.filter((l) => !isCreditLine(l));
    const lines = input.lines.filter((l) => l.name.trim()).map((l) => ({ ...l, name: l.name.trim().slice(0, 200), totalCents: lineTotal(l.quantity, l.unitPriceCents) }));
    const ids = lines.flatMap((l) => (l.id ? [l.id] : []));
    if (new Set(ids).size !== ids.length || ids.some((id) => !editable.some((e) => e.id === id))) throw new TransitionError("This invoice changed. Refresh and try again.");
    const biz = await tx.business.findUniqueOrThrow({ where: { id: user.businessId } });
    // The deposit rule, as for a new invoice (createDraft): edited lines that take the job past its price close its
    // deposit, and a closed one not used yet comes off here. ponytail: an edit that brings the lines back under the price
    // leaves a deposit this draft already closed closed; void the draft and re-create it to have the deposit asked again.
    const jobOf = (l: { id?: string }) => (l.id ? editable.find((e) => e.id === l.id)!.jobId : inv.jobId);
    const jobIds = [...new Set([inv.jobId, ...lines.map(jobOf)].filter((x): x is string => !!x))];
    const accountLines = credits.filter((l) => !depositLine(l));
    const usedHere = accountLines.length ? await tx.clientCredit.findMany({ where: { appliedToInvoiceId: inv.id } }) : [];
    if (accountLines.length && usedHere.reduce((n, c) => n + c.amountCents, 0) === -accountLines.reduce((n, l) => n + l.totalCents, 0)) {
      await tx.clientCredit.updateMany({ where: { appliedToInvoiceId: inv.id }, data: { appliedToInvoiceId: null } });
      // ponytail: released rows are not merged back into one, so repeated edits leave several small rows of the same
      // credit. Totals are always right; merging safely would need the client's open rows locked.
      const refIds = usedHere.flatMap((c) => (c.referralId ? [c.referralId] : []));
      if (refIds.length) await tx.referral.updateMany({ where: { id: { in: refIds }, status: "REWARDED", NOT: { id: { in: await stillUsed(tx, refIds) } } }, data: { status: "QUALIFIED" } });
      await tx.invoiceLineItem.deleteMany({ where: { id: { in: accountLines.map((l) => l.id) } } });
      credits = credits.filter(depositLine);
    }
    const plan = await depositPlan(tx, jobIds, lines.map((l) => ({ jobId: jobOf(l), totalCents: l.totalCents })), inv.id);
    const held = -credits.reduce((n, c) => n + c.totalCents, 0);
    const before = Math.max(0, invoiceTotals(lines.map((l) => l.totalCents), input.discountCents, biz).totalCents - held);
    const fresh = depositCredit(before, plan.deposits.map((d) => ({ id: d.id, paidCents: d.amountPaidCents })));
    const freshCents = fresh.reduce((n, c) => n + c.cents, 0);
    // Then the client's open account credit, as for a new invoice: an edit up must not ask for money they already have here.
    const picked = await pickCredits(tx, inv.clientId, Math.max(0, before - freshCents - inv.amountPaidCents));
    const creditCents = held + freshCents + picked.cents;
    const problem = draftEditProblem(lines.map((l) => l.totalCents), creditCents, input.discountCents, inv.amountPaidCents, biz);
    if (problem) throw new TransitionError(problem, problem.startsWith("The discount") ? "discount" : "lineName:0");
    const totals = invoiceTotalsWithCredits(lines.map((l) => l.totalCents), creditCents, input.discountCents, biz);
    // Checked again in the write, so an invoice sent a moment ago can't be changed under the client.
    const res = await tx.invoice.updateMany({
      where: { id: inv.id, status: "DRAFT", kind: "STANDARD" },
      data: { paymentTerms: input.paymentTerms, message: input.message || null, discountCents: input.discountCents, subtotalCents: totals.subtotalCents, taxCents: totals.taxCents, totalCents: totals.totalCents },
    });
    if (res.count !== 1) throw locked;
    const gone = editable.filter((e) => !ids.includes(e.id)).map((e) => e.id);
    await tx.visitCharge.updateMany({ where: { invoiceLineItemId: { in: gone } }, data: { invoiceLineItemId: null } });
    await tx.invoiceLineItem.deleteMany({ where: { id: { in: gone } } });
    for (const [i, l] of lines.entries()) {
      const data = { name: l.name, description: l.description || null, quantity: l.quantity, unitPriceCents: l.unitPriceCents, totalCents: l.totalCents, serviceDate: l.serviceDate ?? null, sortOrder: i };
      if (l.id) await tx.invoiceLineItem.update({ where: { id: l.id }, data });
      else await tx.invoiceLineItem.create({ data: { ...data, invoiceId: inv.id, jobId: inv.jobId } });
    }
    for (const [i, c] of credits.entries()) await tx.invoiceLineItem.update({ where: { id: c.id }, data: { sortOrder: lines.length + i } });
    for (const [i, c] of fresh.entries()) await tx.invoiceLineItem.create({ data: { ...lessDeposit(plan.deposits.find((d) => d.id === c.id)!, c.cents), invoiceId: inv.id, sortOrder: lines.length + credits.length + i } });
    for (const [i, l] of picked.lines.entries()) await tx.invoiceLineItem.create({ data: { ...l, invoiceId: inv.id, sortOrder: lines.length + credits.length + fresh.length + i } });
    await claimDeposits(tx, plan, fresh, inv);
    await claimCredits(tx, user.businessId, inv.clientId, picked, inv.id);
    if (inv.amountPaidCents) await recompute(tx, inv.id); // a part-paid draft whose new total is covered becomes paid
    const changes = [
      ...lineChanges(editable, lines), ...change("Discount", cad(inv.discountCents), cad(input.discountCents)), ...change("Total", cad(inv.totalCents), cad(totals.totalCents)),
      ...change("Terms", TERMS_LABEL[inv.paymentTerms], TERMS_LABEL[input.paymentTerms]), ...change("Message", inv.message, input.message || null),
    ];
    if (changes.length) await logActivity(tx, { businessId: user.businessId, type: "invoice.edited", entityType: "Invoice", entityId: inv.id, actorType: "USER", actorUserId: user.id, clientId: inv.clientId, jobId: inv.jobId ?? undefined, data: { changes } });
  });
}

export async function setBadDebt(user: Actor, invoiceId: string, bad: boolean) {
  await db.$transaction(async (tx) => {
    await lockInvoice(tx, invoiceId); // a payment landing at this moment (webhook, auto-pay, e-Transfer match) waits, or is waited for and read
    const inv = await tx.invoice.findFirstOrThrow({ where: { id: invoiceId, businessId: user.businessId } });
    if (bad && inv.kind === "DEPOSIT") throw new TransitionError("A deposit can't be written off. It closes when the job is invoiced. If the work isn't going ahead, refund any payment on it, then void it.");
    if (bad && inv.status !== "AWAITING_PAYMENT") throw new TransitionError("Only unpaid invoices can be written off");
    if (!bad && inv.status !== "BAD_DEBT") return;
    const res = await tx.invoice.updateMany({ where: { id: invoiceId, status: inv.status }, data: bad ? { status: "BAD_DEBT", badDebtAt: new Date() } : { status: "AWAITING_PAYMENT", badDebtAt: null } });
    if (res.count !== 1) throw new TransitionError("This invoice changed. Refresh and try again.");
    await logActivity(tx, { businessId: user.businessId, type: bad ? "invoice.written_off" : "invoice.write_off_undone", entityType: "Invoice", entityId: inv.id, actorType: "USER", actorUserId: user.id ?? undefined, clientId: inv.clientId, jobId: inv.jobId ?? undefined });
    if (!bad) await recompute(tx, invoiceId); // paid in full while written off: undoing the write-off shows it paid
  });
}

/**
 * A hand-made invoice with no job can be matched to one, and one matched by hand (`byHand`: linkedByHand) moved to another
 * or unlinked (see linkInvoiceToJob). One that bills visits already says which jobs; one made for its job stays with it.
 */
export const invoiceLinkable = (inv: { jobId: string | null; kind: string; status: string; lineItems: { jobId: string | null; visitId: string | null }[] }, byHand: boolean) =>
  (!inv.jobId || byHand) && inv.kind === "STANDARD" && inv.status !== "VOID" && inv.lineItems.every((l) => !l.visitId && (!l.jobId || l.jobId === inv.jobId));
/** Was this invoice matched to a job by hand (linkInvoiceToJob)? */
export const linkedByHand = async (tx: Db, invoiceId: string) => (await tx.activityEvent.count({ where: { entityType: "Invoice", entityId: invoiceId, type: "invoice.linked" } })) > 0;

/** Match a custom invoice to one of its client's jobs, move it to another, or unlink it (null). Only the link changes: no line, total or payment. */
export async function linkInvoiceToJob(user: Actor, invoiceId: string, jobId: string | null) {
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${invoiceId} FOR NO KEY UPDATE`; // two tabs: the second sees the first
    const inv = await tx.invoice.findFirstOrThrow({ where: { id: invoiceId, businessId: user.businessId }, include: { lineItems: true } });
    if (!invoiceLinkable(inv, await linkedByHand(tx, inv.id))) throw new TransitionError(inv.jobId ? "This invoice was made for its job: it can't be moved to another" : "Only an invoice made by hand, with no job, can be linked to one");
    if (inv.jobId === jobId) return;
    if (jobId && !(await tx.job.findFirst({ where: { id: jobId, clientId: inv.clientId, businessId: user.businessId } }))) throw new TransitionError("That job isn't this client's", "jobId");
    await tx.invoice.update({ where: { id: inv.id }, data: { jobId } });
    await tx.invoiceLineItem.updateMany({ where: { invoiceId: inv.id }, data: { jobId } }); // every line is the invoice's job's, or no job's (invoiceLinkable)
    await logActivity(tx, { businessId: user.businessId, type: jobId ? "invoice.linked" : "invoice.unlinked", entityType: "Invoice", entityId: inv.id, actorType: "USER", actorUserId: user.id ?? undefined, clientId: inv.clientId, jobId: jobId ?? inv.jobId ?? undefined, data: inv.jobId ? { from: inv.jobId } : {} });
  });
}

/**
 * What has been refunded that came off this invoice: its own payments' refunds, and the part of a deposit's refunds
 * that was put back on its "Less deposit" line (takeBackDeposit logs it). The part taken from the deposit's leftover
 * credit never re-opened this invoice, so it isn't counted. ponytail: deposit refunds from before that log aren't counted.
 */
async function refundedFor(tx: Db, invoiceId: string) {
  const [own, back] = await Promise.all([
    tx.payment.aggregate({ where: { invoiceId }, _sum: { refundedCents: true } }),
    tx.activityEvent.findMany({ where: { type: "invoice.deposit_refunded", entityType: "Invoice", entityId: invoiceId }, select: { data: true } }),
  ]);
  return (own._sum.refundedCents ?? 0) + back.reduce((n, e) => n + (Number((e.data as { cents?: number } | null)?.cents) || 0), 0);
}

/** How much a refund left owing on this invoice that "the client doesn't owe it" (settleRefund) would take off. 0 = none. */
export async function refundToSettle(invoiceId: string, tx: Db = db) {
  const inv = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { lineItems: { where: { name: REFUND_KEPT_LINE } } } });
  return refundSettleCents({ ...inv, refundedCents: await refundedFor(tx, inv.id), settledCents: -inv.lineItems.reduce((n, l) => n + l.totalCents, 0) });
}

/**
 * A refund re-opened this invoice, but the client doesn't owe that money back (goodwill, a price correction): a
 * "Refunded, not owed" line takes it off, so the invoice is paid again and leaves receivables. It counts against the
 * job's revenue (it carries the job). ponytail: GST on the reduction is not credited back (not GST-registered today).
 */
export async function settleRefund(user: Actor & { id: string }, invoiceId: string) {
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${invoiceId} FOR UPDATE`;
    const inv = await tx.invoice.findFirstOrThrow({ where: { id: invoiceId, businessId: user.businessId }, include: { _count: { select: { lineItems: true } } } });
    const cents = await refundToSettle(inv.id, tx);
    if (cents <= 0) throw new TransitionError("Nothing refunded is still owing on this invoice");
    await tx.invoiceLineItem.create({ data: { invoiceId: inv.id, name: REFUND_KEPT_LINE, quantity: 1, unitPriceCents: -cents, totalCents: -cents, jobId: inv.jobId, serviceDate: toDbDate(todayLocal()), sortOrder: inv._count.lineItems } });
    await tx.invoice.update({ where: { id: inv.id }, data: { subtotalCents: { decrement: cents }, totalCents: { decrement: cents } } });
    await recompute(tx, inv.id);
    await logActivity(tx, { businessId: user.businessId, type: "invoice.refund_settled", entityType: "Invoice", entityId: inv.id, actorType: "USER", actorUserId: user.id, clientId: inv.clientId, jobId: inv.jobId ?? undefined, data: { cents } });
  });
}

/**
 * A deposit already taken off a job invoice is refunded (or its payment removed): that money comes back out of the
 * deposit's unused remainder first, then out of the job invoice's "Less deposit" line, which then asks for it again
 * (depositRefundSplit). The deposit invoice comes down by the same amount, so it stays paid instead of asking too.
 * `apply` false only checks: returns what could not be placed (spent on another invoice), which the caller refuses.
 */
export const DEPOSIT_SPENT = "Part of this deposit was already used as credit on another of the client's invoices. Void that invoice first, then try again.";
export async function takeBackDeposit(tx: Tx, invoiceId: string, cents: number, apply: boolean, refund = false) {
  const first = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  if (first.kind !== "DEPOSIT" || !first.appliedToInvoiceId || cents <= 0) return 0;
  // The job invoice, then the deposit, then the credit rows below (the order an edit or a void takes them), each read
  // under its lock: none of them can change, or be used on another invoice, until this transaction ends.
  await lockInvoice(tx, first.appliedToInvoiceId);
  await lockInvoice(tx, first.id);
  const dep = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  if (dep.appliedToInvoiceId !== first.appliedToInvoiceId) throw new TransitionError("This deposit changed. Refresh and try again.");
  const target = await tx.invoice.findUniqueOrThrow({ where: { id: first.appliedToInvoiceId } });
  const used = await tx.invoiceLineItem.findFirst({ where: { invoiceId: target.id, name: `Less deposit (invoice #${dep.number})` } });
  const line = target.status === "VOID" ? null : used;
  const reasons = [`Rest of deposit (invoice #${dep.number})`, `Deposit returned (void invoice #${target.number})`];
  await tx.$queryRaw`SELECT id FROM "ClientCredit" WHERE "clientId" = ${dep.clientId} AND "appliedToInvoiceId" IS NULL AND reason = ANY(${reasons}) ORDER BY id FOR UPDATE`;
  const rest = (await tx.clientCredit.findMany({ where: { clientId: dep.clientId, appliedToInvoiceId: null, reason: `Rest of deposit (invoice #${dep.number})` }, orderBy: { createdAt: "asc" } })).map((c) => ({ ...c, full: c.amountCents }));
  // Voiding that invoice turned the part it used back into "Deposit returned" credit (voidInvoice): that is this
  // deposit's remainder too, up to what the void invoice's line took. ponytail: two deposits on one voided invoice share
  // the reason, so one deposit's refund can take the other's returned credit (the client's total stays right).
  if (target.status === "VOID" && used) {
    let cap = -used.totalCents;
    for (const c of await tx.clientCredit.findMany({ where: { clientId: dep.clientId, appliedToInvoiceId: null, reason: `Deposit returned (void invoice #${target.number})` }, orderBy: { createdAt: "asc" } })) {
      if (cap <= 0) break;
      rest.push({ ...c, amountCents: Math.min(c.amountCents, cap), full: c.amountCents });
      cap -= c.amountCents;
    }
  }
  const split = depositRefundSplit(cents, rest.reduce((n, c) => n + c.amountCents, 0), line ? -line.totalCents : 0);
  if (!apply) return split.unplaced;
  let left = split.fromRest;
  for (const c of rest) {
    const take = Math.min(left, c.amountCents);
    if (take <= 0) break;
    // Still unused and as read (always, under the lock above; checked so a credit on an invoice is never taken back).
    const where = { id: c.id, appliedToInvoiceId: null, amountCents: c.full };
    const res = take === c.full ? await tx.clientCredit.deleteMany({ where }) : await tx.clientCredit.updateMany({ where, data: { amountCents: { decrement: take } } });
    if (res.count !== 1) throw new TransitionError(CREDIT_CHANGED);
    left -= take;
  }
  if (line && split.fromLine > 0) {
    await tx.invoiceLineItem.update({ where: { id: line.id }, data: { unitPriceCents: { increment: split.fromLine }, totalCents: { increment: split.fromLine } } });
    await tx.invoice.update({ where: { id: target.id }, data: { subtotalCents: { increment: split.fromLine }, totalCents: { increment: split.fromLine } } });
    await recompute(tx, target.id);
    // What a refund re-opened on that invoice, for "Settle, not owed" (refundedFor). A removed payment isn't a refund.
    if (refund) await logActivity(tx, { businessId: dep.businessId, type: "invoice.deposit_refunded", entityType: "Invoice", entityId: target.id, actorType: "SYSTEM", clientId: dep.clientId, jobId: target.jobId ?? undefined, data: { cents: split.fromLine, depositId: dep.id } });
  }
  const back = split.fromRest + split.fromLine;
  if (back > 0) {
    await tx.invoice.update({ where: { id: dep.id }, data: { subtotalCents: { decrement: back }, totalCents: { decrement: back } } });
    await tx.invoiceLineItem.updateMany({ where: { invoiceId: dep.id }, data: { unitPriceCents: { decrement: back }, totalCents: { decrement: back } } });
  }
  return split.unplaced;
}

/** When a client approves a quote with a deposit: a deposit invoice they can pay right away (own ETC- ref for Interac matching). */
export async function createDepositInvoice(tx: Tx, quoteId: string) {
  const q = await tx.quote.findUniqueOrThrow({ where: { id: quoteId } });
  const cents = depositCents(q.totalCents, q.depositType, q.depositValue);
  if (cents <= 0 || (await tx.invoice.count({ where: { kind: "DEPOSIT", quoteId } }))) return null;
  const biz = await tx.business.findUniqueOrThrow({ where: { id: q.businessId } });
  const number = await nextNumber(tx, q.businessId, "INVOICE");
  const today = todayLocal();
  const inv = await tx.invoice.create({
    data: {
      businessId: q.businessId, number, clientId: q.clientId, propertyId: q.propertyId, kind: "DEPOSIT", quoteId, subject: `Deposit for quote #${q.number}`,
      paymentTerms: "DUE_ON_RECEIPT", etransferRef: etransferRef(number), status: "AWAITING_PAYMENT", issuedOn: toDbDate(today), dueOn: toDbDate(today), sentAt: new Date(),
      subtotalCents: cents, taxCents: 0, totalCents: cents, allowPartial: false,
      lineItems: { create: [{ name: `Deposit for quote #${q.number}${q.title ? ` (${q.title})` : ""}`, quantity: 1, unitPriceCents: cents, totalCents: cents, sortOrder: 0 }] },
    },
  });
  void biz;
  await logActivity(tx, { businessId: q.businessId, type: "invoice.created", entityType: "Invoice", entityId: inv.id, actorType: "SYSTEM", clientId: q.clientId, data: { deposit: true } });
  return inv;
}
