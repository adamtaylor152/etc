// Which invoice a visit's "all done" email carries.
import type { Db } from "../db";
import { OPEN_VISIT } from "../status/visit";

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

/**
 * Which invoice an "all done" email shows. Fixed when the email is queued (or when a send leaves its invoice to it), so a
 * later invoice or visit can't push it out. Void since = none. Rows queued before this was kept (no key) work it out.
 */
export type DoneProps = { visitId: string; invoiceId?: string | null; auto?: boolean };
export async function carriedInvoice(tx: Db, businessId: string, p: DoneProps, v: { id: string; jobId: string; isRedo: boolean }) {
  if (p.invoiceId === undefined) return visitInvoice(tx, businessId, v);
  return p.invoiceId ? tx.invoice.findFirst({ where: { id: p.invoiceId, businessId, status: { in: ["AWAITING_PAYMENT", "PAID"] } } }) : null;
}
