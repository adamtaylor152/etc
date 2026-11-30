// What a completed visit costs. Pure, unit-tested. Prices include tax (not GST-registered).
import type { JobKind, SnowBillingMode } from "@/generated/prisma/client";
import { parseTiers, tierFor } from "../snow/tiers";
import { lineTotal } from "../money";

export type ChargeLine = { name: string; quantity: number; unitPriceCents: number; totalCents: number };

type JobForCharges = {
  kind: JobKind; billingType: "FIXED_PRICE" | "PER_VISIT"; snowBillingMode: SnowBillingMode | null;
  pricePerPushCents: number | null; iceMelt: boolean; addonsIncluded: boolean;
  lineItems: { name: string; quantity: number; unitPriceCents: number; perVisit: boolean }[];
  depthTiers?: unknown; // Job.depthTiers (JSON); none = flat price
};
/** stormCharged: another visit of this plan in the same storm already carries the storm charge.
 *  depthCm: the snow this clearing is priced for (the crew's own measurement, else the storm's); picks the depth tier.
 *  isReturn: a return visit bills only its own price (returnPriceCents; none = included), never another clearing. */
type VisitForCharges = {
  iceMeltApplied: boolean | null; stormCharged?: boolean; overrides?: OverrideLine[] | null;
  depthCm?: number | null; isReturn?: boolean; returnPriceCents?: number | null;
  carsCleared?: number | null; // cars the crew cleaned off; null = all the ones asked for
  isRedo?: boolean; // a free redo: nothing, not even ice melt, extras or this visit's own lines
};
/** This visit only (Visit.lineOverrides): charged instead of the job's per-visit lines. */
export type OverrideLine = { name: string; description?: string; quantity: number; unitPriceCents: number };
export const STORM_CHARGE = "Snow clearing (storm)"; // with depth tiers the name carries on: "Snow clearing (storm), 11–20 cm"
export const RETURN_CHARGE = "Return visit";
export const WALK_PREFIX = "Extra sidewalk"; // the job line booking and the size check add for a corner lot / long walk

const line = (name: string, unitPriceCents: number, quantity = 1): ChargeLine =>
  ({ name, quantity, unitPriceCents, totalCents: lineTotal(quantity, unitPriceCents) });

/** A one-off add-on the client put on this visit (VisitExtra). */
export type ExtraForCharges = { serviceKey: string; name: string; unitPriceCents: number; quantity?: number; addedByClientId?: string | null };
export const ICE_MELT = "ice_melt";

// Cleaning the snow off cars: priced per car, so the line's quantity is how many. The price comes from the price book's add-on
// with this key; with none, or turned off, it isn't offered.
export const CARS_KEY = "clean_off_cars";
export const CARS_NAME = "Clean off cars";
export const MAX_CARS = 10;
export const isCars = (name: string) => name.toLowerCase().startsWith(CARS_NAME.toLowerCase());
/**
 * A cars extra nobody added by hand (addedByClientId null, not just unknown): carried from a one-time shovel the plan
 * replaced, as that many MORE cars than the plan's own (storms.ts carryAddOns: 3 asked for, the plan has 1, 2 carried).
 * One the client put on a visit themselves is the whole count, and gives way to cars the job charges.
 */
const moreCars = (e: { serviceKey: string; addedByClientId?: string | null }) => e.serviceKey === CARS_KEY && e.addedByClientId === null;
export const carsOn = (lines: { name: string; quantity: unknown }[]) => lines.filter((l) => isCars(l.name)).reduce((n, l) => n + Number(l.quantity), 0);
/** How many cars the crew should clean off on this visit. Pure, unit-tested. */
export function carsPlanned(job: { billingType: string; lineItems: { name: string; quantity: unknown; perVisit: boolean }[] },
                            visit: { isRedo?: boolean; isReturn?: boolean; overrides?: OverrideLine[] | null }, extras: { serviceKey: string; quantity: number; addedByClientId?: string | null }[]) {
  if (visit.isRedo) return 0;
  const fixed = job.billingType === "FIXED_PRICE"; // the price covers them, and they still have to be done
  const own = visit.isReturn ? 0 : carsOn(visit.overrides?.length ? visit.overrides : fixed ? job.lineItems : job.lineItems.filter((l) => l.perVisit));
  const count = (more: boolean) => extras.filter((e) => e.serviceKey === CARS_KEY && moreCars(e) === more).reduce((n, e) => n + e.quantity, 0);
  return Math.ceil((fixed ? own + count(false) : own || count(false)) + count(true));
}
/** Was ice melt ordered for this visit: the plan's, a line of the job's or this visit's own, or an extra? Pure, unit-tested. */
export const meltPlanned = (job: { iceMelt: boolean; lineItems: { name: string }[] }, visit: { isRedo?: boolean; isReturn?: boolean; overrides?: OverrideLine[] | null }, extras: { serviceKey: string }[]) =>
  !visit.isRedo && (extras.some((e) => e.serviceKey === ICE_MELT) || (!visit.isReturn && (job.iceMelt || (visit.overrides?.length ? visit.overrides : job.lineItems).some((l) => l.name === "Ice melt"))));

/** Car counts a crew or owner may report: what was planned caps what is billed, so any sane number is taken. */
export const MAX_CARS_DONE = 999;

/** A car that wasn't there isn't billed. Never more than were asked for. */
function cleared(lines: ChargeLine[], n: number | null | undefined) {
  if (n == null) return lines;
  let left = n; // shared by every car line there is
  return lines.flatMap((l) => {
    if (!isCars(l.name)) return [l];
    const quantity = Math.min(l.quantity, left);
    left -= quantity;
    return quantity > 0 ? [line(l.name, l.unitPriceCents, quantity)] : [];
  });
}

export function chargesForVisit(job: JobForCharges, visit: VisitForCharges, iceMeltCents: number, extras: ExtraForCharges[] = []): ChargeLine[] {
  if (visit.isRedo) return [];
  const own = jobCharges(job, visit, iceMeltCents), out = cleared(own, visit.carsCleared);
  // Extras are billed with the visit they were added to, on top of whatever the job charges. Never twice: one the job
  // already charged on this visit is dropped, and ice melt the crew said they didn't put down isn't billed at all.
  // Carried cars (moreCars) are the exception: they are on top of the job's own, and the crew's count goes to the job's first.
  for (const e of extras) {
    const iceMelt = e.serviceKey === ICE_MELT, cars = e.serviceKey === CARS_KEY, more = moreCars(e);
    if ((!more && own.some((l) => l.name === e.name || (iceMelt && l.name === "Ice melt") || (cars && isCars(l.name)))) || (iceMelt && visit.iceMeltApplied === false)) continue;
    const quantity = Math.min(e.quantity ?? 1, !cars || visit.carsCleared == null ? MAX_CARS : more ? Math.max(0, visit.carsCleared - carsOn(job.lineItems)) : visit.carsCleared);
    if (quantity > 0) out.push(line(e.name, e.unitPriceCents, quantity));
  }
  return out;
}

function jobCharges(job: JobForCharges, visit: VisitForCharges, iceMeltCents: number): ChargeLine[] {
  if (visit.isReturn) {
    // Ice melt only if the crew said they put some down this time, and never on a season price that covers it.
    const melt = visit.iceMeltApplied && !(job.snowBillingMode === "SEASONAL" && job.addonsIncluded) ? [line("Ice melt", iceMeltCents)] : [];
    return [...(visit.returnPriceCents ? [line(RETURN_CHARGE, visit.returnPriceCents)] : []), ...melt];
  }
  if (job.kind === "SNOW_PLAN") {
    const mode = job.snowBillingMode ?? "PER_PUSH";
    const melt = (visit.iceMeltApplied ?? job.iceMelt) ? [line("Ice melt", iceMeltCents)] : [];
    const cars = job.lineItems.filter((l) => isCars(l.name)).map((l) => line(l.name, l.unitPriceCents, l.quantity));
    if (mode === "SEASONAL") return job.addonsIncluded ? [] : [...melt, ...cars]; // clearing (sidewalk included) is billed by instalments of the season price
    // The extra sidewalk the client was quoted (corner lot / long walk) is part of every clearing they pay for.
    const walk = job.lineItems.filter((l) => l.name.startsWith(WALK_PREFIX)).map((l) => line(l.name, l.unitPriceCents, l.quantity));
    // Per event: one clearing charge per storm, on whichever push is done first (push 1 may have been skipped).
    // Depth tiers: deeper snow adds to the clearing price, and the charge says which band it was.
    const tier = tierFor(parseTiers(job.depthTiers), visit.depthCm);
    const clearing = (name: string) => line(tier ? `${name}, ${tier.label}` : name, (job.pricePerPushCents ?? 3000) + (tier?.addCents ?? 0));
    if (mode === "PER_EVENT") return [...(visit.stormCharged ? [] : [clearing(STORM_CHARGE), ...walk]), ...melt, ...cars];
    return [clearing("Snow clearing (per push)"), ...walk, ...melt, ...cars];
  }
  if (job.billingType === "FIXED_PRICE") return []; // invoiced from the job total (once, or once a month when recurring), not per visit
  // Ice melt the crew said they didn't put down isn't billed, whether it came from the job's lines or this visit's own.
  const melted = (l: { name: string }) => l.name !== "Ice melt" || visit.iceMeltApplied !== false;
  if (visit.overrides?.length) return visit.overrides.filter(melted).map((l) => line(l.name, l.unitPriceCents, l.quantity));
  return job.lineItems
    .filter((l) => l.perVisit && melted(l))
    .map((l) => line(l.name, l.unitPriceCents, l.quantity));
}

/** Read Visit.lineOverrides (JSON) defensively: anything malformed counts as "no override". */
export function parseOverrides(json: unknown): OverrideLine[] | null {
  if (!Array.isArray(json) || !json.length) return null;
  const ok = json.every((l) => !!l && typeof l.name === "string" && Number.isFinite(l.quantity) && Number.isInteger(l.unitPriceCents));
  return ok ? (json as OverrideLine[]) : null;
}

/** Add-ons a client may still put on a visit: ones the job doesn't already charge and the visit doesn't already have. */
export function extrasOffered<T extends { key: string; name: string }>(
  addOns: T[], job: { billingType: "FIXED_PRICE" | "PER_VISIT"; iceMelt: boolean; lineItems: { name: string }[] }, has: { serviceKey: string }[],
): T[] {
  if (job.billingType !== "PER_VISIT") return []; // a fixed-price job is invoiced from its total, so an extra would never be billed
  const charged = (name: string) => job.lineItems.some((l) => l.name === name || (isCars(name) && isCars(l.name)));
  return addOns.filter((a) => !has.some((h) => h.serviceKey === a.key) && !charged(a.name) && !(a.key === CARS_KEY && charged(CARS_NAME)) && !(a.key === ICE_MELT && (job.iceMelt || charged("Ice melt"))));
}
