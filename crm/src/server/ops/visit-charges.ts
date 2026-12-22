// What a completed visit charges, written to the database. One place builds it, so completing a visit, reopening a
// sibling push of the same storm, and correcting a done visit's depth all price the same way.
import { chargesForVisit, isCars, parseOverrides, STORM_CHARGE, WALK_PREFIX } from "../billing/charges";
import type { Prisma } from "@/generated/prisma/client";
import type { Tx } from "../db";

export async function iceMeltPrice(tx: Tx, businessId: string) {
  const s = await tx.service.findUnique({ where: { businessId_key: { businessId, key: "ice_melt" } } });
  return s?.unitPriceCents ?? 500;
}

/** What a job charges, as it stood when a visit was done. */
export type PricedAs = {
  pricePerPushCents: number | null; iceMelt: boolean; addonsIncluded: boolean; depthTiers: unknown;
  lineItems: { name: string; quantity: number; unitPriceCents: number; perVisit: boolean }[]; iceMeltCents: number;
  depthCm?: number | null; // the snow its depth tier goes by, as it stood when the visit was done (depthForDone)
  coveredBy?: string; // done where another job's stop had already cleared, and been charged for, the address that round (storms.ts doneCovers): no charge
};
type Priced = { businessId: string; pricePerPushCents: number | null; iceMelt: boolean; addonsIncluded: boolean; depthTiers: unknown; lineItems: { name: string; quantity: unknown; unitPriceCents: number; perVisit: boolean }[] };
export async function pricedNow(tx: Tx, job: Priced): Promise<PricedAs> {
  return {
    pricePerPushCents: job.pricePerPushCents, iceMelt: job.iceMelt, addonsIncluded: job.addonsIncluded, depthTiers: job.depthTiers ?? null,
    lineItems: job.lineItems.map((l) => ({ name: l.name, quantity: Number(l.quantity), unitPriceCents: l.unitPriceCents, perVisit: l.perVisit })),
    iceMeltCents: await iceMeltPrice(tx, job.businessId),
  };
}
export const asJson = (p: PricedAs) => p as unknown as Prisma.InputJsonValue;
const driveway = (p: PricedAs) => (p.pricePerPushCents ?? 0) + p.lineItems.filter((l) => l.name.startsWith(WALK_PREFIX) || l.name.startsWith("Snow shovelling")).reduce((n, l) => n + l.unitPriceCents, 0);

/**
 * What a visit done now is priced with. A bigger driveway price agreed or set after `at` (a phone out of signal sends its Done
 * later) isn't for it; nor, for one done before and reopened to correct it, is a price agreed since. A plan changed after
 * `at`, or after the visit was first done, also leaves the cars, ice melt and deep-snow prices as they stood then: the
 * work is priced as it was done (terms 3.6).
 */
export async function priceForDone(tx: Tx, v: { pricedAs: unknown; job: Priced & { id: string } }, at: Date): Promise<PricedAs> {
  const now = await pricedNow(tx, v.job);
  // The first change since: the client's yes to a new price, or the owner's own edit of the plan (updatePlan keeps `was` too).
  const since = await tx.activityEvent.findMany({ where: { entityType: "Job", entityId: v.job.id, type: { in: ["job.price_accepted", "plan.updated"] }, at: { gt: at } }, orderBy: { at: "asc" }, select: { data: true } });
  const late = since.map((e) => (e.data as { was?: PricedAs } | null)?.was).find(Boolean);
  const was = (late ?? v.pricedAs) as PricedAs | null;
  if (!was) return now;
  // The driveway's price and its sidewalk as they were, when that is less; the owner's own lines as they are now.
  const own = (l: { name: string }) => l.name.startsWith(WALK_PREFIX) || l.name.startsWith("Snow shovelling");
  const p = driveway(was) >= driveway(now) ? now : { ...now, pricePerPushCents: was.pricePerPushCents, depthTiers: was.depthTiers, lineItems: [...was.lineItems.filter(own), ...now.lineItems.filter((l) => !own(l))] };
  const cars = (l: { name: string }) => isCars(l.name);
  return { ...p, iceMelt: was.iceMelt, depthTiers: was.depthTiers, lineItems: [...p.lineItems.filter((l) => !cars(l)), ...was.lineItems.filter(cars)] };
}

/**
 * The snow a visit done now is priced on: what the crew measured, else the storm's depth at this moment. It is kept with
 * the visit, so a storm depth changed later doesn't re-price it: snow that falls after we leave is the next visit's
 * (terms 4.4). One done before and reopened to correct it keeps the depth it was done at.
 * ponytail: a Done sent late by a phone with no signal gets the storm's depth when it arrives, not when it was tapped.
 */
export function depthForDone(v: { depthCm: number | null; pushNumber: number | null; pricedAs: unknown; job: { snowBillingMode: string | null }; snowEvent: { measuredCm: number | null; autoPushes: number[] } | null }, crewCm?: number | null) {
  const storm = v.snowEvent?.measuredCm ?? null;
  // A storm's one charge goes by the whole storm, even when it lands on an extra day's visit (which carries that day's snow).
  const day = v.job.snowBillingMode === "PER_EVENT" && storm != null && v.snowEvent!.autoPushes.includes(v.pushNumber ?? 0);
  return (day ? null : crewCm) ?? (v.pricedAs as PricedAs | null)?.depthCm ?? (day ? null : v.depthCm) ?? storm;
}

/**
 * Rebuild a completed visit's un-invoiced charges from scratch (so doing it twice never double-bills). Returns the
 * lines it wrote, or null when there is nothing to do: the visit isn't done, or its charges are already on an invoice.
 */
export async function rebuildCharges(tx: Tx, visitId: string) {
  const v = await tx.visit.findUniqueOrThrow({
    where: { id: visitId },
    include: { job: { include: { lineItems: true } }, charges: true, snowEvent: { select: { measuredCm: true, autoPushes: true } } },
  });
  if (v.state !== "COMPLETED" || v.charges.some((c) => c.invoiceLineItemId)) return null;
  await tx.visitCharge.deleteMany({ where: { visitId, invoiceLineItemId: null } });
  const lines = await linesFor(tx, v, true);
  if (lines.length) await tx.visitCharge.createMany({ data: lines.map((l) => ({ ...l, businessId: v.businessId, visitId })) });
  return lines;
}

/** What a visit not done yet would charge if it were done now, as it stands: for the owner to check at the door. Writes nothing. */
export async function previewCharges(tx: Tx, visitId: string) {
  const v = await tx.visit.findUniqueOrThrow({
    where: { id: visitId },
    include: { job: { include: { lineItems: true } }, snowEvent: { select: { measuredCm: true, autoPushes: true } } },
  });
  return linesFor(tx, v, false);
}

type ForLines = Prisma.VisitGetPayload<{ include: { job: { include: { lineItems: true } }; snowEvent: { select: { measuredCm: true; autoPushes: true } } } }>;
async function linesFor(tx: Tx, v: ForLines, lock: boolean) {
  const visitId = v.id;
  const { iceMeltCents, depthCm: doneAt, coveredBy, ...as } = (v.pricedAs as PricedAs | null) ?? (await pricedNow(tx, v.job));
  if (coveredBy) return []; // one clearing an address a round, one charge: the other stop carries it
  const job = { kind: v.job.kind, billingType: v.job.billingType, snowBillingMode: v.job.snowBillingMode, ...as };
  // Two pushes of one storm done at once: the second sees the first's storm charge.
  if (lock && v.job.snowBillingMode === "PER_EVENT") await tx.$queryRaw`SELECT id FROM "Job" WHERE id = ${v.jobId} FOR NO KEY UPDATE`;
  // Per storm: the clearing is charged once, on one push. startsWith: a depth tier adds to the name.
  const stormCharged = v.job.snowBillingMode === "PER_EVENT" && !!v.snowEventId
    && (await tx.visitCharge.count({ where: { name: { startsWith: STORM_CHARGE }, visit: { jobId: v.jobId, snowEventId: v.snowEventId, id: { not: visitId } } } })) > 0;
  // Read inside the caller's transaction, after it locked the visit row: an extra the client is adding right now is either in or refused.
  const extras = await tx.visitExtra.findMany({ where: { visitId }, orderBy: { createdAt: "asc" } });
  return chargesForVisit(job, {
    iceMeltApplied: v.iceMeltApplied, carsCleared: v.carsCleared, stormCharged, overrides: parseOverrides(v.lineOverrides),
    depthCm: doneAt !== undefined ? doneAt : depthForDone(v), // the depth it was done at (none kept: done before depths were)
    isRedo: v.isRedo, isReturn: v.isReturn, returnPriceCents: v.returnPriceCents,
  }, iceMeltCents, extras);
}

/**
 * Re-price every completed, not-yet-invoiced visit of a storm, oldest first. Called when a push that carried the
 * once-per-storm charge is reopened or cancelled (the charge must land on another completed push, not vanish).
 */
export async function rebuildStormCharges(tx: Tx, snowEventId: string, jobId?: string) {
  const done = await tx.visit.findMany({ where: { snowEventId, state: "COMPLETED", ...(jobId ? { jobId } : {}) }, orderBy: { completedAt: "asc" }, select: { id: true } });
  for (const v of done) await rebuildCharges(tx, v.id);
}
