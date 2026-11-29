// Tips: shared between the crew assigned to the work the invoice is for. The shares are worked out once, when the tip
// comes in, and kept (TipShare).
import { splitCents } from "../billing/adjustments";
import { addDays, localDayStart, todayLocal, toDbDate } from "../dates";
import { db, type Db, type Tx } from "../db";
import { personName } from "../schedule";

/**
 * The visits an invoice is for: the ones on its lines. An invoice with none (a fixed price, a month, an instalment) is
 * for its job's visits; on a job that keeps going, the ones from the last month.
 */
export async function visitsFor(tx: Db, invoiceId: string) {
  const inv = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { job: { select: { kind: true } }, lineItems: { select: { visitId: true } } } });
  const ids = [...new Set(inv.lineItems.flatMap((l) => l.visitId ?? []))];
  if (!ids.length && (!inv.jobId || inv.kind !== "STANDARD")) return [];
  // ponytail: "the last 31 days" stands in for the billing period; store the period on the invoice if it ever matters.
  const recent = inv.job?.kind === "ONE_OFF" ? {} : { scheduledDate: { gte: toDbDate(addDays(todayLocal(), -31)) } };
  return tx.visit.findMany({
    where: { businessId: inv.businessId, ...(ids.length ? { id: { in: ids } } : { jobId: inv.jobId!, isRedo: false, ...recent }) },
    include: { assignees: { select: { userId: true } } }, orderBy: { createdAt: "asc" },
  });
}

/** Who did the work, weighted by visits: everyone assigned to each visit counts once per visit; a visit with nobody assigned counts whoever marked it done. */
async function crewFor(tx: Db, invoiceId: string) {
  const visits = await visitsFor(tx, invoiceId);
  const done = visits.filter((v) => v.state === "COMPLETED");
  const by = new Map<string, number>();
  // Paid before the work is done: whoever is down to do it.
  for (const v of done.length ? done : visits.filter((x) => x.state !== "CANCELLED" && x.state !== "SKIPPED")) {
    for (const u of v.assignees.length ? v.assignees.map((a) => a.userId) : v.completedById ? [v.completedById] : []) by.set(u, (by.get(u) ?? 0) + 1);
  }
  // Still on file (a completedById is not a foreign key), in a fixed order so odd cents always land the same way.
  const users = by.size ? await tx.user.findMany({ where: { id: { in: [...by.keys()] } }, select: { id: true }, orderBy: { id: "asc" } }) : [];
  return users.map((u) => ({ userId: u.id, weight: by.get(u.id)! }));
}

/** Share a payment's tip between the crew. Nobody to give it to = no shares; the owners see it as not split. */
export async function shareTip(tx: Tx, p: { id: string; businessId: string; invoiceId: string; tipCents: number | null }) {
  if (!p.tipCents) return;
  const crew = await crewFor(tx, p.invoiceId);
  const cents = splitCents(p.tipCents, crew.map((c) => c.weight));
  if (crew.length) await tx.tipShare.createMany({ data: crew.map((c, i) => ({ businessId: p.businessId, paymentId: p.id, userId: c.userId, cents: cents[i] })).filter((s) => s.cents > 0) });
}

/** Some of a tip was refunded: everyone's share comes down in proportion. */
export async function reshareTip(tx: Tx, paymentId: string) {
  const p = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, include: { tipShares: { orderBy: { userId: "asc" } } } });
  const cents = splitCents((p.tipCents ?? 0) - p.tipRefundedCents, p.tipShares.map((s) => s.cents));
  for (const [i, s] of p.tipShares.entries()) if (cents[i] !== s.cents) await tx.tipShare.update({ where: { id: s.id }, data: { cents: cents[i] } });
}

/** Tips each person got from payments received on Calgary days from..to (user id -> cents). */
export async function tipsByPerson(businessId: string, from: string, to: string, userId?: string) {
  const rows = await db.tipShare.groupBy({
    by: ["userId"], where: { businessId, userId, payment: { receivedAt: { gte: localDayStart(from), lt: localDayStart(addDays(to, 1)) } } }, _sum: { cents: true },
  });
  return new Map(rows.map((r) => [r.userId, r._sum.cents ?? 0]));
}

/** "Silas $3.50, Max $3.50" for each payment that carried a tip. */
export async function tipSplits(paymentIds: string[]) {
  const rows = paymentIds.length ? await db.tipShare.findMany({ where: { paymentId: { in: paymentIds }, cents: { gt: 0 } }, include: { user: true }, orderBy: { cents: "desc" } }) : [];
  return Map.groupBy(rows.map((r) => ({ paymentId: r.paymentId, name: personName(r.user), cents: r.cents })), (r) => r.paymentId);
}
