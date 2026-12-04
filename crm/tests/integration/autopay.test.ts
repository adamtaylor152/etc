// Against a real database, with Stripe replaced by fakes (nothing here talks to Stripe): an invoice sent to a client
// with auto-pay on is stamped, charged once however often the scheduler or webhook runs, retried on a schedule when the
// card is declined, and handed to the owner when the tries run out. The key below only makes stripeEnabled() true.
import pg from "pg";
import Stripe from "stripe";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/stripe/webhook/route";
import type { Prisma } from "@/generated/prisma/client";
import type { ChargeResult } from "@/server/billing/autopay";
import { addDays, dateOnly, todayLocal, toDbDate } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { renderMessage } from "@/server/email/outbox";
import { env } from "@/server/env";
import { cardDetached, runAutoPay, setAutoPay, settleAttempt, type AutoPayDeps } from "@/server/ops/autopay";
import { createCustomInvoice, markSent, recordPayment, sendInvoice } from "@/server/ops/invoices";
import { parseSettings } from "@/server/settings";
import { checkoutsFor, expireCheckout, stripe } from "@/server/stripe";

type Args = Parameters<AutoPayDeps["charge"]>[0];
const declined: ChargeResult = { piId: null, status: null, error: { type: "StripeCardError", code: "card_declined", declineCode: "insufficient_funds", message: "Your card has insufficient funds." } };
/** `checkouts`: the Checkout pages Stripe has for the invoice; `onExpire`: what Stripe answers when one is closed. */
function fakeStripe(answer: (a: Args, call: number) => ChargeResult, checkouts: { id: string; status: string }[] = [], onExpire = "expired") {
  const calls: Args[] = [], log: string[] = [];
  const deps: AutoPayDeps = {
    charge: async (a) => { calls.push(a); log.push("charge"); return answer(a, calls.length); },
    fee: async () => 175, retrieve: async (id) => ({ piId: id, status: "succeeded" }), cancel: async () => {},
    checkouts: async () => checkouts,
    expire: async (id) => { log.push(`expire ${id}`); const c = checkouts.find((x) => x.id === id)!; c.status = onExpire; return onExpire; },
  };
  return { calls, deps, log };
}
const paid = (a: Args): ChargeResult => ({ piId: `pi_${a.attemptId}`, status: "succeeded", amountReceived: a.amountCents });

/**
 * Freezes the next database statement matching `re` (and with it whoever sent it) until release() is called: how a
 * scheduler is stopped at an exact point, with no timing involved. `reached` resolves once it is frozen there.
 */
function freezeAt(re: RegExp) {
  const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const orig = proto.query;
  let release!: () => void, arrived!: () => void;
  const gate = new Promise<void>((r) => { release = r; }), reached = new Promise<void>((r) => { arrived = r; });
  proto.query = function (this: unknown, ...args: unknown[]) {
    const q = args[0] as string | { text?: string };
    if (!re.test(typeof q === "string" ? q : q?.text ?? "")) return orig.apply(this, args);
    proto.query = orig;
    arrived();
    return gate.then(() => orig.apply(this, args));
  };
  return { reached, release };
}

let bid: string, before: Prisma.JsonValue, keyBefore: string | undefined;
beforeAll(async () => {
  bid = await businessId();
  before = (await db.business.findUniqueOrThrow({ where: { id: bid } })).settings;
  await db.business.update({ where: { id: bid }, data: { settings: { ...parseSettings(before), autoPay: true, autoPayGraceDays: 2 } } });
  keyBefore = process.env.STRIPE_SECRET_KEY;
  process.env.STRIPE_SECRET_KEY = "sk_test_fake_never_sent";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
});
afterAll(async () => {
  delete process.env.STRIPE_WEBHOOK_SECRET;
  await db.business.update({ where: { id: bid }, data: { settings: before as Prisma.InputJsonValue } });
  if (keyBefore === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = keyBefore;
});

/** A client who saved a Visa and opted in (no invoice yet). `email: ""` is a client with no address. */
async function autoPayClient(tag: string, email?: string) {
  const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
  const id = `${tag}${Date.now().toString(36)}`;
  const client = await db.client.create({
    data: {
      businessId: bid, firstName: "Otto", lastName: id, email: email ?? `autopay-${id}@example.com`, source: "MANUAL",
      stripeCustomerId: `cus_${id}`, cardPaymentMethodId: `pm_${id}`, cardBrand: "visa", cardLast4: "4242", cardExpMonth: 4, cardExpYear: 2030, cardSavedAt: new Date(),
      autoPayConsentAt: new Date(), autoPayConsentSource: "hub",
    },
  });
  const draft = (cents = 5000) => createCustomInvoice(owner, { clientId: client.id, subject: "Snow clearing", lines: [{ name: "Driveway", quantity: 1, unitPriceCents: cents }] });
  return { owner, client, draft };
}
/** The outbox sent the invoice email (tests queue mail and never send it): only then may the card be charged. */
const delivered = (invoiceId: string) => db.emailMessage.updateMany({ where: { template: "invoice.sent", entityId: invoiceId }, data: { status: "SENT", sentAt: new Date() } });
const notices = (key: string) => db.emailMessage.findMany({ where: { template: "owner.notice", dedupeKey: { startsWith: key } } });

/** That client with one sent (and delivered) invoice whose charge day has come. */
async function dueInvoice(tag: string, cents = 5000) {
  const { owner, client, draft: make } = await autoPayClient(tag);
  const draft = await make(cents);
  await sendInvoice(owner, draft.id);
  await delivered(draft.id);
  const sent = await db.invoice.findUniqueOrThrow({ where: { id: draft.id } });
  const scope = { clientId: client.id };
  const makeDue = () => db.invoice.update({ where: { id: draft.id }, data: { autoPayOn: toDbDate(todayLocal()) } }); // as if the days had passed
  const read = (invoiceId: string) => db.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { payments: true, autoPayAttempts: { orderBy: { n: "asc" } } } });
  const inv = () => read(draft.id);
  const emails = (template: string) => db.emailMessage.findMany({ where: { template, entityId: draft.id } });
  /** A second invoice for the same client, due today; the first is made due yesterday, so the scheduler takes it first. */
  const second = async (cents = 5000) => {
    const d2 = await createCustomInvoice(owner, { clientId: client.id, subject: "Snow clearing", lines: [{ name: "Walkway", quantity: 1, unitPriceCents: cents }] });
    await sendInvoice(owner, d2.id);
    await delivered(d2.id);
    await db.invoice.update({ where: { id: draft.id }, data: { autoPayOn: toDbDate(addDays(todayLocal(), -1)) } });
    await db.invoice.update({ where: { id: d2.id }, data: { autoPayOn: toDbDate(todayLocal()) } });
    return { id: d2.id, inv: () => read(d2.id) };
  };
  const credits = () => db.clientCredit.count({ where: { clientId: client.id } });
  return { owner, client, sent, scope, makeDue, inv, emails, second, credits };
}

describe("auto-pay", () => {
  it("stamps the charge date on send, says so in the email, and charges exactly once", async () => {
    const t = await dueInvoice("ok");
    const today = todayLocal();
    expect(t.sent.autoPayState).toBe("SCHEDULED");
    expect(dateOnly(t.sent.autoPayOn)! >= addDays(today, 2)).toBe(true); // the grace period, or the due date if later
    const [mail] = await t.emails("invoice.sent");
    expect((await renderMessage(mail)).text).toContain("charge your Visa ending 4242 on");

    const stripe = fakeStripe((a) => ({ piId: `pi_${a.attemptId}`, status: "succeeded", amountReceived: a.amountCents }));
    await runAutoPay(stripe.deps, new Date(), t.scope); // not due yet
    expect(stripe.calls).toHaveLength(0);

    await t.makeDue();
    // Two schedulers, stopped at the worst moment rather than raced: B has read its batch and is frozen just before it
    // reads the attempts (the old code) or takes the invoice lock (now); A then charges and settles; B carries on.
    const b = freezeAt(/FROM "public"\."AutoPayAttempt"[\s\S]*"invoiceId" IN|FROM "Invoice" WHERE id = \$1 FOR UPDATE/);
    const runB = runAutoPay(stripe.deps, new Date(), t.scope);
    await b.reached;
    await runAutoPay(stripe.deps, new Date(), t.scope); // scheduler A, start to finish
    b.release();
    await runB;
    await runAutoPay(stripe.deps, new Date(), t.scope);
    expect(stripe.calls).toHaveLength(1);
    expect(stripe.calls[0]).toMatchObject({ amountCents: 5000, customerId: t.client.stripeCustomerId, paymentMethodId: t.client.cardPaymentMethodId, idempotencyKey: `autopay:${t.sent.id}:1` });

    let inv = await t.inv();
    expect(inv).toMatchObject({ status: "PAID", amountPaidCents: 5000, autoPayState: "PAID", autoPayOn: null });
    expect(inv.payments).toHaveLength(1);
    expect(inv.payments[0]).toMatchObject({ method: "CARD", amountCents: 5000, feeCents: 175, stripePaymentIntentId: `pi_${inv.autoPayAttempts[0].id}`, reference: "Auto-pay · Visa •••• 4242" });
    expect(inv.autoPayAttempts.map((a) => a.status)).toEqual(["SUCCEEDED"]);
    expect(await db.emailMessage.count({ where: { template: "payment.receipt", entityId: inv.payments[0].id } })).toBe(1); // same receipt path as any payment

    // The webhook arrives after (or with) the direct answer: nothing is recorded twice.
    const again = { piId: inv.payments[0].stripePaymentIntentId, status: "succeeded", amountReceived: 5000 };
    await Promise.all([settleAttempt(inv.autoPayAttempts[0].id, again, stripe.deps), settleAttempt(inv.autoPayAttempts[0].id, again, stripe.deps)]);
    inv = await t.inv();
    expect(inv.payments).toHaveLength(1);
    expect(inv.amountPaidCents).toBe(5000);
  });

  it("two schedulers truly at once, many invoices: each is charged once", async () => {
    const t = await dueInvoice("many");
    const ids = [t.sent.id];
    for (let i = 0; i < 5; i++) ids.push((await t.second()).id);
    await db.invoice.updateMany({ where: { id: { in: ids } }, data: { autoPayOn: toDbDate(todayLocal()) } });
    const stripe = fakeStripe(paid);
    await Promise.all([1, 2, 3].map(() => runAutoPay(stripe.deps, new Date(), t.scope)));
    expect(stripe.calls.map((c) => c.idempotencyKey).sort()).toEqual(ids.map((id) => `autopay:${id}:1`).sort());
    expect(await db.payment.count({ where: { clientId: t.client.id } })).toBe(ids.length);
    expect(await t.credits()).toBe(0);
  });

  // ONE scheduler: what it read at the start of the run is old news by the time it reaches the client's second invoice.
  // Each thing below happens while the first invoice is being charged (inside the Stripe call).
  const meanwhile = async (tag: string, during: (t: Awaited<ReturnType<typeof dueInvoice>>, secondId: string) => Promise<unknown>) => {
    const t = await dueInvoice(tag);
    const two = await t.second();
    const stripe = fakeStripe(paid);
    const first = stripe.deps.charge;
    stripe.deps.charge = async (a) => { if (a.invoiceId === t.sent.id) await during(t, two.id); return first(a); };
    await runAutoPay(stripe.deps, new Date(), t.scope);
    expect(stripe.calls[0]).toMatchObject({ invoiceId: t.sent.id, amountCents: 5000 }); // the first one was charged as usual
    return { t, two, stripe };
  };

  it("paid by e-Transfer after the batch was read: the card is not charged for it", async () => {
    const { t, two, stripe } = await meanwhile("et", (t, id) => recordPayment(t.owner, { invoiceId: id, method: "ETRANSFER", amountCents: 5000 }));
    expect(stripe.calls).toHaveLength(1);
    const inv = await two.inv();
    expect(inv).toMatchObject({ status: "PAID", amountPaidCents: 5000 });
    expect(inv.payments.map((p) => p.method)).toEqual(["ETRANSFER"]);
    expect(inv.autoPayAttempts).toHaveLength(0);
    expect(await t.credits()).toBe(0); // no second $50 kept as credit
  });

  it("auto-pay turned off after the batch was read: nothing more is charged", async () => {
    const { two, stripe } = await meanwhile("wd", (t) => setAutoPay(t.client.id, false, { actorType: "CLIENT", actorClientId: t.client.id }));
    expect(stripe.calls).toHaveLength(1);
    expect(await two.inv()).toMatchObject({ status: "AWAITING_PAYMENT", autoPayState: "STOPPED", amountPaidCents: 0, autoPayAttempts: [] });
  });

  it("card removed after the batch was read: nothing more is charged", async () => {
    const { two, stripe } = await meanwhile("rm", (t) => cardDetached(t.client.cardPaymentMethodId!));
    expect(stripe.calls).toHaveLength(1);
    expect(await two.inv()).toMatchObject({ status: "AWAITING_PAYMENT", autoPayState: "STOPPED", amountPaidCents: 0, autoPayAttempts: [] });
  });

  it("part paid after the batch was read: the card is charged what is left, not what was owed", async () => {
    const { t, two, stripe } = await meanwhile("part", (t, id) => recordPayment(t.owner, { invoiceId: id, method: "ETRANSFER", amountCents: 2000 }));
    expect(stripe.calls).toHaveLength(2);
    expect(stripe.calls[1]).toMatchObject({ invoiceId: two.id, amountCents: 3000, idempotencyKey: `autopay:${two.id}:1` });
    const inv = await two.inv();
    expect(inv).toMatchObject({ status: "PAID", amountPaidCents: 5000 });
    expect(inv.autoPayAttempts.map((a) => a.amountCents)).toEqual([3000]);
    expect(await t.credits()).toBe(0);
  });

  it("a crash between the claim and Stripe: nothing new is started, and the same request is repeated later", async () => {
    const t = await dueInvoice("crash");
    await t.makeDue();
    let dead = true;
    const stripe = fakeStripe(paid);
    const ok = stripe.deps.charge;
    stripe.deps.charge = async (a) => { if (dead) throw new Error("the process died here"); return ok(a); };
    await runAutoPay(stripe.deps, new Date(), t.scope); // claimed, then died before Stripe heard anything
    let inv = await t.inv();
    expect(inv.autoPayAttempts.map((a) => [a.n, a.status, a.amountCents, a.stripePaymentIntentId])).toEqual([[1, "PENDING", 5000, null]]);
    dead = false;
    await runAutoPay(stripe.deps, new Date(), t.scope); // the next run, minutes later: a charge may be in flight, so it starts nothing
    expect(stripe.calls).toHaveLength(0);
    await runAutoPay(stripe.deps, new Date(Date.now() + 11 * 60_000), t.scope); // once the claim is stale: the SAME request
    await runAutoPay(stripe.deps, new Date(Date.now() + 71 * 60_000), t.scope);
    expect(stripe.calls.map((c) => [c.idempotencyKey, c.amountCents])).toEqual([[`autopay:${t.sent.id}:1`, 5000]]);
    inv = await t.inv();
    expect(inv).toMatchObject({ status: "PAID", amountPaidCents: 5000, autoPayState: "PAID" });
    expect(inv.payments).toHaveLength(1);
    expect(inv.autoPayAttempts.map((a) => a.status)).toEqual(["SUCCEEDED"]);
  });

  it("a crash, then the client turns auto-pay off or pays part: the request is not repeated and the owner is told", async () => {
    for (const change of ["off", "part"] as const) {
      const t = await dueInvoice(`crash${change}`);
      await t.makeDue();
      const stripe = fakeStripe(paid);
      stripe.deps.charge = async () => { throw new Error("the process died here"); };
      await runAutoPay(stripe.deps, new Date(), t.scope);
      if (change === "off") await setAutoPay(t.client.id, false, { actorType: "CLIENT", actorClientId: t.client.id });
      else await recordPayment(t.owner, { invoiceId: t.sent.id, method: "ETRANSFER", amountCents: 2000 });
      const later = fakeStripe(paid);
      await runAutoPay(later.deps, new Date(Date.now() + 11 * 60_000), t.scope);
      await runAutoPay(later.deps, new Date(Date.now() + 71 * 60_000), t.scope);
      expect(later.calls).toHaveLength(0);
      const inv = await t.inv();
      expect(inv.autoPayAttempts.map((a) => [a.status, a.failureCode])).toEqual([["FAILED", "unknown"]]); // not stranded as PENDING
      expect(inv).toMatchObject({ status: "AWAITING_PAYMENT", amountPaidCents: change === "part" ? 2000 : 0, autoPayOn: null });
      expect(await db.emailMessage.count({ where: { template: "owner.notice", dedupeKey: { startsWith: `autopay:${inv.autoPayAttempts[0].id}:unknown` } } })).toBe(env.ownerEmails.length);
    }
  });

  it("webhook first, direct answer second: still one payment", async () => {
    const t = await dueInvoice("race");
    await t.makeDue();
    // The create call "times out" (no answer), then the webhook reports success, then the stale attempt is looked at again.
    const stripe = fakeStripe((a, call) => (call === 1 ? { piId: null, status: null, error: { type: "StripeConnectionError" } } : { piId: `pi_${a.attemptId}`, status: "succeeded", amountReceived: a.amountCents }));
    await runAutoPay(stripe.deps, new Date(), t.scope);
    let inv = await t.inv();
    expect(inv.autoPayAttempts.map((a) => a.status)).toEqual(["PENDING"]);
    expect(inv).toMatchObject({ status: "AWAITING_PAYMENT", autoPayState: "SCHEDULED" });
    await runAutoPay(stripe.deps, new Date(), t.scope); // an attempt is in flight: no second charge is started
    expect(stripe.calls).toHaveLength(1);
    expect(await t.emails("autopay.failed")).toHaveLength(0); // no answer is not a decline: the client hears nothing

    // 11 minutes later the same request is repeated with the same idempotency key (Stripe would replay its first answer).
    await runAutoPay(stripe.deps, new Date(Date.now() + 11 * 60_000), t.scope);
    expect(stripe.calls.map((c) => c.idempotencyKey)).toEqual([`autopay:${t.sent.id}:1`, `autopay:${t.sent.id}:1`]);
    await settleAttempt(inv.autoPayAttempts[0].id, { piId: `pi_${inv.autoPayAttempts[0].id}`, status: "succeeded", amountReceived: 5000 }, stripe.deps); // the webhook
    inv = await t.inv();
    expect(inv.payments).toHaveLength(1);
    expect(inv).toMatchObject({ status: "PAID", autoPayState: "PAID" });
    expect(inv.autoPayAttempts).toHaveLength(1);
  });

  it("declined: emails the client, retries after 3 and 7 days, then stops and tells the owner without switching anything off", async () => {
    const t = await dueInvoice("no");
    const today = todayLocal();
    await t.makeDue();
    const stripe = fakeStripe(() => declined);

    await runAutoPay(stripe.deps, new Date(), t.scope);
    let inv = await t.inv();
    expect(inv).toMatchObject({ status: "AWAITING_PAYMENT", autoPayState: "RETRYING" });
    expect(dateOnly(inv.autoPayOn)).toBe(addDays(today, 3));
    expect(inv.autoPayAttempts.map((a) => [a.n, a.status, a.failureCode])).toEqual([[1, "FAILED", "insufficient_funds"]]);
    let mails = await t.emails("autopay.failed");
    expect(mails).toHaveLength(1);
    expect(mails[0].props).toMatchObject({ retryOn: addDays(today, 3), needsAction: false, code: "insufficient_funds", card: "Visa •••• 4242" });
    const text = (await renderMessage(mails[0])).text;
    expect(text).toContain("enough funds");
    expect(text).toMatch(/try again on/);
    expect(text).toContain("Update your card");

    await runAutoPay(stripe.deps, new Date(), t.scope); // same day: the retry isn't due
    expect(stripe.calls).toHaveLength(1);

    await t.makeDue();
    await runAutoPay(stripe.deps, new Date(), t.scope);
    inv = await t.inv();
    expect(dateOnly(inv.autoPayOn)).toBe(addDays(today, 7));
    expect(stripe.calls.map((c) => c.idempotencyKey)).toEqual([`autopay:${t.sent.id}:1`, `autopay:${t.sent.id}:2`]);
    expect(await db.emailMessage.count({ where: { template: "owner.notice", dedupeKey: { startsWith: `autopay:${t.sent.id}:stopped` } } })).toBe(0);

    await t.makeDue();
    await runAutoPay(stripe.deps, new Date(), t.scope);
    inv = await t.inv();
    expect(inv).toMatchObject({ status: "AWAITING_PAYMENT", autoPayState: "FAILED", autoPayOn: null, amountPaidCents: 0 });
    expect(inv.autoPayAttempts.map((a) => a.status)).toEqual(["FAILED", "FAILED", "FAILED"]);
    mails = await t.emails("autopay.failed");
    expect(mails).toHaveLength(3);
    expect((await renderMessage(mails.find((m) => (m.props as { retryOn: string | null }).retryOn === null)!)).text).toMatch(/won.t try this invoice again/);
    expect(await db.emailMessage.count({ where: { template: "owner.notice", dedupeKey: { startsWith: `autopay:${t.sent.id}:stopped` } } })).toBe(env.ownerEmails.length);
    expect((await db.client.findUniqueOrThrow({ where: { id: t.client.id } })).autoPayConsentAt).not.toBeNull(); // nothing turned off silently

    await runAutoPay(stripe.deps, new Date(), t.scope);
    expect(stripe.calls).toHaveLength(3); // and no fourth try
  });

  it("bank wants the client to approve: no retry, a pay link instead", async () => {
    const t = await dueInvoice("sca");
    await t.makeDue();
    const stripe = fakeStripe(() => ({ piId: "pi_sca", status: "requires_payment_method", error: { type: "StripeCardError", code: "authentication_required" } }));
    await runAutoPay(stripe.deps, new Date(), t.scope);
    const inv = await t.inv();
    expect(inv).toMatchObject({ status: "AWAITING_PAYMENT", autoPayState: "NEEDS_ACTION", autoPayOn: null });
    expect(inv.autoPayAttempts.map((a) => a.status)).toEqual(["REQUIRES_ACTION"]);
    const [mail] = await t.emails("autopay.failed");
    expect(mail.props).toMatchObject({ needsAction: true, retryOn: null });
    expect((await renderMessage(mail)).text).toMatch(/pay from the invoice page/);
  });

  it("Stripe rejecting the request stops quietly: the owner is told, the client is not", async () => {
    const t = await dueInvoice("bad");
    await t.makeDue();
    const stripe = fakeStripe(() => ({ piId: null, status: null, error: { type: "StripeInvalidRequestError", code: "resource_missing", message: "No such PaymentMethod" } }));
    await runAutoPay(stripe.deps, new Date(), t.scope);
    const inv = await t.inv();
    expect(inv).toMatchObject({ status: "AWAITING_PAYMENT", autoPayState: "FAILED", autoPayOn: null });
    expect(await t.emails("autopay.failed")).toHaveLength(0);
    expect(await db.emailMessage.count({ where: { template: "owner.notice", dedupeKey: { startsWith: `autopay:${inv.autoPayAttempts[0].id}:resource_missing` } } })).toBe(env.ownerEmails.length);
  });

  it("turning auto-pay off releases invoices already scheduled; only the client can turn it on", async () => {
    const t = await dueInvoice("off");
    await t.makeDue();
    await setAutoPay(t.client.id, false, { actorType: "USER", actorUserId: t.owner.id });
    expect(await t.inv()).toMatchObject({ status: "AWAITING_PAYMENT", autoPayState: "STOPPED", autoPayOn: null });
    const stripe = fakeStripe(() => declined);
    await runAutoPay(stripe.deps, new Date(), t.scope);
    expect(stripe.calls).toHaveLength(0);
    await expect(setAutoPay(t.client.id, true, { actorType: "USER", actorUserId: t.owner.id })).rejects.toThrow();
    await setAutoPay(t.client.id, true, { actorType: "CLIENT", actorClientId: t.client.id });
    expect((await db.client.findUniqueOrThrow({ where: { id: t.client.id } })).autoPayConsentSource).toBe("hub");
    expect((await t.inv()).autoPayState).toBe("STOPPED"); // turning it back on never revives an old invoice
  });

  it("webhook: signature checked, a failed charge settles once, a detached card and a dispute are handled", async () => {
    // Events are signed here with a test secret (local crypto, as Stripe's own test helper does); Stripe is not contacted.
    const hook = (type: string, object: object, secret = "whsec_test") => {
      const payload = JSON.stringify({ id: `evt_${type}`, object: "event", type, data: { object } });
      const sig = new Stripe("sk_test_fake_never_sent").webhooks.generateTestHeaderString({ payload, secret });
      return POST(new Request("http://localhost/api/stripe/webhook", { method: "POST", body: payload, headers: { "stripe-signature": sig } }));
    };
    const t = await dueInvoice("hook");
    await t.makeDue();
    const stripe = fakeStripe(() => ({ piId: null, status: null, error: { type: "StripeConnectionError" } })); // the direct answer never came
    await runAutoPay(stripe.deps, new Date(), t.scope);
    const attemptId = (await t.inv()).autoPayAttempts[0].id;
    const failed = { id: "pi_hook", object: "payment_intent", status: "requires_payment_method", amount_received: 0, metadata: { autoPayAttemptId: attemptId }, last_payment_error: { code: "card_declined", decline_code: "expired_card", message: "Your card has expired." } };

    expect((await hook("payment_intent.payment_failed", failed, "whsec_wrong")).status).toBe(400);
    expect((await t.inv()).autoPayAttempts[0].status).toBe("PENDING"); // a forged event changes nothing
    expect((await hook("payment_intent.payment_failed", failed)).status).toBe(200);
    expect((await hook("payment_intent.payment_failed", failed)).status).toBe(200); // Stripe delivers twice
    let inv = await t.inv();
    expect(inv.autoPayState).toBe("RETRYING");
    expect(inv.autoPayAttempts[0]).toMatchObject({ status: "FAILED", failureCode: "expired_card", stripePaymentIntentId: "pi_hook" });
    expect(await t.emails("autopay.failed")).toHaveLength(1);

    expect((await hook("payment_method.detached", { id: t.client.cardPaymentMethodId, object: "payment_method" })).status).toBe(200);
    expect(await db.client.findUniqueOrThrow({ where: { id: t.client.id } })).toMatchObject({ cardPaymentMethodId: null, cardLast4: null, autoPayConsentAt: null });
    inv = await t.inv();
    expect(inv).toMatchObject({ autoPayState: "STOPPED", autoPayOn: null });

    const dispute = { id: `dp_${attemptId}`, object: "dispute", amount: 5000, reason: "fraudulent", payment_intent: null };
    expect((await hook("charge.dispute.created", dispute)).status).toBe(200);
    expect((await hook("charge.dispute.created", dispute)).status).toBe(200);
    expect(await db.emailMessage.count({ where: { template: "owner.notice", dedupeKey: { startsWith: `dispute:dp_${attemptId}:` } } })).toBe(env.ownerEmails.length);
  });

  // ---------- terms 14.4: "We email the invoice before the charge" ----------

  it("Mark as sent emails nobody, so it schedules no charge: the invoice is paid the usual way", async () => {
    const t = await autoPayClient("mark");
    const draft = await t.draft();
    await markSent(t.owner, draft.id);
    const inv = await db.invoice.findUniqueOrThrow({ where: { id: draft.id } });
    expect(inv).toMatchObject({ status: "AWAITING_PAYMENT", autoPayState: null, autoPayOn: null });
    expect(await db.emailMessage.count({ where: { clientId: t.client.id } })).toBe(0);
    // Even emailed later (Send on an issued invoice), it stays paid the usual way: the email promises no charge.
    await sendInvoice(t.owner, draft.id);
    await delivered(draft.id);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: draft.id } })).autoPayState).toBeNull();
    const [mail] = await db.emailMessage.findMany({ where: { template: "invoice.sent", entityId: draft.id } });
    expect((await renderMessage(mail)).text).not.toContain("charge your");
    const stripe = fakeStripe(paid);
    await runAutoPay(stripe.deps, new Date(Date.now() + 40 * 86_400_000), { clientId: t.client.id });
    expect(stripe.calls).toHaveLength(0);
  });

  it("a client with no email address: an invoice issued for them schedules no charge", async () => {
    const t = await autoPayClient("nomail", "");
    const draft = await t.draft();
    // As the instalment run and invoice-on-Done issue one: by the system, which sends to whoever there is (here nobody).
    await db.$transaction((tx) => sendInvoice({ id: null, businessId: bid }, draft.id, tx));
    expect(await db.invoice.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({ status: "AWAITING_PAYMENT", autoPayState: null, autoPayOn: null });
    expect(await db.emailMessage.count({ where: { entityId: draft.id } })).toBe(0);
  });

  it("the invoice email bounced after sending: the card is not charged, and the owner is told once", async () => {
    const t = await dueInvoice("bounce");
    await t.makeDue();
    await db.client.update({ where: { id: t.client.id }, data: { emailBouncedAt: new Date() } }); // what a bounce report does
    const stripe = fakeStripe(paid);
    await runAutoPay(stripe.deps, new Date(), t.scope);
    await runAutoPay(stripe.deps, new Date(), t.scope);
    expect(stripe.calls).toHaveLength(0);
    expect(await t.inv()).toMatchObject({ status: "AWAITING_PAYMENT", amountPaidCents: 0, autoPayState: "STOPPED", autoPayOn: null, autoPayAttempts: [] });
    const told = await notices(`autopay:${t.sent.id}:not-emailed`);
    expect(told).toHaveLength(env.ownerEmails.length);
    expect(told[0].props).toMatchObject({ title: `Card not charged: Otto ${t.client.lastName}, invoice #${t.sent.number}`, path: `/invoices/${t.sent.id}` });
    expect((told[0].props as { body: string }).body).toMatch(/Visa •••• 4242 was not charged \$50 for invoice #\d+: the invoice email to Otto \S+ bounced, and a card is only charged/);
    // The address fixed and the invoice sent again: still paid the usual way, never charged behind their back.
    await db.client.update({ where: { id: t.client.id }, data: { emailBouncedAt: null } });
    await runAutoPay(stripe.deps, new Date(), t.scope);
    expect(stripe.calls).toHaveLength(0);
  });

  it("a retry after a decline is not charged either once the address has bounced", async () => {
    const t = await dueInvoice("bounce2");
    await t.makeDue();
    const stripe = fakeStripe((a, call) => (call === 1 ? declined : paid(a)));
    await runAutoPay(stripe.deps, new Date(), t.scope);
    expect((await t.inv()).autoPayState).toBe("RETRYING");
    await db.client.update({ where: { id: t.client.id }, data: { emailBouncedAt: new Date() } });
    await t.makeDue();
    await runAutoPay(stripe.deps, new Date(), t.scope);
    expect(stripe.calls).toHaveLength(1);
    expect(await t.inv()).toMatchObject({ status: "AWAITING_PAYMENT", autoPayState: "STOPPED", amountPaidCents: 0 });
    expect(await notices(`autopay:${t.sent.id}:not-emailed`)).toHaveLength(env.ownerEmails.length);
  });

  it("charged only once the invoice email has really gone: waits while it is queued, stops if it never went", async () => {
    const t = await dueInvoice("queued");
    await t.makeDue();
    const mail = { template: "invoice.sent", entityId: t.sent.id };
    await db.emailMessage.updateMany({ where: mail, data: { status: "QUEUED", sentAt: null } }); // the outbox hasn't got to it
    const stripe = fakeStripe(paid);
    await runAutoPay(stripe.deps, new Date(), t.scope);
    expect(stripe.calls).toHaveLength(0);
    expect(await t.inv()).toMatchObject({ autoPayState: "SCHEDULED", autoPayAttempts: [] }); // still waiting, nobody alarmed
    expect(await notices(`autopay:${t.sent.id}:not-emailed`)).toHaveLength(0);

    // It went as part of the "all done" email instead (invoice on Done): that counts, the card is charged.
    await db.emailMessage.deleteMany({ where: mail });
    await db.emailMessage.create({ data: { businessId: bid, template: "visit.done", to: t.client.email, subject: "All done", props: { visitId: "none", invoiceId: t.sent.id, auto: true }, status: "SENT", sentAt: new Date(), clientId: t.client.id, entityType: "Visit", entityId: "none" } });
    await runAutoPay(stripe.deps, new Date(), t.scope);
    expect(stripe.calls).toHaveLength(1);
    expect(await t.inv()).toMatchObject({ status: "PAID", autoPayState: "PAID" });

    // The mail server gave up on it (not a bounce: an outage), so the client never saw the invoice.
    const u = await dueInvoice("unsent");
    await u.makeDue();
    await db.emailMessage.updateMany({ where: { template: "invoice.sent", entityId: u.sent.id }, data: { status: "FAILED", sentAt: null, lastError: "Error: connect ETIMEDOUT" } });
    await runAutoPay(stripe.deps, new Date(), u.scope);
    expect(stripe.calls).toHaveLength(1);
    expect(await u.inv()).toMatchObject({ status: "AWAITING_PAYMENT", autoPayState: "STOPPED", autoPayOn: null, autoPayAttempts: [] });
    const [told] = await notices(`autopay:${u.sent.id}:not-emailed`);
    expect((told.props as { body: string }).body).toContain("was never sent");
  });

  it("invoices go to a billing contact whose copy bounced: not charged; the client's own dead address doesn't matter when the contact got it", async () => {
    const t = await autoPayClient("contact");
    await db.clientContact.create({ data: { businessId: bid, clientId: t.client.id, firstName: "Accounts", email: `accounts-${t.client.lastName}@example.com`, isBilling: true } });
    const to = `accounts-${t.client.lastName}@example.com`;
    const send = async () => {
      const d = await t.draft();
      await sendInvoice(t.owner, d.id);
      await delivered(d.id);
      await db.invoice.update({ where: { id: d.id }, data: { autoPayOn: toDbDate(todayLocal()) } });
      return d.id;
    };
    const first = await send();
    expect(await db.emailMessage.findFirstOrThrow({ where: { template: "invoice.sent", entityId: first } })).toMatchObject({ to });
    await db.client.update({ where: { id: t.client.id }, data: { emailBouncedAt: new Date() } }); // their own address is dead; the invoice didn't go there
    const stripe = fakeStripe(paid);
    await runAutoPay(stripe.deps, new Date(), { clientId: t.client.id });
    expect(stripe.calls.map((c) => c.invoiceId)).toEqual([first]);

    const second = await send();
    await db.emailMessage.updateMany({ where: { template: "invoice.sent", entityId: second }, data: { status: "FAILED", lastError: "bounced: 5.1.1" } }); // what a bounce report does
    await runAutoPay(stripe.deps, new Date(), { clientId: t.client.id });
    expect(stripe.calls).toHaveLength(1);
    expect(await db.invoice.findUniqueOrThrow({ where: { id: second } })).toMatchObject({ status: "AWAITING_PAYMENT", autoPayState: "STOPPED" });
    // And the next invoice for that contact is not scheduled at all while their address is dead.
    const third = await t.draft();
    await sendInvoice(t.owner, third.id);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: third.id } })).autoPayState).toBeNull();
  });

  // ---------- a Checkout page open on the invoice while the card is charged ----------

  it("a Checkout page opened before the charge is closed first, so it can't be paid as well", async () => {
    const t = await dueInvoice("cs1");
    await t.makeDue();
    const open = [{ id: "cs_open_pay_page", status: "open" }, { id: "cs_gone", status: "expired" }];
    const stripe = fakeStripe(paid, open);
    await runAutoPay(stripe.deps, new Date(), t.scope);
    expect(stripe.log).toEqual(["expire cs_open_pay_page", "charge"]); // closed BEFORE the card is charged
    expect(open[0].status).toBe("expired"); // Stripe takes no payment on an expired session: no second $50
    const inv = await t.inv();
    expect(inv).toMatchObject({ status: "PAID", amountPaidCents: 5000, autoPayState: "PAID" });
    expect(inv.payments).toHaveLength(1);
    expect(await t.credits()).toBe(0);
  });

  it("a Checkout paid just before the charge (its webhook not here yet): the card is not charged as well", async () => {
    for (const how of ["complete", "completes as we close it"] as const) {
      const t = await dueInvoice(how === "complete" ? "cs2" : "cs3");
      await t.makeDue();
      const session = { id: `cs_${t.sent.id}`, status: how === "complete" ? "complete" : "open" };
      const stripe = fakeStripe(paid, [session], "complete"); // Stripe refuses to expire a session that was just paid
      await runAutoPay(stripe.deps, new Date(), t.scope);
      expect(stripe.calls).toHaveLength(0);
      let inv = await t.inv();
      expect(inv).toMatchObject({ status: "AWAITING_PAYMENT", amountPaidCents: 0, autoPayAttempts: [] }); // the claim is withdrawn: nothing left pending
      // The webhook lands (recorded exactly as the webhook route records it).
      await recordPayment({ id: null, businessId: bid }, { invoiceId: t.sent.id, method: "CARD", amountCents: 5000, stripePaymentIntentId: `pi_${session.id}`, stripeCheckoutSessionId: session.id, reference: "Stripe" });
      await runAutoPay(stripe.deps, new Date(), t.scope);
      await runAutoPay(stripe.deps, new Date(Date.now() + 3 * 3_600_000), t.scope);
      expect(stripe.calls).toHaveLength(0);
      inv = await t.inv();
      expect(inv).toMatchObject({ status: "PAID", amountPaidCents: 5000 }); // $50 for a $50 invoice
      expect(inv.payments.map((p) => [p.method, p.amountCents])).toEqual([["CARD", 5000]]);
      expect(await t.credits()).toBe(0);
      expect(await t.emails("autopay.failed")).toHaveLength(0);
    }
  });

  it("a part payment by Checkout that is already on the invoice doesn't hold the rest back", async () => {
    const t = await dueInvoice("cs4");
    await t.makeDue();
    await recordPayment({ id: null, businessId: bid }, { invoiceId: t.sent.id, method: "CARD", amountCents: 2000, stripePaymentIntentId: `pi_part_${t.sent.id}`, stripeCheckoutSessionId: `cs_part_${t.sent.id}`, reference: "Stripe" });
    const stripe = fakeStripe(paid, [{ id: `cs_part_${t.sent.id}`, status: "complete" }]);
    await runAutoPay(stripe.deps, new Date(), t.scope);
    expect(stripe.calls.map((c) => c.amountCents)).toEqual([3000]);
    expect(await t.inv()).toMatchObject({ status: "PAID", amountPaidCents: 5000 });
    expect(await t.credits()).toBe(0);
  });

  it("a crash after the claim, then a Checkout is paid: the old request is not repeated on top of it", async () => {
    const t = await dueInvoice("cs5");
    await t.makeDue();
    const dead = fakeStripe(paid);
    dead.deps.charge = async () => { throw new Error("the process died here"); };
    await runAutoPay(dead.deps, new Date(), t.scope);
    const later = fakeStripe(paid, [{ id: `cs_${t.sent.id}`, status: "complete" }]);
    await runAutoPay(later.deps, new Date(Date.now() + 11 * 60_000), t.scope);
    expect(later.calls).toHaveLength(0);
    expect((await t.inv()).autoPayAttempts.map((a) => a.status)).toEqual(["PENDING"]); // kept: Stripe may have heard the first request
  });

  // Review 32. The real Stripe listing (stripe.ts checkoutsFor), with Stripe's list answering as Stripe does: by `created`.
  it("a bank debit paid on Checkout days ago, still clearing: the card is not charged on top of it; one that failed doesn't hold it back", async () => {
    const ago = (h: number) => Math.floor(Date.now() / 1000) - h * 3600;
    for (const pi of ["processing", "requires_payment_method"] as const) {
      const t = await dueInvoice(pi === "processing" ? "debit1" : "debit2");
      await t.makeDue();
      await db.invoice.update({ where: { id: t.sent.id }, data: { createdAt: new Date(ago(72) * 1000) } }); // sent three days ago
      // Paid from its own pay page, or by "Pay all" with another invoice (Stripe metadata `alloc`).
      const session = { id: `cs_debit_${t.sent.id}`, status: "complete", payment_status: "unpaid", created: ago(26), metadata: pi === "processing" ? { alloc: `inv_other:1500,${t.sent.id}:5000` } : { invoiceId: t.sent.id }, payment_intent: { id: `pi_debit_${t.sent.id}`, status: pi } };
      const list = vi.spyOn(stripe().checkout.sessions, "list").mockImplementation(((p: { created: { gte: number }; expand: string[] }) => (async function* () {
        expect(p.expand).toEqual(["data.payment_intent"]); // without it payment_intent is only an id: a failed debit would hold the charge forever
        if (session.created >= p.created.gte) yield session;
      })()) as never);
      const s = fakeStripe(paid);
      await runAutoPay({ ...s.deps, checkouts: checkoutsFor, expire: expireCheckout }, new Date(), t.scope);
      list.mockRestore();
      // Still clearing: the client has paid, the money just isn't here yet. Failed: nothing was paid, so the card is.
      expect(s.calls.map((c) => c.amountCents)).toEqual(pi === "processing" ? [] : [5000]);
      expect((await t.inv()).autoPayAttempts.map((a) => a.status)).toEqual(pi === "processing" ? [] : ["SUCCEEDED"]);
    }
  });

  it("Stripe errors while closing Checkout pages: nothing was charged, so the claim is withdrawn and the next run charges what's left", async () => {
    const t = await dueInvoice("cserr");
    await t.makeDue();
    const down = fakeStripe(paid, [{ id: `cs_${t.sent.id}`, status: "open" }]);
    down.deps.expire = async () => { throw new Error("Stripe: too many requests"); };
    await runAutoPay(down.deps, new Date(), t.scope);
    expect(down.calls).toHaveLength(0);
    // Before the next run, the client pays part by e-Transfer.
    await recordPayment(t.owner, { invoiceId: t.sent.id, method: "ETRANSFER", amountCents: 2000 });
    const up = fakeStripe(paid);
    await runAutoPay(up.deps, new Date(Date.now() + 11 * 60_000), t.scope);
    expect(up.calls.map((c) => c.amountCents)).toEqual([3000]);
    expect(await t.inv()).toMatchObject({ status: "PAID", autoPayState: "PAID" });
    expect(await notices(`autopay:`).then((n) => n.filter((m) => (m.props as { path: string }).path === `/invoices/${t.sent.id}`))).toEqual([]); // no "Check Stripe"
  });

  it("Stripe keeps erroring while closing Checkout pages: after a day of tries the owner is told and the invoice is collected the usual way", async () => {
    const t = await dueInvoice("cserr2");
    await db.invoice.update({ where: { id: t.sent.id }, data: { autoPayOn: toDbDate(addDays(todayLocal(), -1)) } }); // due since yesterday
    const down = fakeStripe(paid, [{ id: `cs_${t.sent.id}`, status: "open" }]);
    down.deps.checkouts = async () => { throw new Error("Stripe: this key can't list Checkout sessions"); };
    await runAutoPay(down.deps, new Date(), t.scope); // one error is not a day of them (review 34)
    expect(await t.inv()).toMatchObject({ autoPayState: "SCHEDULED", autoPayAttempts: [] });
    expect(await notices(`autopay:${t.sent.id}:check`)).toHaveLength(0);
    await runAutoPay(down.deps, new Date(Date.now() + 25 * 3_600_000), t.scope); // still erroring a day later
    expect(down.calls).toHaveLength(0);
    expect(await t.inv()).toMatchObject({ status: "AWAITING_PAYMENT", autoPayState: "FAILED", autoPayOn: null, autoPayAttempts: [] });
    const [n] = await notices(`autopay:${t.sent.id}:check`);
    expect((n.props as { title: string }).title).toContain("Check Stripe");
    await runAutoPay(down.deps, new Date(Date.now() + 26 * 3_600_000), t.scope); // stopped: not tried again, not told twice
    expect(await notices(`autopay:${t.sent.id}:check`)).toHaveLength(env.ownerEmails.length);
  });

  it("no opt-in, no auto-pay: the invoice asks for payment as usual", async () => {
    const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
    const id = `plain${Date.now().toString(36)}`;
    // A saved card without the opt-in is not consent to be charged.
    const client = await db.client.create({ data: { businessId: bid, firstName: "Pat", lastName: id, email: `autopay-${id}@example.com`, source: "MANUAL", stripeCustomerId: `cus_${id}`, cardPaymentMethodId: `pm_${id}`, cardBrand: "visa", cardLast4: "4242" } });
    const draft = await createCustomInvoice(owner, { clientId: client.id, subject: "Snow clearing", lines: [{ name: "Driveway", quantity: 1, unitPriceCents: 5000 }] });
    await sendInvoice(owner, draft.id);
    const inv = await db.invoice.findUniqueOrThrow({ where: { id: draft.id } });
    expect(inv).toMatchObject({ status: "AWAITING_PAYMENT", autoPayState: null, autoPayOn: null });
    const [mail] = await db.emailMessage.findMany({ where: { template: "invoice.sent", entityId: draft.id } });
    expect((await renderMessage(mail)).text).not.toContain("charge your");
  });
});
