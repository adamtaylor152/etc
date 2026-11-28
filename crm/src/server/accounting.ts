// The monthly accountant export (/reports/accountant): one month's files for the bookkeeper. The invoices, payments,
// GST and expense figures come from the same report functions as /reports (src/server/reports.ts), so they agree.
// This file adds what those don't have: refunds by the day they happened, the GST summary, and the month's invoices and
// payments in the CSV layouts QuickBooks Online and Xero import.
//
// ponytail: no live sync. Posting to QuickBooks or Xero needs the owner's own developer app with each, an OAuth
// connection (stored, refreshed tokens), customer/item/account/tax-code mapping and a record of what was already sent.
// The import files below are the one-way path that needs none of that.
import type { InvoiceStatus } from "@/generated/prisma/client";
import { toCsv } from "./csv";
import { addDays, dateOnly, toDbDate, TZ } from "./dates";
import { db } from "./db";
import { clientName } from "./queries";
import { instants, parseRange, REPORTS, totals, type Range } from "./reports";
import { overpaymentRefunds } from "./ops/refunds";

/** ?month=YYYY-MM, else last month, as an inclusive day range. Pure, unit-tested. */
export function monthRange(month: unknown, today?: string): Range & { month: string } {
  const m = typeof month === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? month : parseRange({ range: "last-month" }, today).from.slice(0, 7);
  const [y, mm] = m.split("-").map(Number);
  const next = mm === 12 ? `${y + 1}-01-01` : `${y}-${String(mm + 1).padStart(2, "0")}-01`;
  return { month: m, from: `${m}-01`, to: addDays(next, -1) };
}

/** The statuses whose invoices count as issued for GST: what REPORTS.gst counts (drafts and void invoices don't). */
export const ISSUED: InvoiceStatus[] = ["AWAITING_PAYMENT", "PAID", "BAD_DEBT"];

/** GST collected, GST paid on expenses and the difference, summed from the two GST reports themselves. */
export async function gstSummary(businessId: string, r: Range) {
  const [collected, paid, biz] = await Promise.all([REPORTS.gst.run(businessId, r), REPORTS["gst-paid"].run(businessId, r), db.business.findUniqueOrThrow({ where: { id: businessId } })]);
  const c = totals(collected), p = totals(paid);
  const s = { salesCents: c[3] ?? 0, collectedCents: c[4] ?? 0, expensesCents: p[6] ?? 0, paidCents: p[5] ?? 0, invoices: collected.rows.length, expenses: paid.rows.length };
  return { ...s, netCents: s.collectedCents - s.paidCents, taxName: biz.taxName, registered: biz.taxRegistered };
}

/** Refunds made in the period, by the day they were made (the payments report shows them against the payment's day). */
export async function refunds(businessId: string, r: Range) {
  const events = await db.activityEvent.findMany({ where: { businessId, type: "payment.refunded", at: instants(r) }, orderBy: { at: "asc" } });
  const [invs, clients] = await Promise.all([
    db.invoice.findMany({ where: { id: { in: events.map((e) => e.entityId) } }, select: { id: true, number: true } }),
    db.client.findMany({ where: { id: { in: events.map((e) => e.clientId).filter((x): x is string => !!x) } } }),
  ]);
  return events.map((e) => {
    const d = (e.data ?? {}) as { amountCents?: number; method?: string; via?: string; tip?: boolean; reason?: string };
    const c = clients.find((x) => x.id === e.clientId);
    return {
      date: e.at.toLocaleDateString("en-CA", { timeZone: TZ }), client: c ? clientName(c) : "", invoice: invs.find((i) => i.id === e.entityId)?.number ?? null,
      method: d.method ?? "", cents: d.amountCents ?? 0, tip: !!d.tip, how: d.via === "stripe" ? "Card refund" : d.via === "stripe-dashboard" ? "Refunded in the card dashboard" : "Recorded", reason: d.reason ?? "",
    };
  });
}

// ---- Import files -------------------------------------------------------------------------------------------------

export type ExportLine = { name: string; description: string | null; quantity: number; unitPriceCents: number; totalCents: number; serviceDate: string | null };
export type ExportInvoice = { number: number; kind?: "STANDARD" | "DEPOSIT"; client: string; email: string; issuedOn: string; dueOn: string | null; subject: string | null; discountCents: number; taxCents: number; lines: ExportLine[] };
export type ExportTax = { taxName: string };

/** Split `cents` over `weights` in proportion, whole cents, adding up exactly (largest remainder). Pure. */
export function allocate(cents: number, weights: number[]) {
  const sum = weights.reduce((a, w) => a + w, 0);
  if (!weights.length) return [];
  if (sum <= 0) return weights.map((_, i) => (i === 0 ? cents : 0));
  const raw = weights.map((w) => (cents * w) / sum), out = raw.map(Math.floor);
  let left = cents - out.reduce((a, b) => a + b, 0);
  for (const i of raw.map((v, i) => [v - Math.floor(v), i]).sort((a, b) => b[0] - a[0]).map(([, i]) => i)) { if (left-- <= 0) break; out[i]++; }
  return out;
}

/**
 * An invoice as import lines. Neither import takes a whole-invoice discount, and QuickBooks takes no negative lines,
 * so the discount is spread over the work lines in proportion (each line's amount is after its share), and the GST is
 * split over those amounts the same way, so the lines add up to the invoice's own total and tax to the cent. A line
 * whose amount no longer equals quantity × price goes in as quantity 1 with the quantity and price in its description.
 * Credit lines (a deposit or account credit used, negative) carry no GST and come back separately. Pure, unit-tested.
 */
export function importLines(inv: ExportInvoice) {
  const work = inv.lines.filter((l) => l.totalCents >= 0), credits = inv.lines.filter((l) => l.totalCents < 0);
  const off = allocate(inv.discountCents, work.map((l) => l.totalCents));
  const net = work.map((l, i) => l.totalCents - off[i]);
  const tax = allocate(inv.taxCents, net);
  const lines = work.map((l, i) => {
    const exact = off[i] === 0 && Math.round(l.quantity * l.unitPriceCents) === l.totalCents;
    const how = exact ? "" : ` (${l.quantity} × $${(l.unitPriceCents / 100).toFixed(2)}${off[i] ? `, less $${(off[i] / 100).toFixed(2)} discount` : ""})`;
    return { item: l.name, description: `${l.description ?? l.name}${how}`, quantity: exact ? l.quantity : 1, rateCents: exact ? l.unitPriceCents : net[i], amountCents: net[i], taxCents: tax[i], serviceDate: l.serviceDate };
  });
  return { lines, credits: credits.map((l) => ({ name: l.name, cents: l.totalCents })) };
}

const dmy = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
const dMonY = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const dollars = (c: number) => (c / 100).toFixed(2);
/** A line with GST on it gets the GST code, whatever the registration says today (an old invoice keeps its tax). */
const taxCode = (t: ExportTax, taxCents: number, exempt: string) => (taxCents > 0 ? t.taxName : exempt);

/**
 * QuickBooks Online (Canada) invoice import: Settings > Import data > Invoices. One row per line; rows with the same
 * invoice number make one invoice. Required: invoice number, customer, invoice date, due date, item amount, item tax
 * code (the columns are matched by hand on import, the date format is picked there: D/M/YYYY). The tax amount column
 * overrides QuickBooks' own sum. It takes no negative lines and no invoice discount, so:
 * - deposit invoices are left out: the job's own invoice is the sale, and the deposit payment (a bank line naming that
 *   invoice, quickbooksBankRows) is applied to it, so the deposit is neither counted twice nor left owing;
 * - a deposit or an overpayment used on the invoice stays out of the lines and is named in the memo: it is money already
 *   paid (that payment's bank line carries it, quickbooksBankRows), so the sale keeps its amount;
 * - any other credit (referral, goodwill, a refund not owed) comes off the line amounts like the discount,
 *   so QuickBooks asks for what the invoice asks for. Tax stays as charged (credits come off after tax, as in Xero).
 * https://quickbooks.intuit.com/learn-support/en-ca/help-article/import-export-files/import-multiple-invoices/L7E9Xrd8l_CA_en_CA
 */
export const QBO_INVOICE_COLUMNS = ["Invoice number", "Customer", "Invoice date", "Due date", "Memo", "Product/Service", "Item description", "Item quantity", "Item rate", "Item amount", "Item tax code", "Item tax amount", "Service date"];
/** The credit lines that are a deposit's money (createDraft and voidInvoice write these names). */
export const isDepositCredit = (name: string) => /^(Less deposit|Rest of deposit|Deposit returned)\b/.test(name);
/** An overpayment kept as credit (recordPayment writes that name). */
const isOverpaymentCredit = (name: string) => name.startsWith("Credit from overpayment");
/** A deposit's money or an overpayment's: already paid, not a price cut. */
const isPaidCredit = (name: string) => isDepositCredit(name) || isOverpaymentCredit(name);
export function quickbooksInvoiceRows(inv: ExportInvoice, t: ExportTax) {
  if (inv.kind === "DEPOSIT") return [];
  const other = inv.lines.filter((l) => l.totalCents < 0 && !isPaidCredit(l.name));
  // ponytail: a credit bigger than the work before tax can't all come off the lines; the memo names what is left over.
  let room = Math.max(0, inv.lines.reduce((n, l) => n + Math.max(0, l.totalCents), 0) - inv.discountCents);
  const folded = other.map((l) => { const c = Math.min(-l.totalCents, room); room -= c; return c; });
  const { lines, credits } = importLines({ ...inv, discountCents: inv.discountCents + folded.reduce((n, c) => n + c, 0), lines: inv.lines.filter((l) => l.totalCents >= 0 || isPaidCredit(l.name)) });
  const memo = [inv.subject,
    ...credits.map((c) => `${c.name}: $${dollars(-c.cents)} ${isDepositCredit(c.name) ? "paid as a deposit" : "already paid"}; apply that payment to this invoice`),
    ...other.map((l, i) => `${l.name}: $${dollars(folded[i])} taken off the lines${folded[i] < -l.totalCents ? `, $${dollars(-l.totalCents - folded[i])} to record by hand` : ""}`),
  ].filter(Boolean).join(". ");
  return lines.map((l) => [String(inv.number), inv.client, dmy(inv.issuedOn), dmy(inv.dueOn ?? inv.issuedOn), memo, l.item, l.description, String(l.quantity), dollars(l.rateCents), dollars(l.amountCents), taxCode(t, l.taxCents, "Exempt"), dollars(l.taxCents), l.serviceDate ? dmy(l.serviceDate) : ""]);
}

/**
 * Xero sales invoice import: Sales > Invoices > Import, with Xero's template columns (asterisk = required; names
 * must not change). Rows with the same InvoiceNumber make one invoice. TaxType must name a tax rate set up in the
 * Xero organisation (we write the business's tax name, "GST", and "Tax Exempt"); TaxAmount overrides Xero's sum.
 * Xero asks on import whether UnitAmount includes tax. Credit lines go in as negative lines with no tax, except an
 * overpayment used: that is money already paid (its payment's bank line carries it, as for QuickBooks), so it stays out
 * of the lines, which would book it as a sales cut, and the reference names it. 200 is Xero's default Sales account.
 * https://central.xero.com/s/article/Import-customer-invoices
 */
export const XERO_INVOICE_COLUMNS = ["*ContactName", "EmailAddress", "POAddressLine1", "POAddressLine2", "POAddressLine3", "POAddressLine4", "POCity", "PORegion", "POPostalCode", "POCountry",
  "*InvoiceNumber", "Reference", "*InvoiceDate", "*DueDate", "Total", "InventoryItemCode", "*Description", "*Quantity", "*UnitAmount", "Discount", "*AccountCode", "*TaxType", "TaxAmount",
  "TrackingName1", "TrackingOption1", "TrackingName2", "TrackingOption2", "Currency", "BrandingTheme"];
export const XERO_SALES_ACCOUNT = "200";
export function xeroInvoiceRows(inv: ExportInvoice, t: ExportTax) {
  const { lines, credits: all } = importLines(inv);
  const paid = all.filter((c) => isOverpaymentCredit(c.name)), credits = all.filter((c) => !isOverpaymentCredit(c.name));
  const reference = [inv.subject, ...paid.map((c) => `${c.name}: $${dollars(-c.cents)} already paid; apply that payment to this invoice`)].filter(Boolean).join(". ");
  const row = (description: string, quantity: string, unitCents: number, tax: string, taxCents: number) => [inv.client, inv.email, "", "", "", "", "", "", "", "",
    `INV-${inv.number}`, reference, dMonY(inv.issuedOn), dMonY(inv.dueOn ?? inv.issuedOn), "", "", description, quantity, dollars(unitCents), "", XERO_SALES_ACCOUNT, tax, dollars(taxCents), "", "", "", "", "CAD", ""];
  return [...lines.map((l) => row(l.description, String(l.quantity), l.rateCents, taxCode(t, l.taxCents, "Tax Exempt"), l.taxCents)), ...credits.map((c) => row(c.name, "1", c.cents, "Tax Exempt", 0))];
}

/**
 * A payment or refund as one bank-statement line (both apps match these to open invoices). Refunds are negative.
 * `depositFor`: on a deposit invoice's money, the job invoice it was used on (null until there is one). `extraCents`: on
 * a payment, what came in on top of the invoice and was kept as account credit (the payment row holds only the invoice's part).
 */
export type BankLine = { date: string; cents: number; client: string; invoice: number | null; depositFor?: number | null; extraCents?: number; what: string };
/**
 * QuickBooks Online takes no payment import; money in arrives as bank transactions (Banking > Upload from file), which
 * it then matches to open invoices. Three-column layout: Date, Description, Amount (money out negative). Deposit
 * invoices aren't in its invoice file, so a deposit's line names the job invoice it went toward, or none yet. A payment's
 * line is all the money that came in, overpayment included: the later invoice that used the extra names it in its memo
 * (its reference, in Xero's file), and a refund of the extra is a refund line of its own.
 * https://quickbooks.intuit.com/learn-support/en-us/help-article/bank-transactions/format-csv-files-excel-bank-transactions-quickbooks/L4BjLWckq_US_en_US
 */
export const quickbooksBankRows = (rows: BankLine[]) => [["Date", "Description", "Amount"], ...rows.map((b) => {
  const n = b.depositFor !== undefined ? b.depositFor : b.invoice;
  return [dmy(b.date), `${b.what} ${b.client}${n ? ` invoice ${n}` : b.depositFor === null ? ", no invoice yet" : ""}`, b.cents + (b.extraCents ?? 0)];
})];
/**
 * Xero's invoice import takes no payments either; they come in as a bank statement (Bank account > Import a
 * statement), to reconcile against the imported invoices. https://central.xero.com/s/article/Import-a-bank-statement
 */
export const xeroBankRows = (rows: BankLine[]) => [["*Date", "*Amount", "Payee", "Description", "Reference"], ...rows.map((b) => [dMonY(b.date), b.cents + (b.extraCents ?? 0), b.client, b.what, b.invoice ? `INV-${b.invoice}` : ""])];

/** CSV where number cells are cents written as plain dollars (so "-12.00" stays a number); text cells go through toCsv's formula guard. */
export const importCsv = (rows: unknown[][]) => rows.map((r) => r.map((v) => (typeof v === "number" ? dollars(v) : toCsv([[v]]).slice(0, -1))).join(",")).join("\n") + "\n";

/** The month's issued invoices in the shape the import files take. */
export async function exportInvoices(businessId: string, r: Range) {
  const [biz, invs] = await Promise.all([
    db.business.findUniqueOrThrow({ where: { id: businessId } }),
    db.invoice.findMany({ where: { businessId, status: { in: ISSUED }, issuedOn: { gte: toDbDate(r.from), lte: toDbDate(r.to) } }, include: { client: true, lineItems: { orderBy: { sortOrder: "asc" } } }, orderBy: { number: "asc" } }),
  ]);
  const tax: ExportTax = { taxName: biz.taxName };
  const list: ExportInvoice[] = invs.map((i) => ({
    number: i.number, kind: i.kind, client: clientName(i.client), email: i.client.email, issuedOn: dateOnly(i.issuedOn)!, dueOn: dateOnly(i.dueOn), subject: i.subject, discountCents: i.discountCents, taxCents: i.taxCents,
    lines: i.lineItems.map((l) => ({ name: l.name, description: l.description, quantity: Number(l.quantity), unitPriceCents: l.unitPriceCents, totalCents: l.totalCents, serviceDate: dateOnly(l.serviceDate) })),
  }));
  return { list, tax, pricesIncludeTax: biz.pricesIncludeTax };
}

const METHOD: Record<string, string> = { CASH: "cash", ETRANSFER: "e-Transfer", CARD: "card", CHEQUE: "cheque", OTHER: "other" };
/** The month's payments (invoice money only: tips and card fees are in the payments file) and refunds, by date. */
export async function bankLines(businessId: string, r: Range): Promise<BankLine[]> {
  const [pays, refs] = await Promise.all([
    db.payment.findMany({ where: { businessId, receivedAt: instants(r) }, include: { client: true, invoice: { select: { number: true, kind: true } } }, orderBy: { receivedAt: "asc" } }),
    refunds(businessId, r),
  ]);
  const deposits = await db.invoice.findMany({ where: { businessId, kind: "DEPOSIT", number: { in: [...pays.map((p) => p.invoice.number), ...refs.flatMap((x) => (x.invoice ? [x.invoice] : []))] } }, select: { number: true, appliedToInvoiceId: true } });
  const usedOn = await db.invoice.findMany({ where: { id: { in: deposits.flatMap((d) => (d.appliedToInvoiceId ? [d.appliedToInvoiceId] : [])) }, status: { not: "VOID" } }, select: { id: true, number: true } });
  // ponytail: an unused overpayment credit removed by hand (refunded outside the app) drops out of its payment's extra.
  const kept = pays.length ? await db.clientCredit.groupBy({ by: ["paymentId"], where: { paymentId: { in: pays.map((p) => p.id) } }, _sum: { amountCents: true } }) : [];
  const refunded = await overpaymentRefunds(db, pays); // an extra refunded in the card dashboard left the credit, not the bank line
  const extra = (id: string) => (kept.find((k) => k.paymentId === id)?._sum.amountCents ?? 0) + refunded.filter((e) => e.paymentId === id).reduce((n, e) => n + e.fromCredit, 0);
  const depositFor = (n: number | null) => { const d = deposits.find((x) => x.number === n); return d ? { depositFor: usedOn.find((u) => u.id === d.appliedToInvoiceId)?.number ?? null } : {}; };
  return [
    ...pays.map((p) => ({ date: p.receivedAt.toLocaleDateString("en-CA", { timeZone: TZ }), cents: p.amountCents, extraCents: extra(p.id), client: clientName(p.client), invoice: p.invoice.number, ...depositFor(p.invoice.number), what: `${p.invoice.kind === "DEPOSIT" ? "Deposit" : "Payment"} (${METHOD[p.method] ?? p.method}) from` })),
    ...refs.filter((x) => !x.tip).map((x) => ({ date: x.date, cents: -x.cents, client: x.client, invoice: x.invoice, ...depositFor(x.invoice), what: `Refund (${METHOD[x.method] ?? x.method}) to` })),
  ].sort((a, b) => a.date.localeCompare(b.date));
}
