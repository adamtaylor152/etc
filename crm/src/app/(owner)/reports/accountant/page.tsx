// Monthly accountant export: pick a month (last month by default), see the GST summary, download each file.
// The figures and files come from src/server/reports.ts and src/server/accounting.ts, so they match /reports.
import Link from "next/link";
import { Download } from "lucide-react";
import { DetailHeader } from "@/components/detail-header";
import { Button, Card, inputCls, Stat } from "@/components/ui";
import { gstSummary, monthRange } from "@/server/accounting";
import { requireOwner } from "@/server/auth";
import { db } from "@/server/db";
import { cad } from "@/server/money";

export const metadata = { title: "Accountant export" };

const monthName = (m: string) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString("en-CA", { month: "long", year: "numeric", timeZone: "UTC" });
const shift = (m: string, n: number) => { const [y, mm] = m.split("-").map(Number), d = new Date(Date.UTC(y, mm - 1 + n, 1)); return d.toISOString().slice(0, 7); };

function Files({ title, sub, files }: { title: string; sub?: string; files: [string, string, string][] }) {
  return (
    <Card title={title}>
      {sub && <p className="-mt-1 mb-2 max-w-[70ch] text-sm text-ink-soft">{sub}</p>}
      <ul className="divide-y divide-line-soft">
        {files.map(([label, what, href]) => (
          <li key={href}>
            <a href={href} download className="group -mx-2 flex min-h-11 items-start gap-3 rounded-lg px-2 py-2.5 hover:bg-tint">
              <Download className="mt-0.5 size-4 shrink-0 text-blue" strokeWidth={1.75} aria-hidden />
              <span className="min-w-0 flex-1"><span className="block text-sm font-semibold text-blue group-hover:text-blue-deep">{label}</span><span className="block text-xs text-ink-soft">{what}</span></span>
            </a>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export default async function AccountantExport({ searchParams }: PageProps<"/reports/accountant">) {
  const user = await requireOwner();
  const r = monthRange((await searchParams).month);
  const [s, biz] = await Promise.all([gstSummary(user.businessId, r), db.business.findUniqueOrThrow({ where: { id: user.businessId }, select: { pricesIncludeTax: true } })]);
  const m = `month=${r.month}`, range = `from=${r.from}&to=${r.to}`, tax = s.taxName, name = monthName(r.month);
  const amounts = biz.pricesIncludeTax ? "include" : "exclude";
  return (
    <>
      <DetailHeader back={{ href: "/reports", label: "Reports" }} title="Accountant export" sub="One month of invoices, payments, refunds, expenses and GST, as spreadsheet files for your bookkeeper." />
      <form action="/reports/accountant" className="mb-5 flex flex-wrap items-end gap-2">
        <label className="min-w-0 flex-1 basis-44 sm:flex-none sm:basis-auto"><span className="mb-1 block text-xs font-medium text-ink-soft">Month</span><input type="month" name="month" defaultValue={r.month} required className={`${inputCls} sm:w-auto!`} /></label>
        <Button type="submit" variant="secondary">Show</Button>
        <span className="flex w-full gap-2 sm:w-auto">
          <Link href={`/reports/accountant?month=${shift(r.month, -1)}`} className="inline-flex min-h-10 items-center rounded-lg px-3 text-sm font-semibold text-blue hover:bg-tint hover:text-blue-deep max-sm:min-h-11">Previous month</Link>
          <Link href={`/reports/accountant?month=${shift(r.month, 1)}`} className="inline-flex min-h-10 items-center rounded-lg px-3 text-sm font-semibold text-blue hover:bg-tint hover:text-blue-deep max-sm:min-h-11">Next month</Link>
        </span>
      </form>

      <h2 className="mb-3 font-display text-lg font-semibold">{tax} for {name}</h2>
      <div className="mb-2 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label={`${tax} collected`} value={cad(s.collectedCents)} sub={`on ${s.invoices} invoice${s.invoices === 1 ? "" : "s"} issued`} />
        <Stat label={`${tax} paid on expenses`} value={cad(s.paidCents)} sub={`on ${s.expenses} expense${s.expenses === 1 ? "" : "s"}`} />
        <Stat label={`Net ${tax}`} value={cad(s.netCents)} sub={!s.registered ? "collected less paid" : s.netCents >= 0 ? "collected less paid: owing" : "collected less paid: a refund due"} />
        <Stat label={`Sales before ${tax}`} value={cad(s.salesCents)} sub="invoices issued in the month" />
      </div>
      <p className="mb-5 max-w-[70ch] text-xs text-ink-soft">
        {s.registered ? "" : `The business is not set as ${tax}-registered (Settings), so no ${tax} is being charged. `}
        Invoices count in the month they were issued; void invoices and drafts don’t count. The same figures are in the <Link href={`/reports/gst?${range}`} className="font-semibold text-blue hover:text-blue-deep">{tax} collected</Link> and <Link href={`/reports/gst-paid?${range}`} className="font-semibold text-blue hover:text-blue-deep">{tax} paid</Link> reports.
      </p>

      <div className="grid items-start gap-5 lg:grid-cols-2">
        <Files title={`Files for ${name}`} files={[
          ["Invoices", `Every invoice issued: ${tax}, total, status and balance`, `/api/export/report/invoices?${range}`],
          ["Payments", "Money received, with refunds, tips and card fees", `/api/export/payments?${m}`],
          ["Refunds", "Refunds made in the month, on the day they were made", `/api/export/accountant/refunds?${m}`],
          ["Expenses", `What was bought, from whom, and the ${tax} paid`, `/api/export/expenses?${m}`],
          [`${tax} summary`, `${tax} collected, ${tax} paid on expenses, and the net`, `/api/export/accountant/gst-summary?${m}`],
        ]} />
        <div className="grid content-start gap-5">
          <Files title="For QuickBooks Online" sub={`Invoices: Settings, Import data, Invoices; choose day/month/year dates and amounts that ${amounts} tax. Deposit invoices are left out: the job’s invoice is the sale, and its memo names the deposit or overpayment to apply. Discounts and other account credits are already taken off the line amounts. Payments: upload to the bank account the money went into, then match them to the invoices; a deposit’s line names the invoice it goes toward, or is kept as the client’s credit until that invoice is issued.`} files={[
            ["Invoices", `Issued invoices except deposits, one row per line, ${tax} on each line`, `/api/export/accountant/quickbooks-invoices?${m}`],
            ["Payments and refunds", "Bank lines: date, description, amount", `/api/export/accountant/quickbooks-payments?${m}`],
          ]} />
          <Files title="For Xero" sub={`Invoices: Sales, Invoices, Import; say the unit amounts ${amounts} tax. The tax names must match the rates set up in Xero (${tax}, Tax Exempt). An overpayment used on an invoice is named in its reference, not taken off: apply that payment to it. Payments: import as a bank statement, then reconcile.`} files={[
            ["Invoices", `Issued invoices, one row per line, ${tax} on each line`, `/api/export/accountant/xero-invoices?${m}`],
            ["Payments and refunds", "Bank statement lines", `/api/export/accountant/xero-payments?${m}`],
          ]} />
        </div>
      </div>
      <p className="mt-4 max-w-[70ch] text-xs text-ink-soft">The QuickBooks and Xero files are for importing by hand. Nothing is sent to either automatically.</p>
    </>
  );
}
