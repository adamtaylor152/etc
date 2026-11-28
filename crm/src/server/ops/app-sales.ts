// The phone app's sales screens (owners): writing and editing quotes, and jobs (list, detail). Every change goes through
// the existing ops (ops/quotes.ts, ops/jobs.ts, ops/invoices.ts); this file only shapes data and checks what the app may
// do. Quotes with options are shaped in app-quotes2.ts.
import { z } from "zod";
import { dateOnly, todayLocal } from "@/server/dates";
import { db } from "@/server/db";
import { invoiceView } from "@/server/billing/invoice";
import { clientName, jobsWithStatus } from "@/server/queries";
import { quoteEditable } from "@/server/status/quote";
import { jobSetup } from "./app-plans";

/** A quote line as the app sends it for a single-option quote (no option key; see app-quotes2.ts for options). */
export const QuoteLine = z.object({
  name: z.string().trim().min(1).max(200), description: z.string().max(1000).default(""), quantity: z.number().positive().max(10_000),
  unitPriceCents: z.number().int().min(0).max(10_000_000), isOptional: z.boolean().default(false), isSelected: z.boolean().default(true),
});

/** The app edits a quote whenever the web would: a draft, or one the client asked to change (options or not). Pure. */
export const appCanEditQuote = (q: { status: Parameters<typeof quoteEditable>[0] }) => quoteEditable(q.status);

export const JOB_FILTERS = ["open", "closed", "all"] as const;
export type JobFilter = (typeof JOB_FILTERS)[number];

/** Jobs newest first, with the same status the web shows (needs scheduling, upcoming, to invoice, ...). */
export async function jobList(businessId: string, filter: JobFilter, today = todayLocal()) {
  const jobs = await jobsWithStatus({ businessId, ...(filter === "open" ? { closedAt: null } : filter === "closed" ? { closedAt: { not: null } } : {}) }, today);
  return jobs.slice(0, 100).map((j) => ({ id: j.id, number: j.number, title: j.kind === "SNOW_PLAN" ? "Snow plan" : j.title, kind: j.kind, status: j.status, client: clientName(j.client), address: j.property.formatted }));
}

/** One job: what it is, its line items, visits, invoices, and what the owner can do next. Null if not this business's. */
export async function jobDetail(businessId: string, id: string, today = todayLocal()) {
  const [row] = await jobsWithStatus({ id, businessId }, today);
  if (!row) return null;
  const j = await db.job.findUniqueOrThrow({
    where: { id },
    include: {
      lineItems: { orderBy: { sortOrder: "asc" } },
      visits: { orderBy: [{ scheduledDate: { sort: "desc", nulls: "first" } }], take: 30, include: { assignees: { include: { user: { select: { name: true, email: true } } } } } },
      invoices: { where: { status: { not: "VOID" } }, orderBy: { number: "desc" } },
    },
  });
  const unbilled = await db.visitCharge.aggregate({ where: { invoiceLineItemId: null, visit: { jobId: id } }, _sum: { totalCents: true }, _count: true });
  return {
    id: j.id, number: j.number, title: j.kind === "SNOW_PLAN" ? "Snow plan" : j.title, kind: j.kind, status: row.status, billingType: j.billingType,
    instructions: j.instructions, closed: !!j.closedAt, closeReason: j.closeReason,
    client: { id: j.clientId, name: clientName(row.client) }, address: row.property.formatted,
    lines: j.lineItems.map((l) => ({ id: l.id, name: l.name, quantity: Number(l.quantity), unitPriceCents: l.unitPriceCents, totalCents: l.totalCents })),
    visits: j.visits.map((v) => ({ id: v.id, date: dateOnly(v.scheduledDate), state: v.state, people: v.assignees.map((a) => a.user.name || a.user.email.split("@")[0]) })),
    invoices: j.invoices.map((i) => ({ id: i.id, number: i.number, status: invoiceView({ ...i, dueOn: dateOnly(i.dueOn) }, today), totalCents: i.totalCents })),
    unbilledCents: unbilled._sum.totalCents ?? 0, unbilledCharges: unbilled._count,
    // What "Invoice" does here: a fixed-price one-off with no invoice yet bills its price; otherwise its unbilled visit charges.
    canInvoiceFixed: j.billingType === "FIXED_PRICE" && j.kind !== "RECURRING" && j.invoices.length === 0 && j.lineItems.length > 0,
    // The repeat rule and invoicing of a recurring job, or a snow plan's terms (app-plans.ts); null for the other kinds.
    ...(await jobSetup(j, today)),
  };
}
