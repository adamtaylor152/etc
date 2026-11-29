// Refunds: from the invoice page (card -> Stripe, cash / e-Transfer -> recorded only) and from Stripe's charge.refunded
// webhook (a refund made in the Stripe dashboard). Both lock the payment rows first, so the webhook for a refund we
// just issued waits for our commit and then finds nothing left to apply.
import type { Payment } from "@/generated/prisma/client";
import { paymentStatusAfterRefund, refundIdempotencyKey, refundProblem, refundRoute } from "../billing/adjustments";
import { db, type Db, type Tx } from "../db";
import { enqueue, kickOutbox } from "../email/outbox";
import { env } from "../env";
import { logActivity } from "../records";
import { reshareTip } from "./tips";
import { TransitionError } from "../status/visit";
import { splitRefund, stripeEnabled } from "../stripe";
import { refundCharge, type Refunder } from "../stripe-refunds";
import { DEPOSIT_SPENT, billingEmailFor, recomputeInvoice, takeBackDeposit } from "./invoices";
import { unqualifyReferral } from "./marketing";

const lock = (tx: Tx, ids: string[]) => tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ANY(${ids}) FOR UPDATE`;

/** Take `cents` back off a payment: paid amount and status re-derived (a refund re-opens a paid invoice), logged, client emailed. */
async function applyRefund(tx: Tx, p: Payment, cents: number, by: { userId?: string; via: "stripe" | "manual" | "stripe-dashboard"; reason?: string }) {
  const refundedCents = p.refundedCents + cents;
  await tx.payment.update({ where: { id: p.id }, data: { refundedCents, status: paymentStatusAfterRefund({ amountCents: p.amountCents, refundedCents }) } });
  // A deposit already taken off the job invoice: that invoice asks for the refunded part again (the form refused a refund
  // it couldn't place; one made in Stripe is placed as far as it goes, and the owners are told about the rest).
  const unplaced = await takeBackDeposit(tx, p.invoiceId, cents, true, true);
  const inv = await recomputeInvoice(p.invoiceId, tx);
  await unqualifyReferral(tx, p.clientId);
  if (unplaced > 0) {
    for (const to of env.ownerEmails) await enqueue(tx, { businessId: p.businessId, template: "owner.notice", to, priority: 3, dedupeKey: `payment:${p.id}:refund-unplaced:${refundedCents}:${to}`, props: { title: `Deposit refund on invoice #${inv.number} needs a look`, body: `$${(unplaced / 100).toFixed(2)} of this refunded deposit had already been used as credit on another invoice. Check the client's invoices and adjust one if the client should pay it.`, path: `/invoices/${inv.id}` } });
  }
  await logActivity(tx, {
    businessId: p.businessId, type: "payment.refunded", entityType: "Invoice", entityId: p.invoiceId, actorType: by.userId ? "USER" : "SYSTEM", actorUserId: by.userId,
    clientId: p.clientId, jobId: inv.jobId ?? undefined, data: { amountCents: cents, method: p.method, via: by.via, ...(by.reason ? { reason: by.reason } : {}) },
  });
  const client = await tx.client.findUniqueOrThrow({ where: { id: p.clientId } });
  await enqueue(tx, {
    businessId: p.businessId, template: "payment.refund", to: await billingEmailFor(tx, client), replyTo: env.helpEmail, priority: 2, props: { paymentId: p.id, amountCents: cents },
    dedupeKey: `payment:${p.id}:refund:${refundedCents}`, clientId: client.id, entityType: "Payment", entityId: p.id,
  });
}

/**
 * Refund part or all of a payment. `expectRefundedCents` is what the form showed as already refunded: if it has moved
 * (double submit, or a webhook got there first) nothing happens. The Stripe call runs inside the transaction holding the
 * row lock: if Stripe says no, nothing is written; if we crash after Stripe said yes, charge.refunded writes it.
 */
export async function refundPayment(user: { id: string; businessId: string }, input: { paymentId: string; amountCents: number; expectRefundedCents: number; reason?: string }, refund: Refunder = refundCharge) {
  await db.$transaction(async (tx) => {
    await lock(tx, [input.paymentId]);
    const p = await tx.payment.findFirst({ where: { id: input.paymentId, businessId: user.businessId } });
    if (!p) throw new TransitionError("This payment was removed. Refresh the invoice.");
    if (p.refundedCents !== input.expectRefundedCents) throw new TransitionError("This payment changed. Check it and try again.");
    const problem = refundProblem(p, input.amountCents);
    if (problem) throw new TransitionError(problem);
    const route = refundRoute(p);
    if (route.via === "none") throw new TransitionError(route.why);
    if (await takeBackDeposit(tx, p.invoiceId, input.amountCents, false)) throw new TransitionError(DEPOSIT_SPENT);
    if (route.via === "stripe") {
      if (refund === refundCharge && !stripeEnabled()) throw new TransitionError("Card refunds need Stripe to be connected. Refund it in Stripe; it will show here.");
      try {
        await refund({ ...("paymentIntent" in route ? { paymentIntent: route.paymentIntent } : { checkoutSession: route.checkoutSession }), amountCents: input.amountCents, idempotencyKey: refundIdempotencyKey(p.id, p.refundedCents, input.amountCents), metadata: { paymentId: p.id, invoiceId: p.invoiceId, businessId: p.businessId } });
      } catch (e) {
        console.error("stripe refund failed", e);
        throw new TransitionError(`Stripe couldn't refund this: ${e instanceof Error ? e.message : "unknown error"}`);
      }
    }
    try {
      await applyRefund(tx, p, input.amountCents, { userId: user.id, via: route.via, reason: input.reason });
    } catch (e) {
      // Nothing here is written, but the card refund already went through: charge.refunded records it (syncStripeRefund).
      if (route.via === "stripe" && e instanceof TransitionError) throw new TransitionError("The card refund went through, but the client's account changed while it was being saved. It will show here in a minute, once Stripe confirms it.");
      throw e;
    }
  }, { timeout: 30_000, maxWait: 10_000 }); // the Stripe round trip happens inside
  kickOutbox();
}

/** Refunds of a payment's overpayment (the part kept as credit), as syncStripeRefund logs them. */
export async function overpaymentRefunds(tx: Db, rows: { id: string; invoiceId: string }[]) {
  if (!rows.length) return [];
  const events = await tx.activityEvent.findMany({ where: { type: "payment.refunded", entityType: "Invoice", entityId: { in: [...new Set(rows.map((r) => r.invoiceId))] } }, select: { data: true } });
  return events.flatMap((e) => {
    const d = (e.data ?? {}) as { overpayment?: boolean; paymentId?: string; amountCents?: number; fromCredit?: number };
    return d.overpayment && d.paymentId && rows.some((r) => r.id === d.paymentId) ? [{ paymentId: d.paymentId, amountCents: Number(d.amountCents) || 0, fromCredit: Number(d.fromCredit) || 0 }] : [];
  });
}

/** charge.refunded: bring our rows up to Stripe's running total for the charge. Replays and our own refunds change nothing. */
export async function syncStripeRefund(paymentIntentId: string, refundedTotalCents: number) {
  const where = { OR: [{ stripePaymentIntentId: paymentIntentId }, { stripePaymentIntentId: { startsWith: `${paymentIntentId}:` } }] };
  const changed = await db.$transaction(async (tx) => {
    await lock(tx, (await tx.payment.findMany({ where, select: { id: true } })).map((r) => r.id));
    const rows = await tx.payment.findMany({ where, orderBy: { receivedAt: "asc" } }); // read again: now under the lock
    const extraBack = await overpaymentRefunds(tx, rows);
    // What Stripe has refunded beyond what we have recorded goes to the tip first, then to the invoice money, then to
    // the overpayment kept as credit (recorded as its own refund event, so a replay finds it done).
    let fresh = refundedTotalCents - rows.reduce((n, x) => n + x.refundedCents + x.tipRefundedCents, 0) - extraBack.reduce((n, e) => n + e.amountCents, 0);
    for (const row of rows) {
      const tipLeft = (row.tipCents ?? 0) - row.tipRefundedCents;
      const take = Math.min(tipLeft, Math.max(0, fresh));
      if (take > 0) {
        await tx.payment.update({ where: { id: row.id }, data: { tipRefundedCents: { increment: take } } });
        await reshareTip(tx, row.id);
        await logActivity(tx, { businessId: row.businessId, type: "payment.refunded", entityType: "Invoice", entityId: row.invoiceId, actorType: "SYSTEM", clientId: row.clientId, data: { amountCents: take, method: row.method, via: "stripe-dashboard", tip: true } });
        fresh -= take;
      }
    }
    const updates = fresh > 0 ? splitRefund(rows, rows.reduce((n, x) => n + x.refundedCents, 0) + fresh) : [];
    for (const u of updates) {
      const row = rows.find((r) => r.id === u.id)!;
      await applyRefund(tx, row, u.refundedCents - row.refundedCents, { via: "stripe-dashboard" });
      fresh -= u.refundedCents - row.refundedCents;
    }
    // More than the invoice money: the charge's overpayment, kept as credit (recordPayment), goes back too. Its unused
    // credit is taken away; what was already used on another invoice can't be, so the owners are told.
    let changed = updates.length;
    for (const row of fresh > 0 ? rows : []) {
      // Payment rows, then its credit rows, locked before they are read: none can be used on an invoice in between.
      await tx.$queryRaw`SELECT id FROM "ClientCredit" WHERE "paymentId" = ${row.id} ORDER BY id FOR UPDATE`;
      const credits = await tx.clientCredit.findMany({ where: { paymentId: row.id }, orderBy: { createdAt: "asc" } });
      const before = extraBack.filter((e) => e.paymentId === row.id);
      // The overpayment as it came in (the credit there is now, plus what earlier refunds took away), less those refunds.
      const back = Math.min(fresh, credits.reduce((n, c) => n + c.amountCents, 0) + before.reduce((n, e) => n + e.fromCredit - e.amountCents, 0));
      if (back <= 0) continue;
      let left = back;
      for (const c of credits.filter((x) => !x.appliedToInvoiceId)) {
        const take = Math.min(left, c.amountCents);
        if (take <= 0) break;
        const at = { id: c.id, appliedToInvoiceId: null, amountCents: c.amountCents };
        const res = take === c.amountCents ? await tx.clientCredit.deleteMany({ where: at }) : await tx.clientCredit.updateMany({ where: at, data: { amountCents: { decrement: take } } });
        // Can't happen under the lock. If it ever does, all of this rolls back and the webhook fails, so Stripe sends it
        // again: the retry reads the credit as it is then (a used part goes to the owners' notice below), so it settles.
        if (res.count !== 1) throw new Error(`Credit ${c.id} changed while refund of ${paymentIntentId} was applied; rolled back for Stripe to retry`);
        left -= take;
      }
      const inv = await tx.invoice.findUniqueOrThrow({ where: { id: row.invoiceId } });
      await logActivity(tx, { businessId: row.businessId, type: "payment.refunded", entityType: "Invoice", entityId: row.invoiceId, actorType: "SYSTEM", clientId: row.clientId, data: { amountCents: back, method: row.method, via: "stripe-dashboard", paymentId: row.id, overpayment: true, fromCredit: back - left } });
      if (left > 0) for (const to of env.ownerEmails) await enqueue(tx, { businessId: row.businessId, template: "owner.notice", to, priority: 3, dedupeKey: `payment:${row.id}:refund-credit-used:${refundedTotalCents}:${to}`, props: { title: `Refund on invoice #${inv.number} needs a look`, body: `$${(left / 100).toFixed(2)} of this refund was the overpayment kept as credit, and it had already been used on another invoice. Check the client's invoices and adjust one if the client should pay it.`, path: `/invoices/${inv.id}` } });
      fresh -= back;
      changed++;
    }
    return changed;
  });
  if (changed) kickOutbox();
  return changed;
}
