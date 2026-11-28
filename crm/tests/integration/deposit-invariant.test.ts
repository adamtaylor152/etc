// The deposit rule, against a real database. Every dollar paid on a deposit is in exactly one place: still on the open
// deposit, on a "Less deposit" line of a live job invoice, or the client's account credit. A deposit is credited once,
// only when it is closed (paid in full, or brought down to what was paid), and it is never payable once the job's
// invoices plus the deposit would come to more than the job's price. Also: a merge revokes grandchild links, and the
// QuickBooks file keeps an overpayment credit out of the sale.
import { describe, expect, it } from "vitest";
import { bankLines, monthRange } from "@/server/accounting";
import { saveClient } from "@/server/clients";
import { todayLocal } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { mergeClients } from "@/server/ops/client-import";
import { createCustomInvoice, markSent, recordPayment, voidInvoice } from "@/server/ops/invoices";
import { approveQuote, convertQuote, createQuote, sendQuote, updateQuote } from "@/server/ops/quotes";
import { refundPayment } from "@/server/ops/refunds";
import { childToken, mintToken, sha256 } from "@/server/tokens";

const tag = () => Math.random().toString(36).slice(2, 10);
async function setup() {
  const bid = await businessId();
  const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
  const t = tag();
  const clientId = await saveClient(owner, {
    firstName: "Deposit", lastName: `Rule${t}`, emails: [{ address: `deposit-${t}@example.test`, label: "Main" }], phones: [], tags: [], contacts: [],
    followUpQuotes: false, followUpInvoices: false, visitReminders: false, marketingOptOut: true, smsOptIn: false, doNotService: false, property: { formatted: `${t} Deposit Rd SW, Calgary` },
  });
  return { bid, owner, clientId };
}
type S = Awaited<ReturnType<typeof setup>>;
/** A $1,000 quote with a required $500 deposit, approved and booked without waiting for the deposit. */
async function bookedWithDeposit(s: S) {
  const line = { name: "Clean-up", quantity: 1, unitPriceCents: 100000, isOptional: false, isSelected: true };
  const q = await createQuote(s.owner, { clientId: s.clientId, title: "Deposit rule", lines: [line] });
  await updateQuote(s.owner, q.id, { title: "Deposit rule", validUntil: null, discount: { type: "FIXED", value: 0 }, lines: [line], deposit: { type: "PERCENT", value: 50, required: true } });
  await sendQuote(s.owner, q.id);
  await approveQuote(q.id, { name: "Tester", selected: [], ip: null });
  const deposit = await db.invoice.findFirstOrThrow({ where: { kind: "DEPOSIT", quoteId: q.id } });
  const job = await convertQuote(s.owner, q.id, { date: null, billingType: "PER_VISIT", skipDeposit: true });
  const bill = async (cents: number, name = "Work") => {
    const inv = await createCustomInvoice(s.owner, { clientId: s.clientId, jobId: job.id, subject: name, lines: [{ name, quantity: 1, unitPriceCents: cents }] });
    await markSent(s.owner, inv.id);
    return inv;
  };
  return { q, deposit, job, bill };
}

/**
 * The client's money, from the rows. paid: what they have paid (net of refunds). owed: what they are still asked for
 * (live invoices and a payable deposit). billed: the work on live job invoices. Deposit money: on a live invoice's credit
 * line, in open account credit, or still on a deposit not yet credited ("held").
 */
async function ledger(clientId: string) {
  const invs = await db.invoice.findMany({ where: { clientId, status: { not: "VOID" } }, include: { lineItems: true, payments: true } });
  const net = (i: (typeof invs)[number]) => i.payments.reduce((n, p) => n + p.amountCents - p.refundedCents, 0);
  const std = invs.filter((i) => i.kind === "STANDARD"), dep = invs.filter((i) => i.kind === "DEPOSIT");
  const openCredit = (await db.clientCredit.aggregate({ where: { clientId, appliedToInvoiceId: null }, _sum: { amountCents: true } }))._sum.amountCents ?? 0;
  const onLines = -std.flatMap((i) => i.lineItems).filter((l) => l.totalCents < 0).reduce((n, l) => n + l.totalCents, 0);
  const held = dep.filter((d) => !d.appliedToInvoiceId).reduce((n, d) => n + net(d), 0);
  const l = {
    paid: invs.reduce((n, i) => n + net(i), 0),
    depositPaid: dep.reduce((n, d) => n + net(d), 0),
    credited: onLines + openCredit + held,
    owed: invs.filter((i) => i.status === "AWAITING_PAYMENT").reduce((n, i) => n + Math.max(0, i.totalCents - net(i)), 0),
    depositDue: dep.filter((d) => d.status === "AWAITING_PAYMENT").reduce((n, d) => n + Math.max(0, d.totalCents - net(d)), 0),
    billed: std.flatMap((i) => i.lineItems).filter((x) => x.totalCents > 0).reduce((n, x) => n + x.totalCents, 0),
    unused: openCredit + held,
  };
  // Each deposit dollar is in exactly one place, and what was paid plus what is asked is the work, the payable deposit and
  // the client's money not used yet: nothing counted twice, nothing lost.
  expect(l.credited).toBe(l.depositPaid);
  expect(l.paid + l.owed).toBe(l.billed + l.depositDue + l.unused);
  return l;
}

describe("deposit rule: verifier scenarios", () => {
  it("a part-paid deposit, a small invoice, then the deposit paid off: the job invoice gets the whole $500", async () => {
    const s = await setup();
    const { deposit, bill } = await bookedWithDeposit(s);
    await recordPayment(s.owner, { invoiceId: deposit.id, method: "ETRANSFER", amountCents: 20000 });
    const small = await bill(2000, "Materials");
    await recordPayment(s.owner, { invoiceId: deposit.id, method: "ETRANSFER", amountCents: 30000 });
    const rest = await bill(98000);
    const asked = (await db.invoice.findMany({ where: { id: { in: [small.id, rest.id] } } })).reduce((n, i) => n + i.totalCents, 0);
    expect(asked + 50000).toBe(100000); // the $500 deposit and the invoices come to the job's price, not $1,300
    await ledger(s.clientId);
  }, 30_000);

  it("one job invoice a bit under the quote: the unpaid deposit can't be paid on top", async () => {
    const s = await setup();
    const { deposit, bill } = await bookedWithDeposit(s);
    await bill(95000);
    const l = await ledger(s.clientId);
    expect(l.billed + l.depositDue).toBeLessThanOrEqual(100000); // not $950 + $500
    expect((await db.invoice.findUniqueOrThrow({ where: { id: deposit.id } })).status).toBe("VOID");
  }, 30_000);

  it("a deposit used before this rule (credited while part-paid) and paid off later: the new money becomes its leftover credit", async () => {
    const s = await setup();
    const { deposit, bill } = await bookedWithDeposit(s);
    await recordPayment(s.owner, { invoiceId: deposit.id, method: "ETRANSFER", amountCents: 20000 });
    const small = await bill(2000, "Materials");
    // How #106 left it: the part-paid deposit marked used on the small invoice, $20 on its line, $180 as leftover credit.
    await db.$transaction([
      db.invoice.update({ where: { id: deposit.id }, data: { appliedToInvoiceId: small.id } }),
      db.invoiceLineItem.create({ data: { invoiceId: small.id, name: `Less deposit (invoice #${deposit.number})`, quantity: 1, unitPriceCents: -2000, totalCents: -2000, sortOrder: 9 } }),
      db.invoice.update({ where: { id: small.id }, data: { subtotalCents: 0, totalCents: 0, status: "PAID" } }),
      db.clientCredit.create({ data: { businessId: s.bid, clientId: s.clientId, amountCents: 18000, reason: `Rest of deposit (invoice #${deposit.number})` } }),
    ]);
    await recordPayment(s.owner, { invoiceId: deposit.id, method: "ETRANSFER", amountCents: 30000 });
    expect((await db.clientCredit.aggregate({ where: { clientId: s.clientId, appliedToInvoiceId: null, reason: `Rest of deposit (invoice #${deposit.number})` }, _sum: { amountCents: true } }))._sum.amountCents).toBe(48000);
    await ledger(s.clientId);
  }, 30_000);
});

describe("deposit rule: one deposit, start to finish", () => {
  it("part-paid, small invoice, paid off, job invoice, job invoice voided, refunded: paid, credited and owed agree at each step", async () => {
    const s = await setup();
    const { deposit, bill } = await bookedWithDeposit(s);
    const look = async (want: Partial<Awaited<ReturnType<typeof ledger>>>) => expect(await ledger(s.clientId)).toMatchObject(want);

    const first = (await recordPayment(s.owner, { invoiceId: deposit.id, method: "ETRANSFER", amountCents: 20000 }))!;
    await look({ paid: 20000, credited: 20000, owed: 30000, depositDue: 30000, billed: 0 });

    const small = await bill(2000, "Materials"); // the deposit is still open: held on it, not credited yet
    await look({ paid: 20000, credited: 20000, owed: 32000, depositDue: 30000, billed: 2000 });
    expect((await db.invoice.findUniqueOrThrow({ where: { id: small.id } })).totalCents).toBe(2000);

    const second = (await recordPayment(s.owner, { invoiceId: deposit.id, method: "ETRANSFER", amountCents: 30000 }))!;
    await look({ paid: 50000, credited: 50000, owed: 2000, depositDue: 0, billed: 2000 });

    const job = await bill(98000); // closes the deposit and takes all $500 off
    await look({ paid: 50000, credited: 50000, owed: 50000, depositDue: 0, billed: 100000 });
    expect((await db.invoice.findUniqueOrThrow({ where: { id: job.id } })).totalCents).toBe(48000);

    await voidInvoice(s.owner, job.id, "redo"); // the $500 is the deposit's again, for the re-issued invoice
    await look({ paid: 50000, credited: 50000, owed: 2000, depositDue: 0, billed: 2000, unused: 50000 });

    await refundPayment(s.owner, { paymentId: second.id, amountCents: 30000, expectRefundedCents: 0 });
    await look({ paid: 20000, credited: 20000, owed: 32000, depositDue: 30000, billed: 2000 });
    await refundPayment(s.owner, { paymentId: first.id, amountCents: 20000, expectRefundedCents: 0 });
    await look({ paid: 0, credited: 0, owed: 52000, depositDue: 50000, billed: 2000, unused: 0 });
  }, 60_000);
});

describe("links and the QuickBooks file", () => {
  it("merging a client revokes the hub's grandchild links too (the hub's quote's deposit link)", async () => {
    const s = await setup(), dup = await setup();
    const hub = await db.linkToken.findUniqueOrThrow({ where: { tokenHash: sha256(await mintToken(db, s.bid, "CLIENT_HUB", { clientId: dup.clientId })) } });
    const quote = await db.linkToken.findUniqueOrThrow({ where: { tokenHash: sha256(await childToken(db, hub, "QUOTE", { clientId: dup.clientId, quoteId: `q-${tag()}` })) } });
    const pay = await db.linkToken.findUniqueOrThrow({ where: { tokenHash: sha256(await childToken(db, quote, "INVOICE", { clientId: dup.clientId, invoiceId: `i-${tag()}` })) } });
    await mergeClients(s.owner, s.clientId, dup.clientId);
    expect((await db.linkToken.findUniqueOrThrow({ where: { id: pay.id } })).revokedAt).not.toBeNull();
  }, 30_000);

  it("an overpayment's bank line carries the extra kept as credit, so QuickBooks sees all the money that came in", async () => {
    const s = await setup();
    const inv = await createCustomInvoice(s.owner, { clientId: s.clientId, subject: "Over", lines: [{ name: "Work", quantity: 1, unitPriceCents: 10000 }] });
    await markSent(s.owner, inv.id);
    await recordPayment({ id: null, businessId: s.bid }, { invoiceId: inv.id, method: "ETRANSFER", amountCents: 15000 });
    const later = await createCustomInvoice(s.owner, { clientId: s.clientId, subject: "Next", lines: [{ name: "Work", quantity: 1, unitPriceCents: 10000 }] });
    expect(later.totalCents).toBe(5000); // the credit came off it (and is split off the payment's own credit row)
    const line = (await bankLines(s.bid, monthRange(todayLocal().slice(0, 7)))).find((b) => b.invoice === inv.number)!;
    expect([line.cents, line.extraCents]).toEqual([10000, 5000]);
  }, 30_000);
});
