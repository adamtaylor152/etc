// The last independent code review, against a real database: a deposit refunded after its invoice was voided can't
// also stay as credit, a small invoice on the job leaves an unpaid deposit alone, a resend to a corrected address is
// sent (and a double click across a minute boundary isn't), "Settle, not owed" only offers what a refund re-opened,
// seasonal instalments' tax adds up with a discount, child links never outlive or survive their hub link, and a
// booking that rolls back uses up none of the address's confirmations.
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveClient } from "@/server/clients";
import { todayLocal } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { limited } from "@/server/http";
import { mergeClients } from "@/server/ops/client-import";
import { createCustomInvoice, invoiceSeasonalInstalments, markSent, recordPayment, refundToSettle, sendInvoice, voidInvoice } from "@/server/ops/invoices";
import { approveQuote, convertQuote, createQuote, sendQuote, updateQuote } from "@/server/ops/quotes";
import { refundPayment, syncStripeRefund } from "@/server/ops/refunds";
import { childToken, mintToken, sha256 } from "@/server/tokens";

const tag = () => Math.random().toString(36).slice(2, 10);
async function setup() {
  const bid = await businessId();
  const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
  const t = tag();
  const clientId = await saveClient(owner, {
    firstName: "Final", lastName: `Review${t}`, emails: [{ address: `final-${t}@example.test`, label: "Main" }], phones: [], tags: [], contacts: [],
    followUpQuotes: false, followUpInvoices: false, visitReminders: false, marketingOptOut: true, smsOptIn: false, doNotService: false, property: { formatted: `${t} Final Rd SW, Calgary` },
  });
  const openCredit = async () => (await db.clientCredit.aggregate({ where: { clientId, appliedToInvoiceId: null }, _sum: { amountCents: true } }))._sum.amountCents ?? 0;
  return { bid, owner, clientId, openCredit };
}
/** A $1,000 quote with a required 50% deposit, approved: the quote and its $500 deposit invoice. */
async function approvedWithDeposit(s: Awaited<ReturnType<typeof setup>>) {
  const line = { name: "Clean-up", quantity: 1, unitPriceCents: 100000, isOptional: false, isSelected: true };
  const q = await createQuote(s.owner, { clientId: s.clientId, title: "Deposit", lines: [line] });
  await updateQuote(s.owner, q.id, { title: "Deposit", validUntil: null, discount: { type: "FIXED", value: 0 }, lines: [line], deposit: { type: "PERCENT", value: 50, required: true } });
  await sendQuote(s.owner, q.id);
  await approveQuote(q.id, { name: "Tester", selected: [], ip: null });
  return { q, deposit: await db.invoice.findFirstOrThrow({ where: { kind: "DEPOSIT", quoteId: q.id } }) };
}
/** $500 deposit paid, $300 of it used on a $300 invoice on the job (the other $200 is "Rest of deposit"), that invoice voided. */
async function depositOnVoidInvoice(method: "CARD" | "ETRANSFER") {
  const s = await setup();
  const { q, deposit } = await approvedWithDeposit(s);
  const pi = `pi_test_${tag()}`;
  const pay = (await recordPayment(s.owner, { invoiceId: deposit.id, method, amountCents: 50000, ...(method === "CARD" ? { stripePaymentIntentId: pi } : {}) }))!;
  const job = await convertQuote(s.owner, q.id, { date: null, billingType: "PER_VISIT" });
  const small = await createCustomInvoice(s.owner, { clientId: s.clientId, jobId: job.id, subject: "Part", lines: [{ name: "Part of it", quantity: 1, unitPriceCents: 30000 }] });
  await markSent(s.owner, small.id);
  expect(await s.openCredit()).toBe(20000);
  await voidInvoice(s.owner, small.id, "redo");
  expect(await s.openCredit()).toBe(50000); // the $200 rest and the $300 "Deposit returned"
  return { s, deposit, pay, pi };
}

afterEach(() => vi.restoreAllMocks());

describe("final review: deposits", () => {
  it("a deposit refunded in the card dashboard after its invoice was voided leaves no credit behind, and no wrong notice", async () => {
    const { s, deposit, pi } = await depositOnVoidInvoice("CARD");
    await syncStripeRefund(pi, 50000);
    expect(await s.openCredit()).toBe(0); // not $500 back plus $300 off the next invoice
    expect(await db.emailMessage.count({ where: { template: "owner.notice", dedupeKey: { startsWith: `payment:` }, subject: { contains: "needs a look" }, props: { path: ["path"], equals: `/invoices/${deposit.id}` } } })).toBe(0);
    expect(await db.invoice.findUniqueOrThrow({ where: { id: deposit.id } })).toMatchObject({ totalCents: 0, amountPaidCents: 0 });
  }, 30_000);

  it("a cash or e-Transfer deposit refund after its invoice was voided goes through instead of asking to void it again", async () => {
    const { s, pay } = await depositOnVoidInvoice("ETRANSFER");
    await refundPayment(s.owner, { paymentId: pay.id, amountCents: 50000, expectRefundedCents: 0 });
    expect(await s.openCredit()).toBe(0);
  }, 30_000);

  it("a small invoice on the job leaves the client's unpaid required deposit payable", async () => {
    const s = await setup();
    const { q, deposit } = await approvedWithDeposit(s);
    const job = await convertQuote(s.owner, q.id, { date: null, billingType: "PER_VISIT", skipDeposit: true });
    await createCustomInvoice(s.owner, { clientId: s.clientId, jobId: job.id, subject: "Materials", lines: [{ name: "Materials", quantity: 1, unitPriceCents: 2000 }] });
    expect(await db.invoice.findUniqueOrThrow({ where: { id: deposit.id } })).toMatchObject({ status: "AWAITING_PAYMENT", voidReason: null, appliedToInvoiceId: null });
    // The job billed in full (here: the rest of the quote's work) still stops it.
    const rest = await createCustomInvoice(s.owner, { clientId: s.clientId, jobId: job.id, subject: "Work", lines: [{ name: "Clean-up", quantity: 1, unitPriceCents: 98000 }] });
    expect(await db.invoice.findUniqueOrThrow({ where: { id: deposit.id } })).toMatchObject({ status: "VOID", appliedToInvoiceId: rest.id });
  }, 30_000);

  it("'Settle, not owed' offers only what a deposit refund put back on the invoice, not a late fee", async () => {
    const s = await setup();
    const { q, deposit } = await approvedWithDeposit(s);
    const pay = (await recordPayment(s.owner, { invoiceId: deposit.id, method: "ETRANSFER", amountCents: 50000 }))!;
    const job = await convertQuote(s.owner, q.id, { date: null, billingType: "PER_VISIT" });
    const small = await createCustomInvoice(s.owner, { clientId: s.clientId, jobId: job.id, subject: "Part", lines: [{ name: "Part of it", quantity: 1, unitPriceCents: 30000 }] });
    await markSent(s.owner, small.id);
    await refundPayment(s.owner, { paymentId: pay.id, amountCents: 30000, expectRefundedCents: 0 }); // $200 from the rest, $100 back on the invoice
    expect(await db.invoice.findUniqueOrThrow({ where: { id: small.id } })).toMatchObject({ status: "AWAITING_PAYMENT", totalCents: 10000 });
    expect(await refundToSettle(small.id)).toBe(10000);
    await db.invoice.update({ where: { id: small.id }, data: { subtotalCents: { increment: 2000 }, totalCents: { increment: 2000 }, lateFeeAppliedAt: new Date() } }); // a late fee
    expect(await refundToSettle(small.id)).toBe(10000); // not $120
  }, 30_000);
});

describe("final review: sending", () => {
  it("a resend to a corrected address within the minute is sent, for invoices and quotes", async () => {
    const s = await setup();
    const inv = await createCustomInvoice(s.owner, { clientId: s.clientId, subject: "Resend", lines: [{ name: "Work", quantity: 1, unitPriceCents: 5000 }] });
    const q = await createQuote(s.owner, { clientId: s.clientId, title: "Resend", lines: [{ name: "Work", quantity: 1, unitPriceCents: 5000, isOptional: false, isSelected: true }] });
    await sendInvoice(s.owner, inv.id);
    await sendQuote(s.owner, q.id);
    const fixed = `fixed-${tag()}@example.test`;
    await db.client.update({ where: { id: s.clientId }, data: { email: fixed } });
    await sendInvoice(s.owner, inv.id);
    await sendQuote(s.owner, q.id);
    expect((await db.emailMessage.findMany({ where: { template: "invoice.sent", entityId: inv.id }, orderBy: { createdAt: "asc" } })).map((m) => m.to).at(-1)).toBe(fixed);
    expect((await db.emailMessage.findMany({ where: { template: "quote.sent", entityId: q.id }, orderBy: { createdAt: "asc" } })).map((m) => m.to).at(-1)).toBe(fixed);
  }, 30_000);

  it("a double click either side of a minute boundary sends once", async () => {
    const s = await setup();
    const inv = await createCustomInvoice(s.owner, { clientId: s.clientId, subject: "Twice", lines: [{ name: "Work", quantity: 1, unitPriceCents: 5000 }] });
    const q = await createQuote(s.owner, { clientId: s.clientId, title: "Twice", lines: [{ name: "Work", quantity: 1, unitPriceCents: 5000, isOptional: false, isSelected: true }] });
    const edge = Math.floor(Date.now() / 60_000) * 60_000 + 59_999;
    const now = vi.spyOn(Date, "now").mockReturnValue(edge);
    await sendInvoice(s.owner, inv.id);
    await sendQuote(s.owner, q.id);
    now.mockReturnValue(edge + 2);
    await sendInvoice(s.owner, inv.id);
    await sendQuote(s.owner, q.id);
    now.mockRestore();
    expect(await db.emailMessage.count({ where: { template: "invoice.sent", entityId: inv.id } })).toBe(1);
    expect(await db.emailMessage.count({ where: { template: "quote.sent", entityId: q.id } })).toBe(1);
  }, 30_000);
});

describe("final review: seasonal tax, links, bookings", () => {
  it("seasonal instalments with a discount: their tax adds up to the tax on the whole season", async () => {
    // Its own GST-registered business (5% on top), so the shared one's settings are untouched.
    const t = tag();
    const biz = await db.business.create({ data: { slug: `tax-${t}`, name: "Tax test", taxRegistered: true, taxRateBps: 500, pricesIncludeTax: false } });
    const client = await db.client.create({ data: { businessId: biz.id, firstName: "Tax", lastName: t, email: `tax-${t}@example.test`, source: "MANUAL" } });
    const property = await db.property.create({ data: { businessId: biz.id, clientId: client.id, formatted: `${t} Tax Rd`, normalized: `${t} tax rd` } });
    const [y, m] = todayLocal().split("-").map(Number);
    const job = await db.job.create({ data: {
      businessId: biz.id, number: 1, clientId: client.id, propertyId: property.id, title: "Season", kind: "SNOW_PLAN", snowBillingMode: "SEASONAL",
      seasonalPriceCents: 50000, seasonalInstalments: 3, seasonalFirstDueOn: new Date(Date.UTC(y, m - 3, 1)), discountCents: 11,
    } });
    expect(await invoiceSeasonalInstalments({ id: job.id })).toBe(3);
    const invs = await db.invoice.findMany({ where: { jobId: job.id } });
    expect(invs.reduce((n, i) => n + i.taxCents, 0)).toBe(Math.round(((50000 - 11) * 500) / 10_000)); // 2,450 cents, not 2,500
  }, 30_000);

  it("a hub's child link never outlives the hub link, and merging the client revokes the children too", async () => {
    const s = await setup(), dup = await setup();
    const raw = await mintToken(db, s.bid, "CLIENT_HUB", { clientId: dup.clientId });
    const soon = new Date(Date.now() + 86_400_000);
    const parent = await db.linkToken.update({ where: { tokenHash: sha256(raw) }, data: { expiresAt: soon } });
    const child = await childToken(db, parent, "QUOTE", { clientId: dup.clientId, quoteId: `q-${tag()}` });
    const row = await db.linkToken.findUniqueOrThrow({ where: { tokenHash: sha256(child) } });
    expect(row.expiresAt.getTime()).toBeLessThanOrEqual(soon.getTime());
    await db.linkToken.update({ where: { id: row.id }, data: { expiresAt: new Date(Date.now() - 1000) } }); // the child ran out
    const again = await childToken(db, parent, "QUOTE", { clientId: dup.clientId, quoteId: row.quoteId! });
    const fresh = await db.linkToken.findUniqueOrThrow({ where: { tokenHash: sha256(again) } });
    expect(fresh.expiresAt.getTime()).toBeLessThanOrEqual(soon.getTime()); // not a fresh 60 days
    await mergeClients(s.owner, s.clientId, dup.clientId);
    expect((await db.linkToken.findUniqueOrThrow({ where: { id: fresh.id } })).revokedAt).not.toBeNull();
  }, 30_000);

  it("a confirmation counted inside a booking that rolls back is not used up", async () => {
    const key = `booking-confirm:rollback-${tag()}@example.test`;
    await expect(db.$transaction(async (tx) => {
      await limited(key, 3, 86_400_000, Date.now(), tx);
      throw new Error("time slot taken");
    })).rejects.toThrow(/slot/);
    expect(await db.rateLimit.count({ where: { key } })).toBe(0);
  }, 30_000);
});
