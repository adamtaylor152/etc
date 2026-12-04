// Card on file and automatic payments. A client saves a card (Stripe Checkout) and may opt in to automatic charges;
// sendInvoice stamps their invoices with a charge date, and runAutoPay() (hourly) charges the ones that are due.
// Never without the invoice email (terms 14.4): on the day, the card is charged only if that email really went to an
// address that hasn't bounced (emailedFirst). Otherwise the invoice is paid the usual way and the owner is told.
// Never charged twice: the AutoPayAttempt row (unique on invoice + try number) is claimed BEFORE Stripe is called,
// the Stripe call carries that row's idempotency key, and the payment row is unique on the PaymentIntent id, so two
// scheduler runs, a crash mid-charge, or the webhook racing the direct answer all end in one charge and one payment.
import type { AutoPayAttempt, Client, Invoice } from "@/generated/prisma/client";
import { AUTOPAY_TROUBLE, autoPayDecision, autoPayPending, autoPayReady, cardLabel, chargeOutcome, nextAttemptOn, type ChargeResult, type Decision } from "../billing/autopay";
import { dateOnly, todayLocal, toDbDate } from "../dates";
import { db, type Db, type Tx } from "../db";
import { BOUNCED, bouncedTo } from "../email/bounce";
import { enqueue, kickOutbox } from "../email/outbox";
import { env } from "../env";
import { money } from "../money";
import { clientName } from "../queries";
import { logActivity } from "../records";
import { getSettings } from "../settings";
import { TransitionError } from "../status/visit";
import { cancelPi, cardOf, chargeSavedCard, checkoutsFor, createCustomer, detachCard, expireCheckout, retrievePi, stripeEnabled, stripeFee } from "../stripe";
import { billingEmailFor, recordPayment } from "./invoices";

/** Saved cards and auto-pay exist only with Stripe keys AND the business switch on. */
export const cardsOffered = async (businessId: string) => stripeEnabled() && (await getSettings(db, businessId)).autoPay;

type Who = { actorType: "CLIENT" | "USER" | "SYSTEM"; actorUserId?: string; actorClientId?: string };
const tellOwners = async (tx: Db, businessId: string, key: string, title: string, body: string, path: string) => {
  for (const to of env.ownerEmails) await enqueue(tx, { businessId, template: "owner.notice", to, priority: 2, dedupeKey: `${key}:${to}`, props: { title, body, path } });
};

// ---------- the card and the client's choice ----------

/** The client's Stripe Customer, made on first use. */
export async function customerFor(c: Pick<Client, "id" | "businessId" | "email" | "firstName" | "lastName" | "companyName" | "stripeCustomerId">) {
  if (c.stripeCustomerId) return c.stripeCustomerId;
  const id = await createCustomer({ id: c.id, businessId: c.businessId, email: c.email, name: clientName(c) });
  await db.client.update({ where: { id: c.id }, data: { stripeCustomerId: id } });
  return id;
}

/** Invoices waiting on the card go back to being paid the usual way (and their reminders resume). */
const stopPending = (tx: Tx, clientId: string) =>
  tx.invoice.updateMany({ where: { clientId, autoPayState: { in: ["SCHEDULED", "RETRYING"] } }, data: { autoPayState: "STOPPED", autoPayOn: null } });

/**
 * Webhook: a Checkout that saves a card finished. `autoPay` is the box the client ticked on our page, so it is their
 * consent for this card (stored with when and where). Replays, and cards that aren't on this client's Customer, are ignored.
 */
export async function saveCard(input: { clientId: string; paymentMethodId: string; autoPay: boolean; source: string }) {
  const c = await db.client.findUnique({ where: { id: input.clientId } });
  if (!c || !c.stripeCustomerId || c.cardPaymentMethodId === input.paymentMethodId) return;
  const card = await cardOf(input.paymentMethodId);
  if (!card || card.customerId !== c.stripeCustomerId) return;
  await db.$transaction(async (tx) => {
    await tx.client.update({
      where: { id: c.id },
      data: {
        cardPaymentMethodId: card.id, cardBrand: card.brand, cardLast4: card.last4, cardExpMonth: card.expMonth, cardExpYear: card.expYear, cardSavedAt: new Date(),
        autoPayConsentAt: input.autoPay ? new Date() : null, autoPayConsentSource: input.autoPay ? input.source : null,
      },
    });
    if (!input.autoPay) await stopPending(tx, c.id);
    await logActivity(tx, { businessId: c.businessId, type: "card.saved", entityType: "Client", entityId: c.id, actorType: "CLIENT", actorClientId: c.id, clientId: c.id, data: { reason: `${cardLabel({ cardBrand: card.brand, cardLast4: card.last4 })}${input.autoPay ? ", auto-pay on" : ""}` } });
  });
  if (c.cardPaymentMethodId) await detachCard(c.cardPaymentMethodId); // the card it replaced
}

/** Forget the card (client from their page, owner from the client page, or Stripe says it's gone). Auto-pay goes off with it. */
export async function removeCard(clientId: string, who: Who, detach = true) {
  const c = await db.client.findUniqueOrThrow({ where: { id: clientId } });
  if (!c.cardPaymentMethodId) return;
  await db.$transaction(async (tx) => {
    await tx.client.update({ where: { id: c.id }, data: { cardPaymentMethodId: null, cardBrand: null, cardLast4: null, cardExpMonth: null, cardExpYear: null, cardSavedAt: null, autoPayConsentAt: null, autoPayConsentSource: null } });
    await stopPending(tx, c.id);
    await logActivity(tx, { businessId: c.businessId, type: "card.removed", entityType: "Client", entityId: c.id, clientId: c.id, ...who });
  });
  if (detach) await detachCard(c.cardPaymentMethodId);
}

/** Webhook payment_method.detached (removed in the Stripe dashboard, or by us a moment ago: then nothing matches). */
export async function cardDetached(paymentMethodId: string) {
  const c = await db.client.findFirst({ where: { cardPaymentMethodId: paymentMethodId } });
  if (c) await removeCard(c.id, { actorType: "SYSTEM" }, false);
}

/** Auto-pay on (only ever by the client, on their own page) or off (client or owner). Off releases invoices already scheduled. */
export async function setAutoPay(clientId: string, on: boolean, who: Who) {
  const c = await db.client.findUniqueOrThrow({ where: { id: clientId } });
  if (on && (who.actorType !== "CLIENT" || !c.cardPaymentMethodId || !(await cardsOffered(c.businessId)))) throw new TransitionError("Save a card first");
  if (on === !!c.autoPayConsentAt) return;
  await db.$transaction(async (tx) => {
    await tx.client.update({ where: { id: c.id }, data: { autoPayConsentAt: on ? new Date() : null, autoPayConsentSource: on ? "hub" : null } });
    if (!on) await stopPending(tx, c.id);
    await logActivity(tx, { businessId: c.businessId, type: on ? "autopay.on" : "autopay.off", entityType: "Client", entityId: c.id, clientId: c.id, ...who });
  });
}

// ---------- charging ----------

/** The Stripe calls charging makes. Tests pass fakes; nothing else in this file talks to Stripe while charging. */
export type AutoPayDeps = { charge: typeof chargeSavedCard; fee: typeof stripeFee; retrieve: typeof retrievePi; cancel: typeof cancelPi; checkouts: typeof checkoutsFor; expire: typeof expireCheckout };
const real: AutoPayDeps = { charge: chargeSavedCard, fee: stripeFee, retrieve: retrievePi, cancel: cancelPi, checkouts: checkoutsFor, expire: expireCheckout };

const STALE_MS = 10 * 60_000; // an attempt with no answer after this long gets looked at again
const DAY_MS = 24 * 3_600_000;
const REPEATABLE_MS = 23 * 3_600_000; // Stripe remembers an idempotency key for 24 hours: only repeat a request inside that
const BATCH = 25; // per hourly run; the rest wait an hour

const chargeArgs = (a: AutoPayAttempt, inv: Pick<Invoice, "number">, customerId: string) => ({
  attemptId: a.id, invoiceId: a.invoiceId, businessId: a.businessId, number: inv.number, amountCents: a.amountCents,
  customerId, paymentMethodId: a.stripePaymentMethodId, idempotencyKey: `autopay:${a.invoiceId}:${a.n}`,
});

/**
 * The invoice as it is NOW, and what to do with it. Locks the invoice row first (the same lock a payment, a void and an
 * edit take), so whatever is decided here was decided after every payment that has landed and before any that hasn't.
 * The batch runAutoPay read is only a list of candidates: a payment, a withdrawn consent or a removed card since then
 * is seen here. `ownAttemptId` leaves one attempt out of the count (reconcile asking about its own unanswered try).
 */
async function decide(tx: Tx, invoiceId: string, today: string, ownAttemptId?: string) {
  await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${invoiceId} FOR UPDATE`;
  const inv = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { client: true, autoPayAttempts: true, payments: { select: { refundedCents: true, stripeCheckoutSessionId: true } } } });
  const balanceCents = inv.totalCents - inv.amountPaidCents;
  const ready = autoPayReady(inv.client, await getSettings(tx, inv.businessId), true);
  // Never an invoice with a refund on it: it is owing again because money went back, not because it was never paid.
  let d: Decision = inv.payments.some((p) => p.refundedCents > 0) ? { do: "wait" }
    : autoPayDecision({ ...inv, balanceCents, autoPayOn: dateOnly(inv.autoPayOn), attempts: inv.autoPayAttempts.filter((a) => a.id !== ownAttemptId) }, ready, today);
  // About to charge: only if they were emailed the invoice first. Still in the outbox: wait for it.
  const told = d.do === "charge" ? await emailedFirst(tx, inv) : "yes";
  if (told === "queued") d = { do: "wait" };
  else if (told !== "yes") d = { do: "stop", reason: "The invoice email never reached the client" };
  // Checkout payments already counted in that balance (see checkoutsClosed).
  return { inv, balanceCents, d, told, recorded: inv.payments.flatMap((p) => p.stripeCheckoutSessionId ?? []) };
}

/**
 * Terms 14.4, "We email the invoice before the charge": did an email carrying this invoice (its own, or the "all done"
 * email it rode on) really go, to an address that hasn't bounced since? A bounce report marks that email FAILED and the
 * client's address bounced; either is a no. Mark as sent, a client with no address and a dead mail server all end here
 * too, whatever stamped the charge date.
 */
async function emailedFirst(tx: Tx, inv: Invoice & { client: Client }): Promise<"yes" | "queued" | "bounced" | "no"> {
  const mails = await tx.emailMessage.findMany({
    where: { businessId: inv.businessId, OR: [{ template: "invoice.sent", entityId: inv.id }, { template: "visit.done", props: { path: ["invoiceId"], equals: inv.id } }] },
    select: { to: true, status: true, lastError: true },
  });
  let bounced = mails.some((m) => m.status === "FAILED" && m.lastError?.startsWith(BOUNCED));
  for (const m of mails.filter((x) => x.status === "SENT")) {
    if (!(await bouncedTo(inv.businessId, m.to, inv.client))) return "yes";
    bounced = true;
  }
  return bounced ? "bounced" : mails.some((m) => m.status === "QUEUED" || m.status === "SENDING") ? "queued" : "no";
}

/**
 * Just before Stripe is asked to charge (the claim is committed, no lock is held): every Checkout page still open for
 * this invoice is closed, so the client can't pay there as well a moment later. False when one of them has been paid
 * and that payment isn't on the invoice yet (its webhook is on the way): then the card must not be charged on top.
 * `recorded`: the Checkout payments the claimed balance already counts (a part payment made earlier).
 * ponytail: a page opened in the instant between this and the charge is not seen; the extra would become account credit, as before.
 */
async function checkoutsClosed(inv: Pick<Invoice, "id" | "createdAt">, recorded: string[], deps: AutoPayDeps) {
  let clear = true;
  for (const s of await deps.checkouts(inv.id, inv.createdAt)) {
    const status = s.status === "open" ? await deps.expire(s.id) : s.status;
    if (status !== "expired" && !recorded.includes(s.id) && !s.failed) clear = false;
  }
  return clear;
}

/** Hourly: settle attempts that never got an answer, then charge every auto-pay invoice whose day has come. No-op without Stripe. */
export async function runAutoPay(deps: AutoPayDeps = real, now = new Date(), where: { businessId?: string; clientId?: string } = {}) {
  if (!stripeEnabled()) return;
  const today = todayLocal(now);
  const stuck = await db.autoPayAttempt.findMany({ where: { ...where, status: "PENDING", createdAt: { lt: new Date(now.getTime() - STALE_MS) } }, include: { invoice: { include: { client: true } } } });
  for (const a of stuck) await reconcile(a, deps, now, today).catch((e) => console.error(`auto-pay reconcile failed (attempt ${a.id})`, e));
  // Candidates only: chargeInvoice reads each one again under its lock before anything is charged.
  const due = await db.invoice.findMany({
    where: { ...where, status: "AWAITING_PAYMENT", autoPayState: { in: ["SCHEDULED", "RETRYING"] }, autoPayOn: { lte: toDbDate(today) }, payments: { none: { refundedCents: { gt: 0 } } } },
    select: { id: true }, orderBy: [{ autoPayOn: "asc" }, { number: "asc" }], take: BATCH,
  });
  for (const inv of due) await chargeInvoice(inv.id, today, deps, now).catch((e) => console.error(`auto-pay failed (invoice ${inv.id})`, e));
}

/**
 * One charge: lock the invoice, read it, the client and the attempts again, decide, and claim (the attempt row, with
 * the balance and card as they are now) in ONE transaction; commit; only then call Stripe; then record the answer.
 * A second scheduler waits on the lock and then finds the claim, or the payment. Stripe is never called while a lock
 * is held. If the process dies after the claim, the attempt stays PENDING (so nothing new is started) and reconcile
 * repeats the same request, with the same idempotency key, on a later run.
 */
async function chargeInvoice(invoiceId: string, today: string, deps: AutoPayDeps, now: Date) {
  const claim = await db.$transaction(async (tx) => {
    const { inv, balanceCents, d, told, recorded } = await decide(tx, invoiceId, today);
    if (d.do === "wait") return null;
    const c = inv.client;
    if (d.do === "stop") {
      await tx.invoice.update({ where: { id: inv.id }, data: { autoPayState: "STOPPED", autoPayOn: null } });
      if (told !== "yes") {
        await tellOwners(tx, inv.businessId, `autopay:${inv.id}:not-emailed`, `Card not charged: ${clientName(c)}, invoice #${inv.number}`,
          `${cardLabel(c) ?? "The saved card"} was not charged ${money(balanceCents)} for invoice #${inv.number}: the invoice email to ${clientName(c)} ${told === "bounced" ? "bounced" : "was never sent"}, and a card is only charged after its invoice has been emailed. `
          + (told === "bounced" ? "Fix their email address and send the invoice again. They pay this one the usual way; their next invoices are charged automatically once the address is fixed." : "Send the invoice again. They pay this one the usual way; auto-pay stays on for their next invoices."), `/invoices/${inv.id}`);
      }
      return null;
    }
    const a = await tx.autoPayAttempt.create({
      data: { businessId: inv.businessId, invoiceId: inv.id, clientId: c.id, n: inv.autoPayAttempts.length + 1, amountCents: balanceCents, stripePaymentMethodId: c.cardPaymentMethodId!, cardLabel: cardLabel(c) ?? "Card" },
    });
    return { a, inv, customerId: c.stripeCustomerId!, recorded };
  });
  kickOutbox();
  if (!claim) return;
  // Paid on a Checkout page (the webhook records that payment), or Stripe errored while we looked: this claim was never
  // sent to Stripe, so it is withdrawn, and the next run reads the invoice again (paid: nothing to do; part paid: the rest).
  const withdraw = () => db.autoPayAttempt.deleteMany({ where: { id: claim.a.id, status: "PENDING", stripePaymentIntentId: null } });
  const clear = await checkoutsClosed(claim.inv, claim.recorded, deps).catch(async (e) => { await withdraw(); await stuckChecking(claim.inv, now, e); throw e; });
  await db.invoice.updateMany({ where: { id: claim.inv.id, autoPayCheckErrorAt: { not: null } }, data: { autoPayCheckErrorAt: null } }); // a good check: errors start over (as stored: another run may have noted one)
  if (!clear) return void (await withdraw());
  await settleAttempt(claim.a.id, await deps.charge(chargeArgs(claim.a, claim.inv, claim.customerId)), deps);
}

/**
 * Stripe errored while checking the Checkout pages (nothing was sent to Stripe). The first error is noted; once every
 * check for a whole day has errored (a key without that permission, a rejected request), auto-pay stops for this invoice
 * and the owner is told, so it can't sit unpaid and unreminded. A good check in between starts over (chargeInvoice).
 * Under the invoice's lock, and only while nothing is in flight: another scheduler may be charging it right now.
 */
async function stuckChecking(inv: Pick<Invoice, "id" | "businessId" | "number">, now: Date, e: unknown) {
  const told = await db.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<{ since: Date | null }[]>`SELECT "autoPayCheckErrorAt" AS since FROM "Invoice" WHERE id = ${inv.id} FOR UPDATE`;
    if (!row) return false;
    if (!row.since) return void (await tx.invoice.update({ where: { id: inv.id }, data: { autoPayCheckErrorAt: now } })), false;
    if (now.getTime() - row.since.getTime() < DAY_MS) return false;
    const won = await tx.invoice.updateMany({
      where: { id: inv.id, status: "AWAITING_PAYMENT", autoPayState: { in: ["SCHEDULED", "RETRYING"] }, autoPayAttempts: { none: { status: "PENDING" } } },
      data: { autoPayState: "FAILED", autoPayOn: null, autoPayCheckErrorAt: null },
    });
    if (!won.count) return false;
    await tellOwners(tx, inv.businessId, `autopay:${inv.id}:check`, `Check Stripe: auto-pay for invoice #${inv.number}`,
      `Auto-pay couldn't check Stripe for open payment pages on invoice #${inv.number} for a day (${String((e as Error)?.message ?? e).slice(0, 200)}), so the card was not charged. Nothing more will be charged automatically for this invoice: look in Stripe for a payment on it, then collect it another way.`, `/invoices/${inv.id}`);
    return true;
  });
  if (told) kickOutbox();
}

/** An attempt with no recorded answer (crash, timeout, Stripe still "processing"): ask Stripe, never guess. */
async function reconcile(a: AutoPayAttempt & { invoice: Invoice & { client: Client } }, deps: AutoPayDeps, now: Date, today: string) {
  if (a.stripePaymentIntentId) return settleAttempt(a.id, await deps.retrieve(a.stripePaymentIntentId), deps);
  // Stripe never answered, so it may or may not have charged. The same request (same key: Stripe replays its first
  // answer, or charges for the first time) is only repeated if a charge decided now would be this very charge: still
  // owing the same amount, auto-pay still on, the same card. Anything else, or too late to repeat safely: a person looks.
  const same = now.getTime() - a.createdAt.getTime() < REPEATABLE_MS && await db.$transaction(async (tx) => {
    const { inv, balanceCents, d, recorded } = await decide(tx, a.invoiceId, today, a.id);
    return d.do === "charge" && balanceCents === a.amountCents && inv.client.cardPaymentMethodId === a.stripePaymentMethodId && !!inv.client.stripeCustomerId && { customerId: inv.client.stripeCustomerId, recorded };
  });
  if (same) {
    // A Checkout was paid meanwhile and isn't on the invoice yet: not now. Once it is, the balance differs and a person looks (below).
    if (!(await checkoutsClosed(a.invoice, same.recorded, deps))) return;
    return settleAttempt(a.id, await deps.charge(chargeArgs(a, a.invoice, same.customerId)), deps);
  }
  await stopForOwner(a, "unknown", "No answer from Stripe", "we never got an answer. Look for the payment in Stripe before collecting it another way.");
}

/**
 * A try that ended without the bank saying yes or no (Stripe never answered, or rejected the request itself): stop this
 * invoice and have a person look before anything else is charged. The client is not emailed: it isn't about their card.
 */
async function stopForOwner(a: AutoPayAttempt & { invoice: Invoice & { client: Client } }, code: string, detail: string, what: string) {
  await db.$transaction(async (tx) => {
    const won = await tx.autoPayAttempt.updateMany({ where: { id: a.id, status: "PENDING" }, data: { status: "FAILED", finishedAt: new Date(), failureCode: code, failureMessage: detail.slice(0, 300) } });
    if (!won.count) return;
    await tx.invoice.updateMany({ where: { id: a.invoiceId, autoPayState: { in: ["SCHEDULED", "RETRYING"] } }, data: { autoPayState: "FAILED", autoPayOn: null } });
    await tellOwners(tx, a.businessId, `autopay:${a.id}:${code}`, `Check Stripe: auto-pay for invoice #${a.invoice.number}`,
      `We tried to charge ${a.cardLabel} ${money(a.amountCents)} for ${clientName(a.invoice.client)}, but ${what} Nothing more will be charged automatically for this invoice, and the client has not been emailed about it.`, `/invoices/${a.invoiceId}`);
  });
  kickOutbox();
}

/**
 * Record what Stripe said about an attempt. Called with the direct answer, a later retrieve, and the webhook: whichever
 * comes first wins the conditional update, the rest do nothing.
 */
export async function settleAttempt(attemptId: string, r: ChargeResult, deps: AutoPayDeps = real) {
  const a = await db.autoPayAttempt.findUnique({ where: { id: attemptId }, include: { invoice: { include: { client: true } } } });
  if (!a || a.status === "SUCCEEDED") return;
  if (r.piId && r.piId !== a.stripePaymentIntentId) await db.autoPayAttempt.update({ where: { id: a.id }, data: { stripePaymentIntentId: r.piId } });
  const out = chargeOutcome(r), inv = a.invoice, who = clientName(inv.client);
  if (out.kind === "pending" || out.kind === "unknown") return; // stays PENDING: the webhook or the next run settles it
  if (out.kind === "refused") return stopForOwner(a, out.code, r.error?.message ?? out.code, `Stripe rejected the request (${r.error?.message ?? out.code}), so the card was not charged. The saved card may be gone from Stripe; the client can save it again on their page.`);

  if (out.kind === "succeeded") {
    const feeCents = (await deps.fee(r.piId!)) ?? undefined;
    const done = { status: "SUCCEEDED" as const, finishedAt: new Date(), failureCode: null, failureMessage: null };
    try {
      await db.$transaction(async (tx) => {
        const won = await tx.autoPayAttempt.updateMany({ where: { id: a.id, status: { not: "SUCCEEDED" } }, data: done });
        if (!won.count) return;
        await tx.invoice.update({ where: { id: inv.id }, data: { autoPayState: "PAID", autoPayOn: null } });
        // The same path as every other payment: receipt, owner notice, referral, status.
        await recordPayment({ id: null, businessId: a.businessId }, { invoiceId: inv.id, method: "CARD", amountCents: r.amountReceived || a.amountCents, stripePaymentIntentId: r.piId!, reference: `Auto-pay · ${a.cardLabel}`, feeCents }, tx);
      });
    } catch (e) {
      if ((e as { code?: string }).code === "P2002") return; // the payment row is already there
      if (!(e instanceof TransitionError)) throw e;
      // Voided while the charge was in flight. The money was taken, so say so rather than lose track of it.
      await db.autoPayAttempt.update({ where: { id: a.id }, data: { ...done, failureMessage: e.message } });
      await tellOwners(db, a.businessId, `autopay:${a.id}:orphan`, `Refund needed: ${money(a.amountCents)} from ${who}`,
        `Invoice #${inv.number} was voided while its automatic payment was going through, so ${a.cardLabel} was charged ${money(a.amountCents)} with no invoice to put it on. Refund it in Stripe.`, `/invoices/${inv.id}`);
    }
    kickOutbox();
    return;
  }

  const needsAction = out.kind === "needs_action";
  if (needsAction && r.status === "requires_action" && r.piId) await deps.cancel(r.piId); // they'll pay from the invoice page instead
  const code = needsAction ? "authentication_required" : out.code;
  await db.$transaction(async (tx) => {
    const won = await tx.autoPayAttempt.updateMany({ where: { id: a.id, status: "PENDING" }, data: { status: needsAction ? "REQUIRES_ACTION" : "FAILED", finishedAt: new Date(), failureCode: code, failureMessage: r.error?.message?.slice(0, 300) ?? null } });
    if (!won.count) return;
    const now = await tx.invoice.findUniqueOrThrow({ where: { id: inv.id } });
    if (now.status !== "AWAITING_PAYMENT" || !autoPayPending(now.autoPayState)) return; // paid or released meanwhile: nothing to chase
    const first = await tx.autoPayAttempt.findFirstOrThrow({ where: { invoiceId: inv.id }, orderBy: { n: "asc" } });
    const retryOn = needsAction ? null : nextAttemptOn(todayLocal(first.createdAt), a.n, todayLocal());
    await tx.invoice.update({ where: { id: inv.id }, data: retryOn ? { autoPayState: "RETRYING", autoPayOn: toDbDate(retryOn) } : { autoPayState: needsAction ? "NEEDS_ACTION" : "FAILED", autoPayOn: null } });
    await enqueue(tx, {
      businessId: a.businessId, template: "autopay.failed", to: await billingEmailFor(tx, inv.client), replyTo: env.helpEmail, priority: 3,
      props: { invoiceId: inv.id, card: a.cardLabel, code, retryOn, needsAction }, dedupeKey: `autopay:${a.id}:failed`, clientId: inv.clientId, entityType: "Invoice", entityId: inv.id,
    });
    await logActivity(tx, { businessId: a.businessId, type: "autopay.failed", entityType: "Invoice", entityId: inv.id, clientId: inv.clientId, jobId: inv.jobId ?? undefined, data: { amountCents: a.amountCents, reason: `${a.cardLabel}: ${code}` } });
    // Out of tries (or the bank wants the client): nothing is switched off, but the owner hears about it.
    if (!retryOn) {
      await tellOwners(tx, a.businessId, `autopay:${inv.id}:stopped`, `Auto-pay ${needsAction ? "needs the client" : "failed"}: ${who}, invoice #${inv.number}`,
        needsAction
          ? `${who}'s bank wants them to approve the ${money(a.amountCents)} charge on ${a.cardLabel}, which can't be done automatically. We emailed them a link to pay on the invoice page. Auto-pay stays on for their next invoices.`
          : `We tried ${a.n} times to charge ${a.cardLabel} ${money(a.amountCents)} (last answer: ${code}) and have stopped. ${who} was emailed each time with a link to pay or update the card. Auto-pay stays on for their next invoices; this one needs collecting another way.`,
        `/invoices/${inv.id}`);
    }
  });
  kickOutbox();
}

/** Unpaid invoices whose automatic payment is in trouble (retrying, needs the client, or given up), for Billing and Home. */
export const autoPayTrouble = (businessId: string) =>
  db.invoice.findMany({ where: { businessId, status: "AWAITING_PAYMENT", autoPayState: { in: AUTOPAY_TROUBLE } }, include: { client: true, autoPayAttempts: { orderBy: { n: "desc" }, take: 1 } }, orderBy: { number: "asc" } });

/** Webhook charge.dispute.created: a chargeback has a deadline, so the owners hear at once. */
export async function disputeOpened(d: { id: string; amountCents: number; reason: string; paymentIntentId: string | null }) {
  const pay = d.paymentIntentId
    ? await db.payment.findFirst({ where: { OR: [{ stripePaymentIntentId: d.paymentIntentId }, { stripePaymentIntentId: { startsWith: `${d.paymentIntentId}:` } }] }, include: { client: true, invoice: true } })
    : null;
  const businessId = pay?.businessId ?? (await db.business.findUnique({ where: { slug: env.businessSlug } }))?.id;
  if (!businessId) return;
  await tellOwners(db, businessId, `dispute:${d.id}`, `Card dispute: ${money(d.amountCents)}${pay ? ` from ${clientName(pay.client)}` : ""}`,
    `A cardholder's bank has disputed a ${money(d.amountCents)} card payment${pay ? ` on invoice #${pay.invoice.number}` : ""} (reason: ${d.reason.replaceAll("_", " ")}). Stripe has taken the money back for now. Answer the dispute in the Stripe dashboard before its deadline, or the client keeps the refund.`,
    pay ? `/invoices/${pay.invoiceId}` : "/invoices");
  kickOutbox();
}
