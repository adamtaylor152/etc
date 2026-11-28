import { describe, expect, it } from "vitest";
import { parseCsv } from "@/server/csv";
import {
  allocate, importCsv, importLines, monthRange, QBO_INVOICE_COLUMNS, quickbooksBankRows, quickbooksInvoiceRows, XERO_INVOICE_COLUMNS, xeroBankRows, xeroInvoiceRows, type ExportInvoice,
} from "@/server/accounting";

describe("monthRange", () => {
  it("defaults to last month and takes YYYY-MM", () => {
    expect(monthRange(undefined, "2026-11-28")).toEqual({ month: "2026-10", from: "2026-10-01", to: "2026-10-31" });
    expect(monthRange(undefined, "2026-01-05")).toMatchObject({ month: "2025-12", from: "2025-12-01", to: "2025-12-31" });
    expect(monthRange("2028-02", "2026-11-28")).toEqual({ month: "2028-02", from: "2028-02-01", to: "2028-02-29" });
    expect(monthRange("2026-13", "2026-11-28").month).toBe("2026-10");
  });
});

describe("allocate", () => {
  it("splits in proportion and adds up exactly", () => {
    expect(allocate(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(allocate(1300, [10000, 3000])).toEqual([1000, 300]);
    expect(allocate(5, [0, 0])).toEqual([5, 0]);
    expect(allocate(0, [])).toEqual([]);
  });
});

// Two lines (2 × $50 and 1 × $30), $13 off the invoice, 5% GST on top: 117.00 + 5.85 = 122.85. $50 paid so far.
const inv: ExportInvoice = {
  number: 1042, client: "Jane Doe", email: "jane@example.test", issuedOn: "2026-10-03", dueOn: "2026-10-17", subject: "Fall cleanup", discountCents: 1300, taxCents: 585,
  lines: [
    { name: "Leaf cleanup", description: null, quantity: 2, unitPriceCents: 5000, totalCents: 10000, serviceDate: "2026-10-02" },
    { name: "Gutter clean", description: "Front and back", quantity: 1, unitPriceCents: 3000, totalCents: 3000, serviceDate: null },
  ],
};
const tax = { taxName: "GST" };
const csvRows = (rows: unknown[][]) => parseCsv(importCsv(rows));

describe("import mapping: two lines, a discount, GST and a partial payment", () => {
  it("spreads the discount and GST over the lines to the cent", () => {
    const { lines, credits } = importLines(inv);
    expect(lines.map((l) => [l.amountCents, l.taxCents, l.quantity, l.rateCents])).toEqual([[9000, 450, 1, 9000], [2700, 135, 1, 2700]]);
    expect(lines.reduce((a, l) => a + l.amountCents + l.taxCents, 0)).toBe(12285);
    expect(lines[0].description).toBe("Leaf cleanup (2 × $50.00, less $10.00 discount)");
    expect(credits).toEqual([]);
  });

  it("QuickBooks Online: one row per line, GST code and amount on each", () => {
    const [head, ...rows] = csvRows([QBO_INVOICE_COLUMNS, ...quickbooksInvoiceRows(inv, tax)]);
    expect(head).toEqual(QBO_INVOICE_COLUMNS);
    const col = (r: string[], c: string) => r[head.indexOf(c)];
    expect(rows.map((r) => [col(r, "Invoice number"), col(r, "Customer"), col(r, "Invoice date"), col(r, "Due date"), col(r, "Item amount"), col(r, "Item tax code"), col(r, "Item tax amount")])).toEqual([
      ["1042", "Jane Doe", "03/10/2026", "17/10/2026", "90.00", "GST", "4.50"],
      ["1042", "Jane Doe", "03/10/2026", "17/10/2026", "27.00", "GST", "1.35"],
    ]);
    expect(col(rows[0], "Service date")).toBe("02/10/2026");
    expect(rows.every((r) => !r[head.indexOf("Item amount")].startsWith("-"))).toBe(true); // no negative lines
  });

  it("Xero: template columns, GST tax type and amount, the discount inside the lines", () => {
    const [head, ...rows] = csvRows([XERO_INVOICE_COLUMNS, ...xeroInvoiceRows(inv, tax)]);
    expect(head.filter((c) => c.startsWith("*"))).toEqual(["*ContactName", "*InvoiceNumber", "*InvoiceDate", "*DueDate", "*Description", "*Quantity", "*UnitAmount", "*AccountCode", "*TaxType"]);
    const col = (r: string[], c: string) => r[head.indexOf(c)];
    expect(rows.map((r) => [col(r, "*ContactName"), col(r, "*InvoiceNumber"), col(r, "*InvoiceDate"), col(r, "*Quantity"), col(r, "*UnitAmount"), col(r, "*AccountCode"), col(r, "*TaxType"), col(r, "TaxAmount")])).toEqual([
      ["Jane Doe", "INV-1042", "3 Oct 2026", "1", "90.00", "200", "GST", "4.50"],
      ["Jane Doe", "INV-1042", "3 Oct 2026", "1", "27.00", "200", "GST", "1.35"],
    ]);
  });

  it("a line with no discount keeps its quantity and price; a used deposit is a no-tax credit line in Xero and a memo in QuickBooks", () => {
    const plain = { ...inv, discountCents: 0, taxCents: 650, lines: [...inv.lines, { name: "Less deposit", description: null, quantity: 1, unitPriceCents: -2000, totalCents: -2000, serviceDate: null }] };
    expect(importLines(plain).lines.map((l) => [l.quantity, l.rateCents, l.amountCents, l.taxCents])).toEqual([[2, 5000, 10000, 500], [1, 3000, 3000, 150]]);
    const x = xeroInvoiceRows(plain, tax);
    expect(x[2]).toContain("Less deposit");
    expect(x[2][XERO_INVOICE_COLUMNS.indexOf("*UnitAmount")]).toBe("-20.00");
    expect(x[2][XERO_INVOICE_COLUMNS.indexOf("*TaxType")]).toBe("Tax Exempt");
    const q = quickbooksInvoiceRows(plain, tax);
    expect(q).toHaveLength(2);
    expect(q[0][QBO_INVOICE_COLUMNS.indexOf("Memo")]).toBe("Fall cleanup. Less deposit: $20.00 paid as a deposit; apply that payment to this invoice");
  });

  it("no GST on the invoice: exempt codes, no tax", () => {
    const q = quickbooksInvoiceRows({ ...inv, taxCents: 0 }, tax);
    expect(q.map((r) => r[QBO_INVOICE_COLUMNS.indexOf("Item tax code")])).toEqual(["Exempt", "Exempt"]);
  });

  it("QuickBooks: deposit invoices are left out (the job's invoice is the sale), so the deposit isn't counted twice", () => {
    const dep: ExportInvoice = { ...inv, number: 1040, kind: "DEPOSIT", discountCents: 0, taxCents: 0, lines: [{ name: "Deposit for quote #12", description: null, quantity: 1, unitPriceCents: 5000, totalCents: 5000, serviceDate: null }] };
    expect(quickbooksInvoiceRows(dep, tax)).toEqual([]);
    expect(xeroInvoiceRows(dep, tax)).toHaveLength(1); // Xero takes the job invoice's negative "Less deposit" line instead
  });

  it("QuickBooks: a referral credit comes off the line amounts (no receivable left open); a deposit used stays in the memo", () => {
    const withCredits = { ...inv, discountCents: 0, taxCents: 650, lines: [...inv.lines,
      { name: "Less deposit (invoice #1040)", description: null, quantity: 1, unitPriceCents: -2000, totalCents: -2000, serviceDate: null },
      { name: "Referral reward for Sam Lee", description: null, quantity: 1, unitPriceCents: -2500, totalCents: -2500, serviceDate: null }] };
    const q = quickbooksInvoiceRows(withCredits, tax);
    const amount = (c: string) => q.reduce((n, r) => n + Math.round(Number(r[QBO_INVOICE_COLUMNS.indexOf(c)]) * 100), 0);
    expect([amount("Item amount"), amount("Item tax amount")]).toEqual([13000 - 2500, 650]); // + $6.50 GST, less the $20 deposit paid = what the invoice asks
    expect(q[0][QBO_INVOICE_COLUMNS.indexOf("Memo")]).toBe("Fall cleanup. Less deposit (invoice #1040): $20.00 paid as a deposit; apply that payment to this invoice. Referral reward for Sam Lee: $25.00 taken off the lines");
    expect(q.every((r) => !r[QBO_INVOICE_COLUMNS.indexOf("Item amount")].startsWith("-"))).toBe(true);
  });

  it("QuickBooks: an overpayment credit is money already paid, so it stays in the memo and the sale keeps its amount", () => {
    const withCredit = { ...inv, discountCents: 0, taxCents: 650, lines: [...inv.lines,
      { name: "Credit from overpayment on invoice #1039", description: null, quantity: 1, unitPriceCents: -2500, totalCents: -2500, serviceDate: null }] };
    const q = quickbooksInvoiceRows(withCredit, tax);
    expect(q.reduce((n, r) => n + Math.round(Number(r[QBO_INVOICE_COLUMNS.indexOf("Item amount")]) * 100), 0)).toBe(13000);
    expect(q[0][QBO_INVOICE_COLUMNS.indexOf("Memo")]).toBe("Fall cleanup. Credit from overpayment on invoice #1039: $25.00 already paid; apply that payment to this invoice");
    const bank = [{ date: "2026-10-05", cents: 5000, extraCents: 2500, client: "Jane Doe", invoice: 1039, what: "Payment (e-Transfer) from" }];
    expect(csvRows(quickbooksBankRows(bank)).slice(1)[0].slice(1)).toEqual(["Payment (e-Transfer) from Jane Doe invoice 1039", "75.00"]);
    expect(csvRows(xeroBankRows(bank)).slice(1)[0][1]).toBe("75.00"); // Xero too: all the money that came in
  });

  it("Xero: an overpayment credit is money already paid, so it is not a negative sales line; the reference names it", () => {
    const withCredit = { ...inv, discountCents: 0, taxCents: 650, lines: [...inv.lines,
      { name: "Credit from overpayment on invoice #1039", description: null, quantity: 1, unitPriceCents: -2500, totalCents: -2500, serviceDate: null }] };
    const x = xeroInvoiceRows(withCredit, tax);
    expect(x.map((r) => r[XERO_INVOICE_COLUMNS.indexOf("*Description")])).not.toContain("Credit from overpayment on invoice #1039");
    expect(x.reduce((n, r) => n + Math.round(Number(r[XERO_INVOICE_COLUMNS.indexOf("*UnitAmount")]) * 100) * Number(r[XERO_INVOICE_COLUMNS.indexOf("*Quantity")]), 0)).toBe(13000); // the sale keeps its amount
    expect(x[0][XERO_INVOICE_COLUMNS.indexOf("Reference")]).toBe("Fall cleanup. Credit from overpayment on invoice #1039: $25.00 already paid; apply that payment to this invoice");
  });

  it("QuickBooks: a deposit payment's bank line names the job invoice it went toward", () => {
    const lines = [{ date: "2026-10-05", cents: 5000, client: "Jane Doe", invoice: 1040, depositFor: 1042, what: "Deposit (e-Transfer) from" }, { date: "2026-10-06", cents: 5000, client: "Jane Doe", invoice: 1041, depositFor: null, what: "Deposit (e-Transfer) from" }];
    expect(csvRows(quickbooksBankRows(lines)).slice(1).map((r) => r[1])).toEqual(["Deposit (e-Transfer) from Jane Doe invoice 1042", "Deposit (e-Transfer) from Jane Doe, no invoice yet"]);
    expect(csvRows(xeroBankRows(lines))[1][4]).toBe("INV-1040");
  });

  it("the partial payment and a refund become bank lines; amounts stay numbers, text can't run as a formula", () => {
    const lines = [{ date: "2026-10-05", cents: 5000, client: "Jane Doe", invoice: 1042, what: "Payment (e-Transfer) from" }, { date: "2026-10-09", cents: -1000, client: "=HYPERLINK(1)", invoice: 1042, what: "Refund (cash) to" }];
    expect(csvRows(quickbooksBankRows(lines))).toEqual([["Date", "Description", "Amount"], ["05/10/2026", "Payment (e-Transfer) from Jane Doe invoice 1042", "50.00"], ["09/10/2026", "Refund (cash) to =HYPERLINK(1) invoice 1042", "-10.00"]]);
    expect(csvRows(xeroBankRows(lines))[2]).toEqual(["9 Oct 2026", "-10.00", "'=HYPERLINK(1)", "Refund (cash) to", "INV-1042"]);
  });
});
