// Which invoice a visit's "all done" email carries, and what counts as a fixed price already billed.
import type { Prisma } from "@/generated/prisma/client";
import type { Db } from "../db";
import { OPEN_VISIT } from "../status/visit";

/** The job's price is on an invoice. One made only of visit charges (a client's extra) is not that. */
export const PRICE_BILLED = { status: { not: "VOID" }, lineItems: { some: { visitId: null } } } satisfies Prisma.InvoiceWhereInput;

/** The invoice an "all done" email stands in for: one for this visit that was issued, paid or not. */
export async function visitInvoice(tx: Db, businessId: string, v: { id: string; jobId: string; isRedo: boolean }) {
  if (v.isRedo) return null; // free
  const at = { businessId, kind: "STANDARD" as const, status: { in: ["AWAITING_PAYMENT" as const, "PAID" as const] } };
  const own = await tx.invoice.findFirst({ where: { ...at, lineItems: { some: { visitId: v.id } } }, orderBy: { number: "desc" } });
  if (own) return own;
  // A fixed price covers every visit of its job, so it goes with the last one (a free redo doesn't hold it up).
  const job = await tx.job.findUniqueOrThrow({ where: { id: v.jobId }, select: { kind: true, billingType: true, visits: { where: { isRedo: false, state: { in: OPEN_VISIT } }, select: { id: true } } } });
  return job.kind === "ONE_OFF" && job.billingType === "FIXED_PRICE" && !job.visits.length ? tx.invoice.findFirst({ where: { ...at, jobId: v.jobId }, orderBy: { number: "desc" } }) : null;
}
