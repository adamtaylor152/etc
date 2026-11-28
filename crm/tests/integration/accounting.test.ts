// The accountant export agrees with the reports it sits beside: the same month gives the same GST collected, GST paid,
// payments and refunds whichever way it is read (report tables, the summary, the import files).
import { describe, expect, it } from "vitest";
import { bankLines, exportInvoices, gstSummary, importLines, monthRange, refunds } from "@/server/accounting";
import { saveClient } from "@/server/clients";
import { localDayStart, toDbDate } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { createCustomInvoice, markSent, recordPayment } from "@/server/ops/invoices";
import { refundPayment } from "@/server/ops/refunds";
import { REPORTS, totals } from "@/server/reports";

const tag = () => Math.random().toString(36).slice(2, 10);
const col = (t: { columns: [string, string][] }, label: string) => t.columns.findIndex(([l]) => l === label);

describe("accountant export", () => {
  it("matches the GST and payments reports for the same month", async () => {
    const bid = await businessId();
    const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
    const t = tag();
    // A month nobody else's data lands in, so the sums are exactly ours.
    const r = monthRange(`${2200 + Math.floor(Math.random() * 700)}-${String(1 + Math.floor(Math.random() * 12)).padStart(2, "0")}`);
    const day = (d: number) => `${r.month}-${String(d).padStart(2, "0")}`;
    const clientId = await saveClient(owner, {
      firstName: "Acct", lastName: `Export${t}`, emails: [{ address: `acct-${t}@example.test`, label: "Main" }], phones: [], tags: [], contacts: [],
      followUpQuotes: false, followUpInvoices: false, visitReminders: false, marketingOptOut: true, smsOptIn: false, doNotService: false, property: { formatted: `${t} Ledger Rd SW, Calgary` },
    });
    const issue = async (cents: number, taxCents: number, status?: "VOID") => {
      const inv = await createCustomInvoice(owner, { clientId, subject: "export", lines: [{ name: "Work", quantity: 1, unitPriceCents: cents - 1000 }, { name: "More work", quantity: 2, unitPriceCents: 500 }] });
      await markSent(owner, inv.id);
      // GST as a registered business would have it (the shared test business isn't registered; changing it would race other tests).
      return db.invoice.update({ where: { id: inv.id }, data: { issuedOn: toDbDate(day(10)), dueOn: toDbDate(day(24)), taxCents, ...(status ? { status } : {}) } });
    };
    const a = await issue(10500, 500), b = await issue(6300, 300);
    await issue(9999, 476, "VOID"); // void: no GST
    const p = (await recordPayment(owner, { invoiceId: a.id, method: "CASH", amountCents: 4000, receivedAt: localDayStart(day(12)) }))!;
    await recordPayment(owner, { invoiceId: b.id, method: "CARD", amountCents: 6300, feeCents: 213, receivedAt: localDayStart(day(20)) });
    await refundPayment(owner, { paymentId: p.id, amountCents: 1500, expectRefundedCents: 0 }, async () => { throw new Error("no Stripe for cash"); });
    await db.activityEvent.updateMany({ where: { type: "payment.refunded", entityId: a.id }, data: { at: localDayStart(day(15)) } });
    await db.expense.createMany({ data: [
      { businessId: bid, date: toDbDate(day(3)), description: "Ice melt", vendor: "=Co-op", amountCents: 4200, gstCents: 200 },
      { businessId: bid, date: toDbDate(day(28)), description: "Fuel", amountCents: 6300, gstCents: 300 },
    ] });

    const [gst, gstPaid, pays, invs, s, files, bank, refs] = await Promise.all([
      REPORTS.gst.run(bid, r), REPORTS["gst-paid"].run(bid, r), REPORTS.payments.run(bid, r), REPORTS.invoices.run(bid, r), gstSummary(bid, r), exportInvoices(bid, r), bankLines(bid, r), refunds(bid, r),
    ]);
    // GST collected: the report, the summary, the invoices report's GST column and the import files' line taxes.
    expect(s).toMatchObject({ collectedCents: 800, paidCents: 500, netCents: 300, invoices: 2, expenses: 2 });
    expect(totals(gst)[4]).toBe(s.collectedCents);
    expect(totals(invs)[col(invs, s.taxName)]).toBe(s.collectedCents);
    expect(files.list.flatMap((i) => importLines(i).lines).reduce((n, l) => n + l.taxCents, 0)).toBe(s.collectedCents);
    expect(files.list.map((i) => i.number).sort()).toEqual([a.number, b.number].sort());
    // GST paid and sales before tax.
    expect(totals(gstPaid)[5]).toBe(s.paidCents);
    expect(s.salesCents).toBe(10500 + 6300 - 800);
    // Payments: received, refunded, card fees; the bank lines are the same money in and the refund out.
    expect(totals(pays)[col(pays, "Amount")]).toBe(10300);
    expect(totals(pays)[col(pays, "Refunded")]).toBe(1500);
    expect(totals(pays)[col(pays, "Card fee")]).toBe(213);
    expect(refs.map((x) => [x.date, x.cents, x.invoice, x.how])).toEqual([[day(15), 1500, a.number, "Recorded"]]);
    expect(bank.map((l) => l.cents)).toEqual([4000, -1500, 6300]);
    expect(bank.reduce((n, l) => n + l.cents, 0)).toBe(totals(pays)[col(pays, "Net")]);
  }, 30_000);
});
