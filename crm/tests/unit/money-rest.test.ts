// The rest of the independent money review, as pure rules: deposits once the job is invoiced, refunds of used deposits,
// refunds the client keeps, one job-revenue rule, whole-percent deposits, part months, instalment tax, stored quantities,
// ice melt on a visit's own lines, and reminders that survive a skipped hour.
import { describe, expect, it } from "vitest";
import { depositOnJobInvoice, depositPastPrice, depositRefundSplit, depositSettingProblem, invoiceTotals, jobRevenueCents, refundSettleCents, workNetCents } from "@/server/billing/invoice";
import { splitCents } from "@/server/billing/instalments";
import { periodsDue, prorate } from "@/server/billing/periods";
import { chargesForVisit } from "@/server/billing/charges";
import { lineTotal, qty } from "@/server/money";
import { reminderDates } from "@/server/scheduler";

describe("a deposit once the job's own invoice exists", () => {
  const d = { status: "AWAITING_PAYMENT" as const, totalCents: 50000, amountPaidCents: 0, appliedToInvoiceId: null };
  it("unpaid: voided, so the client can't pay the deposit on top of the full invoice", () => expect(depositOnJobInvoice(d, true)).toBe("void"));
  it("part-paid: brought down to what was paid (that part is the credit)", () => expect(depositOnJobInvoice({ ...d, amountPaidCents: 20000, appliedToInvoiceId: "inv" }, true)).toBe("shrink"));
  it("not billed in full yet (a visit, materials): left alone, still owed", () => {
    expect(depositOnJobInvoice(d, false)).toBeNull();
    expect(depositOnJobInvoice({ ...d, amountPaidCents: 20000 }, false)).toBeNull();
    expect(depositPastPrice(2000, 50000, 100000)).toBe(false); // $20 of materials: the $500 deposit is still owed
    expect(depositPastPrice(50000, 50000, 100000)).toBe(false); // half billed: the deposit is the other half
    expect(depositPastPrice(95000, 50000, 100000)).toBe(true); // nearly all of it on one invoice: the deposit stops
    expect(depositPastPrice(100000, 45000, 90000)).toBe(true); // billed in full (before the $100 discount)
  });
  it("paid, void or already closed: left alone", () => {
    expect(depositOnJobInvoice({ ...d, status: "PAID", amountPaidCents: 50000 }, true)).toBeNull();
    expect(depositOnJobInvoice({ ...d, status: "VOID" }, true)).toBeNull();
    expect(depositOnJobInvoice({ ...d, appliedToInvoiceId: "inv" }, true)).toBeNull();
  });
});

describe("refunding a deposit already taken off a job invoice", () => {
  it("comes out of the unused remainder first, then the Less deposit line", () => {
    expect(depositRefundSplit(25000, 20000, 30000)).toEqual({ fromRest: 20000, fromLine: 5000, unplaced: 0 });
    expect(depositRefundSplit(10000, 0, 50000)).toEqual({ fromRest: 0, fromLine: 10000, unplaced: 0 });
  });
  it("what was spent elsewhere can't be placed (the form refuses it)", () => expect(depositRefundSplit(60000, 0, 50000)).toEqual({ fromRest: 0, fromLine: 50000, unplaced: 10000 }));
});

describe("a refund the client keeps", () => {
  const inv = { status: "AWAITING_PAYMENT" as const, totalCents: 10000, amountPaidCents: 8000, refundedCents: 2000, settledCents: 0 };
  it("takes the refunded part off so the invoice is paid again", () => expect(refundSettleCents(inv)).toBe(2000));
  it("never more than the balance, never twice, only on an open invoice", () => {
    expect(refundSettleCents({ ...inv, totalCents: 9000 })).toBe(1000);
    expect(refundSettleCents({ ...inv, settledCents: 2000 })).toBe(0);
    expect(refundSettleCents({ ...inv, status: "PAID" })).toBe(0);
  });
});

describe("a job's revenue (job page, jobs report, snow plan report)", () => {
  it("counts the work, not the deposit credit", () => {
    expect(jobRevenueCents("j", [{ discountCents: 0, lines: [{ totalCents: 100000, jobId: "j" }, { totalCents: -50000, jobId: null }] }])).toBe(100000);
  });
  it("splits an invoice for several jobs by its lines, discount shared", () => {
    const inv = { discountCents: 3000, lines: [{ totalCents: 20000, jobId: "a" }, { totalCents: 10000, jobId: "b" }] };
    expect([jobRevenueCents("a", [inv]), jobRevenueCents("b", [inv])]).toEqual([18000, 9000]);
  });
  it("a refund the client kept (it carries the job) lowers it", () => {
    expect(jobRevenueCents("j", [{ discountCents: 0, lines: [{ totalCents: 10000, jobId: "j" }, { totalCents: -2000, jobId: "j" }] }])).toBe(8000);
  });
});

describe("deposit settings", () => {
  it("a percent is whole", () => {
    expect(depositSettingProblem("PERCENT", 12.5)).toMatch(/whole percent/);
    expect(depositSettingProblem("PERCENT", 101)).toMatch(/whole percent/);
    expect(depositSettingProblem("PERCENT", 25)).toBeNull();
    expect(depositSettingProblem("FIXED", 12_345)).toBeNull();
  });
});

describe("a fixed monthly price in a part month", () => {
  it("the month the job starts in is billed for the days it runs", () => {
    const [first, second] = periodsDue({ startsOn: "2026-11-28", endsOn: null, invoiceDay: null }, "2026-12-01");
    expect(first).toEqual({ period: "2026-11", dueOn: "2026-11-28", days: 3, ofDays: 30 });
    expect(prorate(16000, first)).toBe(1600);
    expect(second).toEqual({ period: "2026-12", dueOn: "2026-12-01" });
    expect(prorate(16000, second)).toBe(16000);
  });
  it("so is the month it ends in; a job starting on the 1st pays the full month", () => {
    expect(periodsDue({ startsOn: "2027-03-01", endsOn: "2027-04-10", invoiceDay: null }, "2027-05-01").map((p) => [p.period, p.days ?? null])).toEqual([["2027-03", null], ["2027-04", 10]]);
  });
});

describe("seasonal instalments with GST on top", () => {
  const gst = { taxRegistered: true, taxRateBps: 500, pricesIncludeTax: false };
  it("each instalment's tax adds up to exactly the tax on the season price", () => {
    for (const [price, n] of [[100_001, 3], [33_333, 7], [49_999, 4]]) {
      const parts = splitCents(price, n);
      const tax = parts.map((c, i) => invoiceTotals([c], 0, gst, parts.slice(0, i).reduce((a, b) => a + b, 0)).taxCents);
      expect(tax.reduce((a, b) => a + b, 0)).toBe(invoiceTotals([price], 0, gst).taxCents);
    }
  });
  it("with a discount on the first one, the earlier ones count as billed (after the discount)", () => {
    const parts = splitCents(50_000, 3), off = [11, 0, 0];
    const tax = parts.map((c, i) => invoiceTotals([c], off[i], gst, parts.slice(0, i).reduce((n, p, j) => n + workNetCents([{ totalCents: p }, { totalCents: -500 }], off[j]), 0)).taxCents);
    expect(tax.reduce((a, b) => a + b, 0)).toBe(invoiceTotals([50_000], 11, gst).taxCents);
  });
  it("prices with GST included work the same way", () => {
    const inc = { ...gst, pricesIncludeTax: true }, parts = splitCents(100_001, 3);
    const tax = parts.map((c, i) => invoiceTotals([c], 0, inc, parts.slice(0, i).reduce((a, b) => a + b, 0)).taxCents);
    expect(tax.reduce((a, b) => a + b, 0)).toBe(invoiceTotals([100_001], 0, inc).taxCents);
  });
});

describe("line totals use the quantity as stored (2 decimals)", () => {
  it("1.005 is stored as 1.01, and the total follows it", () => {
    expect(qty(1.005)).toBe(1.01);
    expect(lineTotal(1.005, 10000)).toBe(10100);
    expect(lineTotal(1.004, 10000)).toBe(10000);
    expect(lineTotal(1.5, 3333)).toBe(5000);
  });
});

describe("ice melt on a visit's own lines", () => {
  const job = { kind: "RECURRING" as const, billingType: "PER_VISIT" as const, snowBillingMode: null, pricePerPushCents: null, iceMelt: false, addonsIncluded: false, lineItems: [] };
  const overrides = [{ name: "Walk clearing", quantity: 1, unitPriceCents: 3000 }, { name: "Ice melt", quantity: 1, unitPriceCents: 800 }];
  it("isn't billed when the crew said none went down", () => {
    expect(chargesForVisit(job, { iceMeltApplied: false, overrides }, 500).map((c) => c.name)).toEqual(["Walk clearing"]);
    expect(chargesForVisit(job, { iceMeltApplied: null, overrides }, 500).map((c) => c.name)).toEqual(["Walk clearing", "Ice melt"]);
  });
});

describe("visit reminders when the hourly run skips an hour", () => {
  const s = { visitReminders: true, reminderDaysBefore: 2, reminderHour: 17, reminderMorningOf: true };
  it("a reminder still due goes out on a later hour the same day (its dedupe key sends it once)", () => {
    expect(reminderDates("2026-12-01", 18, s)).toEqual(["2026-12-03"]);
    expect(reminderDates("2026-12-01", 21, s)).toEqual(["2026-12-03"]);
    expect(reminderDates("2026-12-01", 16, s)).toEqual([]);
    expect(reminderDates("2026-12-01", 8, s)).toEqual(["2026-12-01"]);
    expect(reminderDates("2026-12-01", 12, s)).toEqual([]);
  });
});
