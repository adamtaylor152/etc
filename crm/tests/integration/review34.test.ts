// Review 34: stuckChecking (PR 220). Stripe is faked, as in autopay.test.ts.
import pg from "pg";
import { TZDate } from "@date-fns/tz";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChargeResult } from "@/server/billing/autopay";
import { addDays, todayLocal, TZ } from "@/server/dates";
import { db } from "@/server/db";
import { runAutoPay, type AutoPayDeps } from "@/server/ops/autopay";
import { createCustomInvoice, sendInvoice } from "@/server/ops/invoices";

type Args = Parameters<AutoPayDeps["charge"]>[0];
type Session = { id: string; status: string; failed?: boolean };
const paid = (a: Args): ChargeResult => ({ piId: `pi_${a.attemptId}`, status: "succeeded", amountReceived: a.amountCents });
function fakeStripe(checkouts: () => Promise<Session[]>, charge: (a: Args) => Promise<ChargeResult> = async (a) => paid(a)) {
  const calls: Args[] = [];
  const deps: AutoPayDeps = {
    charge: async (a) => { calls.push(a); return charge(a); },
    fee: async () => 175, retrieve: async (id) => ({ piId: id, status: "succeeded" }), cancel: async () => {},
    checkouts: async () => checkouts(), expire: async () => "expired",
  };
  return { calls, deps };
}
/** Freezes the next statement matching `re` until release() (as autopay.test.ts). */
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
/** 08:05 in Calgary on day `d` (YYYY-MM-DD): the scheduler's first auto-pay run of that day (it runs 08:00 to 19:59). */
const morningOf = (d: string) => { const [y, m, dd] = d.split("-").map(Number); return new Date(new TZDate(y, m - 1, dd, 8, 5, 0, TZ).getTime()); };

// A business of its own: autopay.test.ts sets the shared one's settings in parallel. "0 = same day" is an allowed grace.
let bid: string, keyBefore: string | undefined;
beforeAll(async () => {
  bid = (await db.business.create({ data: { slug: `r34-${Date.now().toString(36)}`, name: "R34", settings: { autoPay: true, autoPayGraceDays: 0 } } })).id;
  await db.user.create({ data: { businessId: bid, email: `owner-${bid}@example.test`, name: "Owner", role: "OWNER" } });
  keyBefore = process.env.STRIPE_SECRET_KEY;
  process.env.STRIPE_SECRET_KEY = "sk_test_fake_never_sent";
});
afterAll(() => { if (keyBefore === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = keyBefore; });

/** An auto-pay client's $50 invoice, sent today due on receipt (grace 0): its card is charged today. Email delivered. */
async function sentToday(tag: string) {
  const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
  const id = `${tag}${Date.now().toString(36)}`;
  const client = await db.client.create({
    data: {
      businessId: bid, firstName: "Otto", lastName: id, email: `r34-${id}@example.com`, source: "MANUAL",
      stripeCustomerId: `cus_${id}`, cardPaymentMethodId: `pm_${id}`, cardBrand: "visa", cardLast4: "4242", cardExpMonth: 4, cardExpYear: 2030, cardSavedAt: new Date(),
      autoPayConsentAt: new Date(), autoPayConsentSource: "hub",
    },
  });
  const draft = await createCustomInvoice(owner, { clientId: client.id, subject: "Snow clearing", lines: [{ name: "Driveway", quantity: 1, unitPriceCents: 5000 }] });
  await db.invoice.update({ where: { id: draft.id }, data: { paymentTerms: "DUE_ON_RECEIPT" } });
  await sendInvoice(owner, draft.id);
  await db.emailMessage.updateMany({ where: { template: "invoice.sent", entityId: draft.id }, data: { status: "SENT", sentAt: new Date() } });
  const inv = () => db.invoice.findUniqueOrThrow({ where: { id: draft.id }, include: { payments: true, autoPayAttempts: true } });
  const checkNotices = () => db.emailMessage.findMany({ where: { template: "owner.notice", dedupeKey: { startsWith: `autopay:${draft.id}:check` } } });
  return { id: draft.id, scope: { clientId: client.id }, inv, checkNotices };
}

describe("Review 34: stuckChecking", () => {
  it("an invoice sent after the day's last auto-pay run: ONE Stripe hiccup on its first-ever check stops auto-pay for good", async () => {
    const t = await sentToday("late");
    const tomorrow = addDays(todayLocal(), 1);
    expect((await t.inv()).autoPayState).toBe("SCHEDULED"); // charge date today; sent at, say, 20:30, after the last run (19:xx)
    // Tomorrow 08:05: the first time auto-pay ever looks at it. Stripe answers 429 once.
    let n = 0;
    const s = fakeStripe(async () => { if (n++ === 0) throw new Error("Stripe: too many requests"); return []; });
    await runAutoPay(s.deps, morningOf(tomorrow), t.scope);
    // Stripe is fine again at 09:05.
    await runAutoPay(s.deps, new Date(morningOf(tomorrow).getTime() + 3_600_000), t.scope);
    // Expected: one error is not "a day of errors"; the 09:05 run charges $50.
    expect(s.calls.map((c) => c.amountCents)).toEqual([5000]);
    expect(await t.inv()).toMatchObject({ status: "PAID", autoPayState: "PAID" });
    expect(await t.checkNotices()).toEqual([]);
  });

  it("held for a bank debit that was clearing (218): the debit fails, then ONE Stripe hiccup stops auto-pay for good", async () => {
    const t = await sentToday("held");
    const tomorrow = addDays(todayLocal(), 1);
    // The charge day: a Checkout bank debit for it is still clearing, so the card is not charged on top (held).
    const clearing = fakeStripe(async () => [{ id: `cs_debit_${t.id}`, status: "complete" }]);
    await runAutoPay(clearing.deps, new Date(), t.scope);
    expect(clearing.calls).toHaveLength(0);
    expect((await t.inv()).autoPayState).toBe("SCHEDULED");
    // Next morning the debit has failed; the first listing that morning gets a 500, the next one is fine.
    let n = 0;
    const s = fakeStripe(async () => { if (n++ === 0) throw new Error("Stripe: an error occurred with our connection"); return [{ id: `cs_debit_${t.id}`, status: "complete", failed: true }]; });
    await runAutoPay(s.deps, morningOf(tomorrow), t.scope);
    await runAutoPay(s.deps, new Date(morningOf(tomorrow).getTime() + 3_600_000), t.scope);
    expect(s.calls.map((c) => c.amountCents)).toEqual([5000]);
    expect(await t.inv()).toMatchObject({ status: "PAID", autoPayState: "PAID" });
  });

  it("two schedulers: one errors and stops the invoice while the other is charging it; the owner is told the card was NOT charged, and it was", async () => {
    const t = await sentToday("race");
    const at = morningOf(addDays(todayLocal(), 1));
    await db.invoice.update({ where: { id: t.id }, data: { autoPayCheckErrorAt: new Date(at.getTime() - 25 * 3_600_000) } }); // erroring for a day
    // Scheduler A: Stripe errors on the listing; A is frozen just as stuckChecking goes to stop the invoice.
    const a = fakeStripe(async () => { throw new Error("Stripe: too many requests"); });
    const fA = freezeAt(/"autoPayCheckErrorAt" AS since/);
    const runA = runAutoPay(a.deps, at, t.scope);
    await fA.reached; // A's claim is already withdrawn
    // Scheduler B: claims, lists fine, and its charge is in flight at Stripe.
    let charged!: () => void, answer!: (r: ChargeResult) => void;
    const inFlight = new Promise<void>((r) => { charged = r; }), reply = new Promise<ChargeResult>((r) => { answer = r; });
    const b = fakeStripe(async () => [], async () => { charged(); return reply; });
    const runB = runAutoPay(b.deps, at, t.scope);
    await inFlight;
    fA.release();
    await runA; // A: FAILED + "Check Stripe ... the card was not charged ... collect it another way"
    answer(paid(b.calls[0]));
    await runB;
    const inv = await t.inv();
    expect(inv.payments.map((p) => p.amountCents)).toEqual([5000]); // the card WAS charged $50
    // Expected: no notice telling the owner it wasn't, and to collect it another way.
    expect((await t.checkNotices()).map((m) => (m.props as { body: string }).body)).toEqual([]);
  });
});
