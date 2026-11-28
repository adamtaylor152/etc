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
import { createCustomInvoice, markSent, recordPayment, setBadDebt, updateDraftInvoice, voidInvoice } from "@/server/ops/invoices";
import { approveQuote, convertQuote, createQuote, sendQuote, updateQuote } from "@/server/ops/quotes";
import { refundPayment, syncStripeRefund } from "@/server/ops/refunds";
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
/** A $1,000 quote (less `discountCents`) with a required 50% deposit, approved and booked without waiting for the deposit. */
async function bookedWithDeposit(s: S, discountCents = 0) {
  const line = { name: "Clean-up", quantity: 1, unitPriceCents: 100000, isOptional: false, isSelected: true };
  const q = await createQuote(s.owner, { clientId: s.clientId, title: "Deposit rule", lines: [line] });
  await updateQuote(s.owner, q.id, { title: "Deposit rule", validUntil: null, discount: { type: "FIXED", value: discountCents }, lines: [line], deposit: { type: "PERCENT", value: 50, required: true } });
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
 * (live invoices and a payable deposit). billed: the work on live job invoices, less their discounts. Deposit money: on a live invoice's credit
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
    billed: std.flatMap((i) => i.lineItems).filter((x) => x.totalCents > 0).reduce((n, x) => n + x.totalCents, 0) - std.reduce((n, i) => n + i.discountCents, 0),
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

/** Resolves once another connection is waiting on a lock held by backend `pid` (or `stop()` is called). */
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

describe("deposit rule: second verifier's scenarios", () => {
  it("A: a card payment read before the closing job invoice and written after it loses no deposit money", async () => {
    const s = await setup();
    const { deposit, bill } = await bookedWithDeposit(s);
    await recordPayment(s.owner, { invoiceId: deposit.id, method: "ETRANSFER", amountCents: 20000 });
    // The payment reads the deposit ($300 owing). Then the $1,000 job invoice runs in its own transaction, to the end or
    // until it waits on the payment's transaction. Then the payment writes. No timing luck: each order is waited for.
    let billing: Promise<unknown> | undefined;
    await db.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid()::int AS pid`;
      const bind = <T extends object>(t: T, k: string | symbol) => { const v = Reflect.get(t, k); return typeof v === "function" ? v.bind(t) : v; };
      const invoice = new Proxy(tx.invoice, { get: (t, k) => (k !== "findFirstOrThrow" ? bind(t, k) : async (...a: Parameters<typeof t.findFirstOrThrow>) => {
        const read = await t.findFirstOrThrow(...a);
        if (!billing) {
          billing = bill(100000).catch((e: unknown) => e);
          const blocked = blockedBy(pid);
          await Promise.race([billing, blocked.wait]);
          blocked.stop();
        }
        return read;
      }) });
      const stale = new Proxy(tx, { get: (t, k) => (k === "invoice" ? invoice : bind(t, k)) }) as typeof tx;
      await recordPayment({ id: null, businessId: s.bid }, { invoiceId: deposit.id, method: "CARD", amountCents: 30000, stripePaymentIntentId: `pi_${tag()}` }, stale);
    }, { timeout: 30_000 });
    // The job invoice waited on the payment and then found the deposit changed: the owner makes it again.
    if ((await billing) instanceof Error) await bill(100000);
    const d = await db.invoice.findUniqueOrThrow({ where: { id: deposit.id } });
    expect(d.amountPaidCents).toBeLessThanOrEqual(d.totalCents);
    const l = await ledger(s.clientId);
    expect(l.paid + l.owed - l.unused).toBe(100000); // the client is asked for the job's price, not $300 more
  }, 60_000);

  it("B: a small draft job invoice edited past the job's price closes the unpaid deposit, as a new invoice would", async () => {
    const s = await setup();
    const { deposit, job } = await bookedWithDeposit(s);
    const draft = await createCustomInvoice(s.owner, { clientId: s.clientId, jobId: job.id, subject: "Work", lines: [{ name: "Work", quantity: 1, unitPriceCents: 2000 }] });
    expect((await db.invoice.findUniqueOrThrow({ where: { id: deposit.id } })).status).toBe("AWAITING_PAYMENT"); // $20 + $500 is under the price
    const [line] = await db.invoiceLineItem.findMany({ where: { invoiceId: draft.id } });
    await updateDraftInvoice(s.owner, draft.id, { lines: [{ id: line.id, name: "Work", quantity: 1, unitPriceCents: 95000 }], discountCents: 0, paymentTerms: "NET_15", message: "" });
    await markSent(s.owner, draft.id);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: deposit.id } })).status).toBe("VOID");
    const l = await ledger(s.clientId);
    expect(l.billed + l.depositDue).toBeLessThanOrEqual(100000); // not $950 + $500
  }, 30_000);

  it("B: the same with a part-paid deposit: it is brought down to what was paid and credited on the edited draft", async () => {
    const s = await setup();
    const { deposit, job } = await bookedWithDeposit(s);
    await recordPayment(s.owner, { invoiceId: deposit.id, method: "ETRANSFER", amountCents: 20000 });
    const draft = await createCustomInvoice(s.owner, { clientId: s.clientId, jobId: job.id, subject: "Work", lines: [{ name: "Work", quantity: 1, unitPriceCents: 2000 }] });
    const [line] = await db.invoiceLineItem.findMany({ where: { invoiceId: draft.id } });
    await updateDraftInvoice(s.owner, draft.id, { lines: [{ id: line.id, name: "Work", quantity: 1, unitPriceCents: 95000 }], discountCents: 0, paymentTerms: "NET_15", message: "" });
    await markSent(s.owner, draft.id);
    const d = await db.invoice.findUniqueOrThrow({ where: { id: deposit.id } });
    expect([d.status, d.totalCents, d.appliedToInvoiceId]).toEqual(["PAID", 20000, draft.id]);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: draft.id } })).totalCents).toBe(75000);
    await ledger(s.clientId);
  }, 30_000);

  it("C: a $100 quote discount is all taken off even when a $20 invoice comes first", async () => {
    const s = await setup();
    const { deposit, bill } = await bookedWithDeposit(s, 10000);
    const small = await bill(2000, "Materials");
    await recordPayment(s.owner, { invoiceId: deposit.id, method: "ETRANSFER", amountCents: 45000 });
    const rest = await bill(98000);
    const asked = (await db.invoice.findMany({ where: { id: { in: [small.id, rest.id] } } })).reduce((n, i) => n + i.totalCents, 0);
    expect(asked + 45000).toBe(90000); // the job's price after the discount, not $980
    await ledger(s.clientId);
  }, 30_000);

  it("D: refunding a whole overpaid card charge in the card dashboard takes the overpayment credit back too", async () => {
    const s = await setup();
    const { deposit } = await bookedWithDeposit(s);
    const pi = `pi_${tag()}`;
    const p = (await recordPayment({ id: null, businessId: s.bid }, { invoiceId: deposit.id, method: "CARD", amountCents: 60000, stripePaymentIntentId: pi }))!;
    expect((await db.clientCredit.findFirstOrThrow({ where: { paymentId: p.id } })).amountCents).toBe(10000);
    await syncStripeRefund(pi, 60000);
    expect(await db.clientCredit.count({ where: { paymentId: p.id, appliedToInvoiceId: null } })).toBe(0);
    await ledger(s.clientId);
    // The bank file still shows all $600 in and all $600 out.
    const lines = (await bankLines(s.bid, monthRange(todayLocal().slice(0, 7)))).filter((b) => b.invoice === deposit.number);
    expect(lines.reduce((n, b) => n + b.cents + (b.extraCents ?? 0), 0)).toBe(0);
    expect(lines.filter((b) => b.cents > 0).map((b) => b.cents + (b.extraCents ?? 0))).toEqual([60000]);
  }, 30_000);

  it("D: if that credit was already used on another invoice, the owner is told", async () => {
    const s = await setup();
    const inv = await createCustomInvoice(s.owner, { clientId: s.clientId, subject: "Over", lines: [{ name: "Work", quantity: 1, unitPriceCents: 10000 }] });
    await markSent(s.owner, inv.id);
    const pi = `pi_${tag()}`;
    const p = (await recordPayment({ id: null, businessId: s.bid }, { invoiceId: inv.id, method: "CARD", amountCents: 15000, stripePaymentIntentId: pi }))!;
    await createCustomInvoice(s.owner, { clientId: s.clientId, subject: "Next", lines: [{ name: "Work", quantity: 1, unitPriceCents: 10000 }] }); // uses the $50
    await syncStripeRefund(pi, 15000);
    expect((await db.payment.findUniqueOrThrow({ where: { id: p.id } })).refundedCents).toBe(10000);
    expect(await db.emailMessage.count({ where: { businessId: s.bid, template: "owner.notice", dedupeKey: { startsWith: `payment:${p.id}:refund-credit-used:` } } })).toBeGreaterThan(0);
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

  it("with a $100 discount: part-paid, small invoice, a draft job invoice edited past the price, paid, refunded: the same checks", async () => {
    const s = await setup();
    const { deposit, job, bill } = await bookedWithDeposit(s, 10000); // $900 price, $450 deposit
    const look = async (want: Partial<Awaited<ReturnType<typeof ledger>>>) => expect(await ledger(s.clientId)).toMatchObject(want);

    const first = (await recordPayment(s.owner, { invoiceId: deposit.id, method: "ETRANSFER", amountCents: 20000 }))!;
    await look({ paid: 20000, credited: 20000, owed: 25000, depositDue: 25000, billed: 0 });

    const small = await bill(2000, "Materials"); // takes $20 of the discount; the deposit stays open
    expect((await db.invoice.findUniqueOrThrow({ where: { id: small.id } })).discountCents).toBe(2000);
    await look({ paid: 20000, credited: 20000, owed: 25000, depositDue: 25000, billed: 0 });

    const draft = await createCustomInvoice(s.owner, { clientId: s.clientId, jobId: job.id, subject: "Work", lines: [{ name: "Work", quantity: 1, unitPriceCents: 30000 }] });
    expect([draft.discountCents, draft.totalCents]).toEqual([8000, 22000]); // the rest of the discount; $20 + $300 + $450 is under the price
    expect((await db.invoice.findUniqueOrThrow({ where: { id: deposit.id } })).status).toBe("AWAITING_PAYMENT");

    const [line] = await db.invoiceLineItem.findMany({ where: { invoiceId: draft.id } });
    await updateDraftInvoice(s.owner, draft.id, { lines: [{ id: line.id, name: "Work", quantity: 1, unitPriceCents: 98000 }], discountCents: 8000, paymentTerms: "NET_15", message: "" });
    await markSent(s.owner, draft.id); // past the price: the deposit is brought down to the $200 paid and taken off here
    expect((await db.invoice.findUniqueOrThrow({ where: { id: draft.id } })).totalCents).toBe(70000);
    await look({ paid: 20000, credited: 20000, owed: 70000, depositDue: 0, billed: 90000 });

    const rest = (await recordPayment(s.owner, { invoiceId: draft.id, method: "ETRANSFER", amountCents: 70000 }))!;
    await look({ paid: 90000, credited: 20000, owed: 0, depositDue: 0, billed: 90000 });

    await refundPayment(s.owner, { paymentId: rest.id, amountCents: 70000, expectRefundedCents: 0 });
    await look({ paid: 20000, credited: 20000, owed: 70000, depositDue: 0, billed: 90000 });
    await refundPayment(s.owner, { paymentId: first.id, amountCents: 20000, expectRefundedCents: 0 }); // the job invoice asks for it again
    await look({ paid: 0, credited: 0, owed: 90000, depositDue: 0, billed: 90000, unused: 0 });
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

describe("deposit rule: third verifier's scenarios", () => {
  /** Edit a draft's one work line to `cents`, keeping its credit lines. */
  const editTo = async (s: S, invoiceId: string, cents: number) => {
    const inv = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { lineItems: true } });
    const work = inv.lineItems.find((l) => l.totalCents > 0)!;
    await updateDraftInvoice({ ...s.owner, id: s.owner.id }, invoiceId, { lines: [{ id: work.id, name: work.name, quantity: 1, unitPriceCents: cents }], discountCents: 0, paymentTerms: inv.paymentTerms, message: "" });
    return db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  };

  it("2c: a draft edited up takes the rest of a paid deposit (held as credit) off, so the client isn't asked twice", async () => {
    const s = await setup();
    const { deposit, job } = await bookedWithDeposit(s);
    await recordPayment({ id: null, businessId: s.bid }, { invoiceId: deposit.id, method: "ETRANSFER", amountCents: 50000, reference: "deposit" });
    const draft = await createCustomInvoice(s.owner, { clientId: s.clientId, jobId: job.id, subject: "Work", lines: [{ name: "Work", quantity: 1, unitPriceCents: 2000 }] });
    expect(draft.totalCents).toBe(0); // $20 of the deposit came off; $480 is held as credit
    const edited = await editTo(s, draft.id, 98000);
    expect(edited.totalCents).toBe(48000); // $980 less the whole $500 deposit
    await markSent(s.owner, draft.id);
    const l = await ledger(s.clientId);
    expect(l.unused).toBe(0);
  }, 30_000);

  it("2d: a draft edited up takes the client's open account credit, as a new invoice would", async () => {
    const s = await setup();
    await db.clientCredit.create({ data: { businessId: s.bid, clientId: s.clientId, amountCents: 10000, reason: "Goodwill" } });
    const draft = await createCustomInvoice(s.owner, { clientId: s.clientId, subject: "Work", lines: [{ name: "Work", quantity: 1, unitPriceCents: 2000 }] });
    expect(draft.totalCents).toBe(0);
    const edited = await editTo(s, draft.id, 50000);
    expect(edited.totalCents).toBe(40000); // $500 less the whole $100 credit
    expect(await db.clientCredit.count({ where: { clientId: s.clientId, appliedToInvoiceId: null } })).toBe(0);
  }, 30_000);

  it("5b/5c: a deposit invoice can't be written off (it closes when the job is invoiced)", async () => {
    const s = await setup();
    const { deposit } = await bookedWithDeposit(s);
    await expect(setBadDebt(s.owner, deposit.id, true)).rejects.toThrow(/deposit/i);
    await recordPayment({ id: null, businessId: s.bid }, { invoiceId: deposit.id, method: "ETRANSFER", amountCents: 20000, reference: "part" });
    await expect(setBadDebt(s.owner, deposit.id, true)).rejects.toThrow(/deposit/i);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: deposit.id } })).status).toBe("AWAITING_PAYMENT");
  }, 30_000);
});

describe("deposit rule: draft edits and account credit (fourth check)", () => {
  const edit = async (s: S, invoiceId: string, cents: number) => {
    const inv = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { lineItems: true } });
    const work = inv.lineItems.find((l) => l.totalCents > 0)!;
    await updateDraftInvoice({ ...s.owner, id: s.owner.id }, invoiceId, { lines: [{ id: work.id, name: work.name, quantity: 1, unitPriceCents: cents }], discountCents: 0, paymentTerms: inv.paymentTerms, message: "" });
    return db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  };
  const openCredit = async (clientId: string) => (await db.clientCredit.aggregate({ where: { clientId, appliedToInvoiceId: null }, _sum: { amountCents: true } }))._sum.amountCents ?? 0;

  it("M1: a part-paid draft can still be edited after the client gets credit, and credit only covers what is still owed", async () => {
    const s = await setup();
    const partPaid = async () => {
      const d = await createCustomInvoice(s.owner, { clientId: s.clientId, subject: "Work", lines: [{ name: "Work", quantity: 1, unitPriceCents: 10000 }] });
      await recordPayment({ id: null, businessId: s.bid }, { invoiceId: d.id, method: "CASH", amountCents: 6000, reference: "at the door" });
      return d;
    };
    const a = await partPaid(), b = await partPaid();
    await db.clientCredit.create({ data: { businessId: s.bid, clientId: s.clientId, amountCents: 20000, reason: "Goodwill" } });
    // Same price (a terms-only edit): credit covers the $40 still owed, nothing more, and the draft is paid.
    expect(await edit(s, a.id, 10000)).toMatchObject({ totalCents: 6000, status: "PAID" });
    expect(await openCredit(s.clientId)).toBe(16000);
    // Edited up to $150: $90 still owed after the $60 paid, so $90 of credit.
    expect(await edit(s, b.id, 15000)).toMatchObject({ totalCents: 6000, status: "PAID" });
    expect(await openCredit(s.clientId)).toBe(7000); // $200 less $40 and $90 used: nothing used twice, nothing lost
  }, 30_000);

  it("M2: credit taken by an edit up comes back when the draft is edited down (a typo doesn't lock it)", async () => {
    const s = await setup();
    await db.clientCredit.create({ data: { businessId: s.bid, clientId: s.clientId, amountCents: 50000, reason: "Goodwill" } });
    const draft = await createCustomInvoice(s.owner, { clientId: s.clientId, subject: "Work", lines: [{ name: "Work", quantity: 1, unitPriceCents: 1000 }] });
    expect(draft.totalCents).toBe(0);
    expect((await edit(s, draft.id, 300000)).totalCents).toBe(250000); // the typo: all $500 used
    expect(await openCredit(s.clientId)).toBe(0);
    expect((await edit(s, draft.id, 30000)).totalCents).toBe(0); // corrected: $300 of credit used, $200 given back
    expect(await openCredit(s.clientId)).toBe(20000);
    await voidInvoice(s.owner, draft.id, "test");
    expect(await openCredit(s.clientId)).toBe(50000);
  }, 30_000);
});

describe("deposit rule: draft edits under load (fifth check)", () => {
  const edit = async (s: S, invoiceId: string, cents: number) => {
    const inv = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { lineItems: true } });
    const work = inv.lineItems.find((l) => l.totalCents > 0)!;
    await updateDraftInvoice({ ...s.owner, id: s.owner.id }, invoiceId, { lines: [{ id: work.id, name: work.name, quantity: 1, unitPriceCents: cents }], discountCents: 0, paymentTerms: inv.paymentTerms, message: "" });
  };
  /** The draft's credit lines match the credit rows applied to it, and the client's credit adds up to what they were given. */
  const consistent = async (clientId: string, invoiceId: string, given: number) => {
    const lines = (await db.invoiceLineItem.findMany({ where: { invoiceId } })).filter((l) => l.totalCents < 0).reduce((n, l) => n - l.totalCents, 0);
    const rows = await db.clientCredit.findMany({ where: { clientId } });
    expect(rows.filter((r) => r.appliedToInvoiceId === invoiceId).reduce((n, r) => n + r.amountCents, 0)).toBe(lines);
    expect(rows.reduce((n, r) => n + r.amountCents, 0)).toBe(given);
  };

  it("two saves of the same draft at once don't put its credit on twice", async () => {
    const s = await setup();
    await db.clientCredit.create({ data: { businessId: s.bid, clientId: s.clientId, amountCents: 10000, reason: "Goodwill" } });
    const draft = await createCustomInvoice(s.owner, { clientId: s.clientId, subject: "Work", lines: [{ name: "Work", quantity: 1, unitPriceCents: 4000 }] });
    for (let i = 0; i < 4; i++) {
      await Promise.allSettled([edit(s, draft.id, 6000 + i * 100), edit(s, draft.id, 7000 + i * 100)]);
      await consistent(s.clientId, draft.id, 10000);
    }
  }, 60_000);

  it("a referral reward split by a partial use keeps its referral on both parts", async () => {
    const s = await setup();
    const other = await db.client.findFirstOrThrow({ where: { businessId: s.bid, id: { not: s.clientId } } });
    const ref = await db.referral.create({ data: { businessId: s.bid, referrerId: s.clientId, refereeId: `${other.id}-${tag()}`, status: "QUALIFIED", rewardCents: 2500 } });
    await db.clientCredit.create({ data: { businessId: s.bid, clientId: s.clientId, amountCents: 2500, reason: "Referral reward", referralId: ref.id } });
    await createCustomInvoice(s.owner, { clientId: s.clientId, subject: "Work", lines: [{ name: "Work", quantity: 1, unitPriceCents: 1000 }] });
    const rows = await db.clientCredit.findMany({ where: { clientId: s.clientId } });
    expect(rows.map((r) => r.amountCents).sort((a, b) => a - b)).toEqual([1000, 1500]);
    expect(rows.every((r) => r.referralId === ref.id)).toBe(true);
  }, 30_000);
});

describe("deposit rule: concurrency (sixth check)", () => {
  const edit = async (s: S, invoiceId: string, cents: number) => {
    const inv = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { lineItems: true } });
    const work = inv.lineItems.find((l) => l.totalCents > 0)!;
    await updateDraftInvoice({ ...s.owner, id: s.owner.id }, invoiceId, { lines: [{ id: work.id, name: work.name, quantity: 1, unitPriceCents: cents }], discountCents: 0, paymentTerms: inv.paymentTerms, message: "" });
  };
  const total = async (clientId: string) => (await db.clientCredit.aggregate({ where: { clientId }, _sum: { amountCents: true } }))._sum.amountCents ?? 0;
  /** Every credit line on a live invoice has its money behind it, and no more. */
  const backed = async (clientId: string) => {
    const lines = (await db.invoiceLineItem.findMany({ where: { invoice: { clientId, status: { not: "VOID" } }, totalCents: { lt: 0 } } })).reduce((n, l) => n - l.totalCents, 0);
    const applied = (await db.clientCredit.aggregate({ where: { clientId, appliedToInvoiceId: { not: null } }, _sum: { amountCents: true } }))._sum.amountCents ?? 0;
    expect(applied).toBe(lines);
  };

  it("an edit racing a new invoice for the same client never creates or destroys credit", async () => {
    const s = await setup();
    await db.clientCredit.create({ data: { businessId: s.bid, clientId: s.clientId, amountCents: 50000, reason: "Goodwill" } });
    const draft = await createCustomInvoice(s.owner, { clientId: s.clientId, subject: "Work", lines: [{ name: "Work", quantity: 1, unitPriceCents: 4000 }] });
    for (let i = 0; i < 8; i++) {
      await Promise.allSettled([
        edit(s, draft.id, i % 2 ? 2000 : 9000),
        createCustomInvoice(s.owner, { clientId: s.clientId, subject: `Other ${i}`, lines: [{ name: "Other", quantity: 1, unitPriceCents: 500 }] }),
      ]);
      expect(await total(s.clientId)).toBe(50000);
      await backed(s.clientId);
    }
  }, 120_000);

  it("voiding a draft while it is edited doesn't deadlock", async () => {
    const s = await setup();
    await db.clientCredit.create({ data: { businessId: s.bid, clientId: s.clientId, amountCents: 10000, reason: "Goodwill" } });
    for (let i = 0; i < 6; i++) {
      const draft = await createCustomInvoice(s.owner, { clientId: s.clientId, subject: `Work ${i}`, lines: [{ name: "Work", quantity: 1, unitPriceCents: 4000 }] });
      const out = await Promise.allSettled([voidInvoice(s.owner, draft.id, "test"), edit(s, draft.id, 6000)]);
      for (const r of out) if (r.status === "rejected") expect(String(r.reason)).not.toMatch(/deadlock|P2034|write conflict/i);
      expect(await total(s.clientId)).toBe(10000);
      await backed(s.clientId);
    }
  }, 120_000);

  it("refunding a deposit while the draft that carries it is edited doesn't deadlock", async () => {
    for (let i = 0; i < 4; i++) {
      const s = await setup();
      const { deposit, job } = await bookedWithDeposit(s);
      const pay = (await recordPayment({ id: null, businessId: s.bid }, { invoiceId: deposit.id, method: "ETRANSFER", amountCents: 50000, reference: "deposit" }))!;
      const draft = await createCustomInvoice(s.owner, { clientId: s.clientId, jobId: job.id, subject: "Work", lines: [{ name: "Work", quantity: 1, unitPriceCents: 98000 }] });
      const out = await Promise.allSettled([
        refundPayment({ id: s.owner.id, businessId: s.bid }, { paymentId: pay.id, amountCents: 10000, expectRefundedCents: 0 }, async () => { throw new Error("no Stripe for e-Transfer"); }),
        edit(s, draft.id, 97000),
      ]);
      for (const r of out) if (r.status === "rejected") expect(String(r.reason)).not.toMatch(/deadlock|P2034|write conflict/i);
      await markSent(s.owner, draft.id); // the ledger counts what is asked for on sent invoices
      await ledger(s.clientId);
    }
  }, 120_000);

  it("voiding one invoice that used part of a referral reward leaves the referral 'used' while another still uses the rest", async () => {
    const s = await setup();
    const other = await db.client.findFirstOrThrow({ where: { businessId: s.bid, id: { not: s.clientId } } });
    const ref = await db.referral.create({ data: { businessId: s.bid, referrerId: s.clientId, refereeId: `${other.id}-${tag()}`, status: "QUALIFIED", rewardCents: 2500 } });
    await db.clientCredit.create({ data: { businessId: s.bid, clientId: s.clientId, amountCents: 2500, reason: "Referral reward", referralId: ref.id } });
    const a = await createCustomInvoice(s.owner, { clientId: s.clientId, subject: "A", lines: [{ name: "A", quantity: 1, unitPriceCents: 1000 }] });
    await createCustomInvoice(s.owner, { clientId: s.clientId, subject: "B", lines: [{ name: "B", quantity: 1, unitPriceCents: 1500 }] });
    expect((await db.referral.findUniqueOrThrow({ where: { id: ref.id } })).status).toBe("REWARDED");
    await voidInvoice(s.owner, a.id, "test");
    expect((await db.referral.findUniqueOrThrow({ where: { id: ref.id } })).status).toBe("REWARDED");
  }, 30_000);
});
