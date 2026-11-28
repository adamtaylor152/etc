// The phone app's billing and payment screens (owners): invoice lists and detail, what's ready to bill, and recent
// payments. Read-only shaping of what the web billing pages show; every change goes through the existing ops
// (ops/invoices.ts, ops/credits.ts, ops/refunds.ts) from the routes in src/app/api/app/invoices and /payments.
import type { Prisma } from "@/generated/prisma/client";
import { todayLocal, toDbDate, dateOnly } from "@/server/dates";
import { db } from "@/server/db";
import { clientName } from "@/server/queries";

export const INVOICE_FILTERS = ["open", "overdue", "draft", "paid", "all"] as const;
export type InvoiceFilter = (typeof INVOICE_FILTERS)[number];

/** Which invoices a filter shows. "open" is everything awaiting payment; "overdue" is that, past its due date. Pure. */
export function invoiceWhere(businessId: string, filter: InvoiceFilter, q: string, today = todayLocal()): Prisma.InvoiceWhereInput {
  const text = q.trim().slice(0, 80);
  const n = /^#?\d+$/.test(text) ? Number(text.replace("#", "")) : null;
  const words = n == null ? text.split(/\s+/).filter(Boolean).slice(0, 5) : [];
  const status: Prisma.InvoiceWhereInput =
    filter === "open" ? { status: "AWAITING_PAYMENT" }
      : filter === "overdue" ? { status: "AWAITING_PAYMENT", dueOn: { lt: toDbDate(today) } }
        : filter === "draft" ? { status: "DRAFT" }
          : filter === "paid" ? { status: "PAID" } : {};
  return {
    businessId, ...status,
    ...(n != null ? (n <= 2_147_483_647 ? { number: n } : { id: "none" }) : {}),
    ...(words.length ? { client: { AND: words.map((w) => ({ OR: (["firstName", "lastName", "companyName"] as const).map((f) => ({ [f]: { contains: w, mode: "insensitive" as const } })) })) } } : {}),
  };
}

export async function listInvoices(businessId: string, filter: InvoiceFilter, q = "") {
  const rows = await db.invoice.findMany({
    where: invoiceWhere(businessId, filter, q), include: { client: true },
    orderBy: filter === "open" || filter === "overdue" ? [{ dueOn: "asc" }, { number: "desc" }] : { number: "desc" }, take: 100,
  });
  const today = todayLocal();
  return rows.map((i) => ({
    id: i.id, number: i.number, client: clientName(i.client), subject: i.subject, status: i.status,
    totalCents: i.totalCents, balanceCents: Math.max(0, i.totalCents - i.amountPaidCents),
    issuedOn: dateOnly(i.issuedOn), dueOn: dateOnly(i.dueOn), overdue: i.status === "AWAITING_PAYMENT" && !!i.dueOn && dateOnly(i.dueOn)! < today,
  }));
}

/** One invoice: lines, totals, payments (with what can be refunded), and the client's contact. Null if not this business's. */
export async function invoiceDetail(businessId: string, id: string) {
  const i = await db.invoice.findFirst({
    where: { id, businessId },
    include: { client: true, lineItems: { orderBy: { sortOrder: "asc" } }, payments: { orderBy: { receivedAt: "desc" } } },
  });
  if (!i) return null;
  return {
    id: i.id, number: i.number, status: i.status, kind: i.kind, subject: i.subject, message: i.message,
    client: { id: i.clientId, name: clientName(i.client), email: i.client.email || null, phone: i.client.phone || null },
    issuedOn: dateOnly(i.issuedOn), dueOn: dateOnly(i.dueOn), sentAt: i.sentAt, paidAt: i.paidAt, voidReason: i.voidReason,
    etransferRef: i.etransferRef,
    lines: i.lineItems.map((l) => ({ id: l.id, name: l.name, serviceDate: dateOnly(l.serviceDate), quantity: Number(l.quantity), unitPriceCents: l.unitPriceCents, totalCents: l.totalCents })),
    subtotalCents: i.subtotalCents, discountCents: i.discountCents, taxCents: i.taxCents, totalCents: i.totalCents,
    paidCents: i.amountPaidCents, balanceCents: Math.max(0, i.totalCents - i.amountPaidCents),
    payments: i.payments.map((p) => ({
      id: p.id, method: p.method, amountCents: p.amountCents, refundedCents: p.refundedCents, tipCents: p.tipCents ?? 0,
      receivedAt: p.receivedAt, reference: p.reference, note: p.note,
      // Card money goes back through Stripe; cash and e-Transfer are recorded as handed back. Interac refunds need the card.
      refundable: p.amountCents - p.refundedCents, interac: /Interac/.test(p.reference ?? ""),
    })),
  };
}

/** Clients with visit charges not on an invoice yet, biggest first: the "ready to bill" list. */
export async function readyToBill(businessId: string) {
  const charges = await db.visitCharge.findMany({
    where: { businessId, invoiceLineItemId: null }, select: { totalCents: true, visit: { select: { job: { select: { client: true } } } } },
  });
  const by = new Map<string, { clientId: string; client: string; cents: number; charges: number }>();
  for (const c of charges) {
    const cl = c.visit.job.client;
    const row = by.get(cl.id) ?? { clientId: cl.id, client: clientName(cl), cents: 0, charges: 0 };
    row.cents += c.totalCents;
    row.charges++;
    by.set(cl.id, row);
  }
  return [...by.values()].sort((a, b) => b.cents - a.cents);
}

/** The latest payments of every kind, newest first. */
export async function recentPayments(businessId: string, take = 50) {
  const rows = await db.payment.findMany({ where: { businessId }, include: { client: true, invoice: { select: { number: true } } }, orderBy: { receivedAt: "desc" }, take });
  return rows.map((p) => ({
    id: p.id, invoiceId: p.invoiceId, invoiceNumber: p.invoice.number, client: clientName(p.client), method: p.method,
    amountCents: p.amountCents, refundedCents: p.refundedCents, receivedAt: p.receivedAt, reference: p.reference,
  }));
}
