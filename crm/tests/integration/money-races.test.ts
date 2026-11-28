// Money transactions racing each other, against a real database. Each test stops one transaction at a fixed point
// (right after a read, or while a card refund is "at Stripe") and runs the other one to the end, or until it waits on
// the first. No timing luck: each pause waits for that state. The rule they check: invoice rows, then payment rows
// (a refund, payment delete or merge starts from its payment row), then credit rows; and a write to a row read earlier
// either holds that row's lock or is conditional on what was read, so the loser gets "changed, try again".
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveClient } from "@/server/clients";
import { businessId, db, type Tx } from "@/server/db";
import { mergeClients } from "@/server/ops/client-import";
import { createCustomInvoice, markSent, recordPayment, sendInvoice, setBadDebt, updateDraftInvoice, voidInvoice } from "@/server/ops/invoices";
import { approveQuote, convertQuote, createQuote, sendQuote, updateQuote } from "@/server/ops/quotes";
import { refundPayment, syncStripeRefund } from "@/server/ops/refunds";

const tag = () => Math.random().toString(36).slice(2, 10);
async function setup() {
  const bid = await businessId();
  const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
  const t = tag();
  const clientId = await saveClient(owner, {
    firstName: "Race", lastName: `Money${t}`, emails: [{ address: `race-${t}@example.test`, label: "Main" }], phones: [], tags: [], contacts: [],
    followUpQuotes: false, followUpInvoices: false, visitReminders: false, marketingOptOut: true, smsOptIn: false, doNotService: false, property: { formatted: `${t} Race Rd SW, Calgary` },
  });
  return { bid, owner, clientId };
}
type S = Awaited<ReturnType<typeof setup>>;
const invoice = (s: S, cents: number, subject = "Work", jobId?: string) => createCustomInvoice(s.owner, { clientId: s.clientId, jobId, subject, lines: [{ name: subject, quantity: 1, unitPriceCents: cents }] });

/** Resolves once another connection is waiting on a lock held by backend `pid`. */
function blockedBy(pid: number) {
  let done = false;
  const wait = (async () => {
    while (!done) {
      const [{ n }] = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
      if (n) return;
      await new Promise((r) => setTimeout(r, 20));
    }
  })();
  return { wait, stop: () => { done = true; } };
}
type Outcome = { ok: true; v: unknown } | { ok: false; e: unknown };
/** Run `other` while backend `pid` is paused: until it finishes, or until it waits on `pid`. `outcome` settles later. */
async function runAgainst(pid: number, other: () => Promise<unknown>) {
  const outcome: Promise<Outcome> = other().then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e }));
  const blocked = blockedBy(pid);
  await Promise.race([outcome, blocked.wait]);
  blocked.stop();
  return { outcome };
}

const bind = <T extends object>(t: T, k: string | symbol) => { const v = Reflect.get(t, k); return typeof v === "function" ? v.bind(t) : v; };
/**
 * The next db.$transaction(fn) runs as usual, except that it stops once and calls `during(pid)` (pid: its connection):
 * right after its first `tx[model][method]` call returns, or before `fn` starts when `at` is left out.
 */
function pauseNextTransaction(during: (pid: number) => Promise<unknown>, at?: { model: string; method: string }) {
  const real = db.$transaction.bind(db) as (fn: (tx: Tx) => Promise<unknown>, o?: object) => Promise<unknown>;
  vi.spyOn(db, "$transaction").mockImplementationOnce(((fn: (tx: Tx) => Promise<unknown>, o?: object) => real(async (tx) => {
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid()::int AS pid`;
    if (!at) { await during(pid); return fn(tx); }
    let paused = false;
    const model = new Proxy(Reflect.get(tx, at.model) as object, { get: (m, k) => (k !== at.method || paused ? bind(m, k) : async (...a: unknown[]) => {
      const read = await (Reflect.get(m, k) as (...x: unknown[]) => Promise<unknown>).apply(m, a);
      paused = true;
      await during(pid);
      return read;
    }) });
    return fn(new Proxy(tx, { get: (t, k) => (k === at.model ? model : bind(t, k)) }) as Tx);
  }, { timeout: 30_000, ...o })) as never);
}
afterEach(() => { vi.restoreAllMocks(); });

/** A $1,000 quote with a 50% deposit, approved and booked; the deposit paid in full by card. */
async function paidDeposit(s: S) {
  const line = { name: "Clean-up", quantity: 1, unitPriceCents: 100000, isOptional: false, isSelected: true };
  const q = await createQuote(s.owner, { clientId: s.clientId, title: "Race", lines: [line] });
  await updateQuote(s.owner, q.id, { title: "Race", validUntil: null, discount: { type: "FIXED", value: 0 }, lines: [line], deposit: { type: "PERCENT", value: 50, required: true } });
  await sendQuote(s.owner, q.id);
  await approveQuote(q.id, { name: "Tester", selected: [], ip: null });
  const deposit = await db.invoice.findFirstOrThrow({ where: { kind: "DEPOSIT", quoteId: q.id } });
  const job = await convertQuote(s.owner, q.id, { date: null, billingType: "PER_VISIT", skipDeposit: true });
  const pay = (await recordPayment({ id: null, businessId: s.bid }, { invoiceId: deposit.id, method: "CARD", amountCents: 50000, stripePaymentIntentId: `pi_${tag()}` }))!;
  return { deposit, job, pay };
}

/** Deposit money is in exactly one place (deposit-invariant.test.ts has the full version of this check). */
async function depositLedger(clientId: string) {
  const invs = await db.invoice.findMany({ where: { clientId, status: { not: "VOID" } }, include: { lineItems: true, payments: true } });
  const net = (i: (typeof invs)[number]) => i.payments.reduce((n, p) => n + p.amountCents - p.refundedCents, 0);
  const openCredit = (await db.clientCredit.aggregate({ where: { clientId, appliedToInvoiceId: null }, _sum: { amountCents: true } }))._sum.amountCents ?? 0;
  const onLines = -invs.filter((i) => i.kind === "STANDARD").flatMap((i) => i.lineItems).filter((l) => l.totalCents < 0).reduce((n, l) => n + l.totalCents, 0);
  const dep = invs.filter((i) => i.kind === "DEPOSIT");
  expect(onLines + openCredit + dep.filter((d) => !d.appliedToInvoiceId).reduce((n, d) => n + net(d), 0)).toBe(dep.reduce((n, d) => n + net(d), 0));
}
/** Every invoice's account-credit lines are backed by credit rows used on it, cent for cent. */
async function creditLinesBacked(clientId: string) {
  for (const inv of await db.invoice.findMany({ where: { clientId, status: { not: "VOID" } }, include: { lineItems: true } })) {
    const lines = inv.lineItems.filter((l) => l.totalCents < 0 && !l.name.startsWith("Less deposit")).reduce((n, l) => n - l.totalCents, 0);
    const rows = (await db.clientCredit.aggregate({ where: { appliedToInvoiceId: inv.id }, _sum: { amountCents: true } }))._sum.amountCents ?? 0;
    expect([inv.number, rows]).toEqual([inv.number, lines]);
  }
}

describe("money races", () => {
  it("1: a credit read by a new invoice, then lowered by a card-dashboard refund, is not claimed at its old amount", async () => {
    const s = await setup();
    const first = await invoice(s, 10000);
    await markSent(s.owner, first.id);
    const pi = `pi_${tag()}`;
    const p = (await recordPayment({ id: null, businessId: s.bid }, { invoiceId: first.id, method: "CARD", amountCents: 15000, stripePaymentIntentId: pi }))!;
    // The next invoice reads the $50 overpayment credit. Then $120 is refunded in Stripe: the $100 and $20 of the credit.
    pauseNextTransaction(() => syncStripeRefund(pi, 12000), { model: "clientCredit", method: "findMany" });
    const next = await invoice(s, 10000, "Next").catch((e: unknown) => e);
    expect((await db.clientCredit.aggregate({ where: { paymentId: p.id }, _sum: { amountCents: true } }))._sum.amountCents).toBe(3000); // $50 - $20, not $50 again
    await creditLinesBacked(s.clientId);
    expect(String(next)).toMatch(/deposit or account credit just changed/); // "try again": the owner makes it again, from the $30 left
  }, 30_000);

  it("2: a deposit refund lowering the deposit's rest credit can't hit a credit another invoice just used", async () => {
    const s = await setup();
    const { job, pay } = await paidDeposit(s);
    await invoice(s, 2000, "Materials", job.id); // $20 of the deposit on it, $480 kept as the deposit's rest
    let draft: Promise<Outcome> | undefined;
    let refundPid = 0;
    pauseNextTransaction(async (pid) => { refundPid = pid; });
    // While the card refund is at Stripe, another invoice takes the $480.
    const refund = await refundPayment(s.owner, { paymentId: pay.id, amountCents: 10000, expectRefundedCents: 0 }, async () => {
      draft = (await runAgainst(refundPid, () => invoice(s, 100000, "Other"))).outcome;
      return { id: "re_test" };
    }).then(() => null, (e: unknown) => e);
    const other = await draft;
    expect(refund).toBeNull();
    await depositLedger(s.clientId);
    await creditLinesBacked(s.clientId);
    // It waited for the refund, then found the $480 brought down to $380: "try again".
    expect(other?.ok ? null : String(other?.e)).toMatch(/deposit or account credit just changed/);
  }, 30_000);

  it("3a: sending a draft while it is voided leaves it void, not awaiting payment", async () => {
    const s = await setup();
    await db.clientCredit.create({ data: { businessId: s.bid, clientId: s.clientId, amountCents: 1000, reason: "Goodwill" } });
    const draft = await invoice(s, 10000);
    let voided: Promise<Outcome> | undefined;
    pauseNextTransaction(async (pid) => { voided = (await runAgainst(pid, () => voidInvoice(s.owner, draft.id, "race"))).outcome; }, { model: "invoice", method: "findUniqueOrThrow" });
    expect(await sendInvoice(s.owner, draft.id).catch((e: unknown) => e)).toBeUndefined();
    expect((await voided)?.ok).toBe(true); // the void waited for the send, then voided the sent invoice
    expect((await db.invoice.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe("VOID");
    expect((await db.clientCredit.aggregate({ where: { clientId: s.clientId, appliedToInvoiceId: null }, _sum: { amountCents: true } }))._sum.amountCents).toBe(1000); // the void gave the credit back
  }, 30_000);

  it("3b: marking a credit-covered draft sent while it is edited up never leaves it paid with money owing", async () => {
    const s = await setup();
    await db.clientCredit.create({ data: { businessId: s.bid, clientId: s.clientId, amountCents: 10000, reason: "Goodwill" } });
    const draft = await invoice(s, 2000);
    expect(draft.totalCents).toBe(0);
    const work = (await db.invoiceLineItem.findMany({ where: { invoiceId: draft.id, totalCents: { gt: 0 } } }))[0];
    let edited: Promise<Outcome> | undefined;
    pauseNextTransaction(async (pid) => {
      edited = (await runAgainst(pid, () => updateDraftInvoice({ ...s.owner, id: s.owner.id }, draft.id, { lines: [{ id: work.id, name: work.name, quantity: 1, unitPriceCents: 50000 }], discountCents: 0, paymentTerms: "NET_15", message: "" }))).outcome;
    }, { model: "invoice", method: "findUniqueOrThrow" });
    await markSent(s.owner, draft.id);
    const e = await edited;
    const inv = await db.invoice.findUniqueOrThrow({ where: { id: draft.id } });
    expect(inv.status === "PAID" ? inv.totalCents - inv.amountPaidCents : 0).toBe(0);
    expect([inv.status, inv.totalCents]).toEqual(["PAID", 0]);
    expect(e?.ok ? null : String(e?.e)).toMatch(/Only draft invoices can be edited/); // the edit waited, then found it sent
  }, 30_000);

  it("4: writing off an invoice while a payment in full lands leaves it paid", async () => {
    const s = await setup();
    const inv = await invoice(s, 10000);
    await markSent(s.owner, inv.id);
    pauseNextTransaction(() => recordPayment({ id: null, businessId: s.bid }, { invoiceId: inv.id, method: "ETRANSFER", amountCents: 10000 }));
    const res = await setBadDebt(s.owner, inv.id, true).catch((e: unknown) => e);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: inv.id } })).status).toBe("PAID");
    expect(String(res)).toMatch(/Only unpaid invoices/);
  }, 30_000);

  it("5: merging a client while a card refund of its payment is at Stripe: both go through, no deadlock", async () => {
    const s = await setup(), dup = await setup();
    const inv = await createCustomInvoice(s.owner, { clientId: dup.clientId, subject: "Work", lines: [{ name: "Work", quantity: 1, unitPriceCents: 10000 }] });
    await markSent(s.owner, inv.id);
    const pay = (await recordPayment({ id: null, businessId: s.bid }, { invoiceId: inv.id, method: "CARD", amountCents: 10000, stripePaymentIntentId: `pi_${tag()}` }))!;
    let merged: Promise<Outcome> | undefined;
    let refundPid = 0;
    pauseNextTransaction(async (pid) => { refundPid = pid; });
    const refund = await refundPayment(s.owner, { paymentId: pay.id, amountCents: 4000, expectRefundedCents: 0 }, async () => {
      merged = (await runAgainst(refundPid, () => mergeClients(s.owner, s.clientId, dup.clientId))).outcome;
      return { id: "re_test" };
    }).then(() => null, (e: unknown) => e);
    const m = await merged;
    expect([refund, m?.ok ? null : String(m?.e)]).toEqual([null, null]);
    expect((await db.payment.findUniqueOrThrow({ where: { id: pay.id } })).refundedCents).toBe(4000);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: inv.id } })).clientId).toBe(s.clientId);
  }, 30_000);
});

describe("refunds and the invoice's paid amount", () => {
  it("a refund racing a payment on the same invoice keeps the paid amount right", async () => {
    const s = await setup();
    const inv = await invoice(s, 10000);
    await markSent(s.owner, inv.id);
    const a = (await recordPayment({ id: null, businessId: s.bid }, { invoiceId: inv.id, method: "CASH", amountCents: 4000, reference: "a" }))!;
    let other: Promise<Outcome> | undefined;
    // The refund stops right after it adds up the invoice's payments; a $60 e-Transfer lands on the same invoice.
    pauseNextTransaction(async (pid) => { other = (await runAgainst(pid, () => recordPayment({ id: null, businessId: s.bid }, { invoiceId: inv.id, method: "ETRANSFER", amountCents: 6000, reference: "b" }))).outcome; }, { model: "payment", method: "aggregate" });
    await refundPayment({ id: s.owner.id, businessId: s.bid }, { paymentId: a.id, amountCents: 1000, expectRefundedCents: 0 }, async () => { throw new Error("no Stripe for cash"); });
    expect((await other!).ok).toBe(true);
    expect(await db.invoice.findUniqueOrThrow({ where: { id: inv.id } })).toMatchObject({ amountPaidCents: 9000, status: "AWAITING_PAYMENT" });
  }, 60_000);

  it("refunding a payment that was just removed says so plainly", async () => {
    const s = await setup();
    const inv = await invoice(s, 10000);
    await markSent(s.owner, inv.id);
    const a = (await recordPayment({ id: null, businessId: s.bid }, { invoiceId: inv.id, method: "CASH", amountCents: 4000, reference: "a" }))!;
    await db.payment.delete({ where: { id: a.id } });
    await expect(refundPayment({ id: s.owner.id, businessId: s.bid }, { paymentId: a.id, amountCents: 1000, expectRefundedCents: 0 }, async () => { throw new Error("no"); })).rejects.toThrow(/removed/);
  }, 30_000);
});
