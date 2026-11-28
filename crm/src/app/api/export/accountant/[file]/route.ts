// The accountant export's own files (/reports/accountant): /api/export/accountant/refunds?month=2026-10, also
// gst-summary, quickbooks-invoices, quickbooks-payments, xero-invoices, xero-payments. Owners only.
import {
  bankLines, exportInvoices, gstSummary, importCsv, monthRange, QBO_INVOICE_COLUMNS, quickbooksBankRows, quickbooksInvoiceRows, refunds, XERO_INVOICE_COLUMNS, xeroBankRows, xeroInvoiceRows,
} from "@/server/accounting";
import { currentOwner } from "@/server/auth";

type R = ReturnType<typeof monthRange>;
const FILES: Record<string, (businessId: string, r: R) => Promise<unknown[][]>> = {
  refunds: async (bid, r) => [["Date", "Client", "Invoice", "Method", "Refunded", "Part", "How", "Reason"],
    ...(await refunds(bid, r)).map((x) => [x.date, x.client, x.invoice ? `#${x.invoice}` : "", x.method, x.cents, x.tip ? "Tip" : "Payment", x.how, x.reason])],
  "gst-summary": async (bid, r) => {
    const s = await gstSummary(bid, r);
    return [["Line", "Amount"], [`Month`, r.month], [`Sales before ${s.taxName} (${s.invoices} invoices issued)`, s.salesCents], [`${s.taxName} collected`, s.collectedCents],
      [`Expenses, ${s.taxName} included (${s.expenses})`, s.expensesCents], [`${s.taxName} paid on expenses`, s.paidCents], [`Net ${s.taxName} (collected less paid)`, s.netCents]];
  },
  "quickbooks-invoices": async (bid, r) => { const { list, tax } = await exportInvoices(bid, r); return [QBO_INVOICE_COLUMNS, ...list.flatMap((i) => quickbooksInvoiceRows(i, tax))]; },
  "xero-invoices": async (bid, r) => { const { list, tax } = await exportInvoices(bid, r); return [XERO_INVOICE_COLUMNS, ...list.flatMap((i) => xeroInvoiceRows(i, tax))]; },
  "quickbooks-payments": async (bid, r) => quickbooksBankRows(await bankLines(bid, r)),
  "xero-payments": async (bid, r) => xeroBankRows(await bankLines(bid, r)),
};

export async function GET(req: Request, ctx: RouteContext<"/api/export/accountant/[file]">) {
  const user = await currentOwner();
  const { file } = await ctx.params;
  const make = FILES[file];
  if (!user || !make) return new Response("Not found", { status: 404 });
  const r = monthRange(new URL(req.url).searchParams.get("month"));
  return new Response(importCsv(await make(user.businessId, r)), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="etc-${file}-${r.month}.csv"`, "Cache-Control": "no-store" },
  });
}
