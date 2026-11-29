// The rest of the independent money review, against a real database: a deposit stops asking once the job is invoiced,
// refunding a used deposit puts it back on the job invoice, a refund the client keeps settles the invoice, a written-off
// invoice that gets paid is paid, a double approval makes one deposit, a plan's price change reaches its line, a referral
// reward leaves with its qualifying payment, and the scheduler lock runs a job once.
import { describe, expect, it } from "vitest";
import { saveClient } from "@/server/clients";
import { todayLocal, toDbDate } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { createCustomInvoice, deletePayment, invoiceFixedJob, markSent, recordPayment, refundToSettle, setBadDebt, settleRefund, voidInvoice } from "@/server/ops/invoices";
import { approveQuote, convertQuote, createQuote, sendQuote, updateQuote } from "@/server/ops/quotes";
import { refundPayment } from "@/server/ops/refunds";
import { jobProfit } from "@/server/ops/costing";
import { createSnowPlan, updatePlan } from "@/server/ops/jobs";
import { calendarItems } from "@/server/schedule";
import { moveTask } from "@/server/ops/tasks";
import { createRequest, setRequestArchived } from "@/server/ops/requests";
import { exclusive } from "@/server/scheduler";

const tag = () => Math.random().toString(36).slice(2, 10);
async function setup() {
  const bid = await businessId();
  const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
  const t = tag();
  const clientId = await saveClient(owner, {
    firstName: "Money", lastName: `Rest${t}`, emails: [{ address: `money-rest-${t}@example.test`, label: "Main" }], phones: [], tags: [], contacts: [],
    followUpQuotes: false, followUpInvoices: false, visitReminders: false, marketingOptOut: true, smsOptIn: false, doNotService: false, property: { formatted: `${t} Rest Rd SW, Calgary` },
  });
  const invoice = (dollars: number) => createCustomInvoice(owner, { clientId, subject: "rest", lines: [{ name: "Work", quantity: 1, unitPriceCents: dollars * 100 }] });
  const inv = (id: string) => db.invoice.findUniqueOrThrow({ where: { id }, include: { lineItems: { orderBy: { sortOrder: "asc" } } } });
  return { bid, owner, clientId, invoice, inv };
}
/** A $1,000 quote with a 50% deposit, approved by the client: returns the quote and its deposit invoice. */
async function approvedWithDeposit(s: Awaited<ReturnType<typeof setup>>) {
  const line = { name: "Clean-up", quantity: 1, unitPriceCents: 100000, isOptional: false, isSelected: true };
  const q = await createQuote(s.owner, { clientId: s.clientId, title: "Deposit check", lines: [line] });
  await updateQuote(s.owner, q.id, { title: "Deposit check", validUntil: null, discount: { type: "FIXED", value: 0 }, lines: [line], deposit: { type: "PERCENT", value: 50, required: true } });
  await sendQuote(s.owner, q.id);
  await approveQuote(q.id, { name: "Tester", selected: [], ip: null });
  return { q, deposit: await db.invoice.findFirstOrThrow({ where: { kind: "DEPOSIT", quoteId: q.id } }) };
}

describe("money review, the rest", () => {
  it("booked without the deposit: the job invoice voids the unpaid deposit, and voiding the job invoice brings it back", async () => {
    const s = await setup();
    const { q, deposit } = await approvedWithDeposit(s);
    expect(deposit).toMatchObject({ totalCents: 50000, status: "AWAITING_PAYMENT" });
    const job = await convertQuote(s.owner, q.id, { date: null, billingType: "FIXED_PRICE", skipDeposit: true });
    const final = await invoiceFixedJob(s.owner, job.id);
    expect(final.totalCents).toBe(100000);
    expect(await s.inv(deposit.id)).toMatchObject({ status: "VOID", appliedToInvoiceId: final.id });
    await expect(recordPayment(s.owner, { invoiceId: deposit.id, method: "ETRANSFER", amountCents: 50000 })).rejects.toThrow(/void/);
    await voidInvoice(s.owner, final.id, "redo");
    expect(await s.inv(deposit.id)).toMatchObject({ status: "AWAITING_PAYMENT", appliedToInvoiceId: null, voidedAt: null });
  }, 30_000);

  it("refunding a deposit already taken off the job invoice puts that part back on it; the job's revenue stays the full price", async () => {
    const s = await setup();
    const { q, deposit } = await approvedWithDeposit(s);
    const pay = (await recordPayment(s.owner, { invoiceId: deposit.id, method: "ETRANSFER", amountCents: 50000 }))!;
    const job = await convertQuote(s.owner, q.id, { date: null, billingType: "FIXED_PRICE" });
    const final = await invoiceFixedJob(s.owner, job.id);
    expect(final.totalCents).toBe(50000);
    expect((await jobProfit(s.bid, job.id)).revenueCents).toBe(100000); // not 50,000: the deposit credit is not revenue
    await markSent(s.owner, final.id);
    await refundPayment(s.owner, { paymentId: pay.id, amountCents: 10000, expectRefundedCents: 0 });
    const after = await s.inv(final.id);
    expect(after.totalCents).toBe(60000);
    expect(after.lineItems.find((l) => l.name.startsWith("Less deposit"))!.totalCents).toBe(-40000);
    expect(await s.inv(deposit.id)).toMatchObject({ status: "PAID", totalCents: 40000, amountPaidCents: 40000 }); // not asking for it again too
    expect((await jobProfit(s.bid, job.id)).revenueCents).toBe(100000);
    // The rest can't be refunded twice over: more than the deposit holds is refused before any money moves.
    await expect(refundPayment(s.owner, { paymentId: pay.id, amountCents: 50000, expectRefundedCents: 10000 })).rejects.toThrow();
  }, 30_000);

  it("a goodwill refund on a paid invoice can be settled: paid again, nothing owing", async () => {
    const s = await setup();
    const a = await s.invoice(100);
    await markSent(s.owner, a.id);
    const pay = (await recordPayment(s.owner, { invoiceId: a.id, method: "CASH", amountCents: 10000 }))!;
    await refundPayment(s.owner, { paymentId: pay.id, amountCents: 2000, expectRefundedCents: 0 });
    expect(await s.inv(a.id)).toMatchObject({ status: "AWAITING_PAYMENT", amountPaidCents: 8000 });
    expect(await refundToSettle(a.id)).toBe(2000);
    await settleRefund(s.owner, a.id);
    const after = await s.inv(a.id);
    expect(after).toMatchObject({ status: "PAID", totalCents: 8000, amountPaidCents: 8000 });
    expect(after.lineItems.at(-1)).toMatchObject({ name: "Refunded, not owed", totalCents: -2000 });
    await expect(settleRefund(s.owner, a.id)).rejects.toThrow(/Nothing/);
  }, 30_000);

  it("a written-off invoice that gets paid is paid; undoing a write-off re-reads the payments", async () => {
    const s = await setup();
    const a = await s.invoice(50);
    await markSent(s.owner, a.id);
    await setBadDebt(s.owner, a.id, true);
    await recordPayment(s.owner, { invoiceId: a.id, method: "CASH", amountCents: 5000 });
    expect((await s.inv(a.id)).status).toBe("PAID");
    const b = await s.invoice(50);
    await markSent(s.owner, b.id);
    await recordPayment(s.owner, { invoiceId: b.id, method: "CASH", amountCents: 2000 });
    await setBadDebt(s.owner, b.id, true);
    await setBadDebt(s.owner, b.id, false);
    expect(await s.inv(b.id)).toMatchObject({ status: "AWAITING_PAYMENT", amountPaidCents: 2000 });
  }, 30_000);

  it("a double-clicked approval makes one deposit invoice; a fractional percent deposit is refused", async () => {
    const s = await setup();
    const line = { name: "Clean-up", quantity: 1, unitPriceCents: 100000, isOptional: false, isSelected: true };
    const q = await createQuote(s.owner, { clientId: s.clientId, title: "Twice", lines: [line] });
    await expect(updateQuote(s.owner, q.id, { title: "Twice", validUntil: null, discount: { type: "FIXED", value: 0 }, lines: [line], deposit: { type: "PERCENT", value: 12.5, required: false } })).rejects.toThrow(/whole percent/);
    await updateQuote(s.owner, q.id, { title: "Twice", validUntil: null, discount: { type: "FIXED", value: 0 }, lines: [line], deposit: { type: "PERCENT", value: 25, required: false } });
    await sendQuote(s.owner, q.id);
    const r = await Promise.allSettled([approveQuote(q.id, { name: "A", selected: [], ip: null }), approveQuote(q.id, { name: "B", selected: [], ip: null })]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(await db.invoice.count({ where: { kind: "DEPOSIT", quoteId: q.id } })).toBe(1);
  }, 30_000);

  it("changing a plan's price per push changes the per push line the job shows", async () => {
    const s = await setup();
    const property = await db.property.findFirstOrThrow({ where: { clientId: s.clientId } });
    const plan = await createSnowPlan(s.owner, { clientId: s.clientId, propertyId: property.id, triggerCm: null, pricePerPushCents: 3000, iceMelt: false });
    await updatePlan(s.owner, plan.id, { pricePerPushCents: 3600 });
    const base = await db.jobLineItem.findFirstOrThrow({ where: { jobId: plan.id, name: { startsWith: "Snow shovelling" } } });
    expect([base.unitPriceCents, base.totalCents]).toEqual([3600, 3600]);
  }, 30_000);

  it("a season plan's profit before its invoice is the season price, not one visit times the visits", async () => {
    const s = await setup();
    const property = await db.property.findFirstOrThrow({ where: { clientId: s.clientId } });
    const plan = await createSnowPlan(s.owner, { clientId: s.clientId, propertyId: property.id, triggerCm: null, pricePerPushCents: 3000, iceMelt: false });
    await db.job.update({ where: { id: plan.id }, data: { snowBillingMode: "SEASONAL", seasonalPriceCents: 60000 } });
    expect((await jobProfit(s.bid, plan.id)).revenueCents).toBe(60000);
  }, 30_000);

  it("an assessment someone has as a task is one block on the calendar, named for the client, that can be moved", async () => {
    const s = await setup();
    const at = new Date(Date.now() + 864e5), c = await db.client.findUniqueOrThrow({ where: { id: s.clientId } }), name = `${c.firstName} ${c.lastName}`;
    const r = await db.request.create({ data: { businessId: s.bid, clientId: s.clientId, number: 900_000_000 + Math.floor(Math.random() * 1e8), title: "Look", source: "PHONE", status: "ASSESSMENT_SCHEDULED", assessmentAt: at } });
    const mine = async () => (await calendarItems(s.bid)).items.filter((i) => i.title === `Assessment · ${name}`);
    expect((await mine()).map((i) => i.kind)).toEqual(["assessment"]);
    const task = await db.task.create({ data: { businessId: s.bid, title: `Assessment: request #${r.number}`, requestId: r.id, clientId: s.clientId, date: toDbDate(todayLocal(at)), startAt: at, allDay: false } });
    expect((await mine()).map((i) => [i.kind, i.editable])).toEqual([["task", true]]);
    // Moved on the calendar, it moves on the request; renamed, it's still the one block.
    const later = new Date(at.getTime() + 2 * 3_600_000);
    await moveTask(s.owner, task.id, { date: todayLocal(later), startAt: later, endAt: null, allDay: false });
    expect((await db.request.findUniqueOrThrow({ where: { id: r.id } })).assessmentAt).toEqual(later);
    await db.task.update({ where: { id: task.id }, data: { title: "Measure the yard" } });
    expect((await calendarItems(s.bid)).items.some((i) => i.id === r.id)).toBe(false);
  }, 30_000);

  it("a quote converted in two tabs makes one job", async () => {
    const s = await setup();
    const { q, deposit } = await approvedWithDeposit(s);
    await voidInvoice(s.owner, deposit.id, "test");
    const go = () => convertQuote(s.owner, q.id, { date: null, billingType: "FIXED_PRICE", skipDeposit: true });
    const done = await Promise.allSettled([go(), go()]);
    expect(done.map((d) => d.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await db.job.count({ where: { quoteId: q.id } })).toBe(1);
  }, 30_000);

  it("an archived request takes its assessment off the crew's day, and comes back with none booked", async () => {
    const s = await setup();
    const r = await createRequest(s.owner, { clientId: s.clientId, title: "Look", services: [], assessmentAt: new Date(Date.now() + 864e5), assigneeIds: [s.owner.id] });
    expect(await db.task.count({ where: { requestId: r.id } })).toBe(1);
    await setRequestArchived(s.owner, r.id, true);
    expect(await db.task.count({ where: { requestId: r.id } })).toBe(0);
    await setRequestArchived(s.owner, r.id, false);
    expect(await db.request.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({ status: "NEW", assessmentAt: null });
  }, 30_000);

  it("a referral reward not used yet leaves when the qualifying payment is removed", async () => {
    const referee = await setup(), referrer = await setup();
    const ref = await db.referral.create({ data: { businessId: referee.bid, referrerId: referrer.clientId, refereeId: referee.clientId, rewardCents: 2500 } });
    const a = await referee.invoice(50);
    const pay = (await recordPayment(referee.owner, { invoiceId: a.id, method: "CASH", amountCents: 5000 }))!;
    expect((await db.referral.findUniqueOrThrow({ where: { id: ref.id } })).status).toBe("QUALIFIED");
    expect(await db.clientCredit.count({ where: { referralId: ref.id, clientId: referrer.clientId } })).toBe(1);
    await deletePayment(referee.owner, pay.id);
    expect((await db.referral.findUniqueOrThrow({ where: { id: ref.id } })).status).toBe("PENDING");
    expect(await db.clientCredit.count({ where: { referralId: ref.id, clientId: referrer.clientId } })).toBe(0);
  }, 30_000);

  it("the scheduler lock runs the work once when two containers try, and says which one ran it", async () => {
    let runs = 0;
    const work = async () => { runs++; await new Promise((r) => setTimeout(r, 300)); };
    const got = await Promise.all([exclusive(990_001, work), exclusive(990_001, work)]);
    expect(runs).toBe(1);
    expect(got.filter(Boolean)).toHaveLength(1);
  }, 30_000);
});
