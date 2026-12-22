// Route runner data: one person's stops for a day in route order, plus route splitting between people.
import type { DriveSize } from "@/generated/prisma/client";
import { OPEN_VISIT } from "./status/visit";
import { beforeDone } from "./ops/checklists";
import { depthReminders } from "./ops/depth-check";
import { STATEMENTS } from "./ops/signatures";
import type { StopChecklist } from "./ops/stop-forms";
import { activeFieldDefs, filledFields } from "./custom-fields";
import { addDays, dateOnly, todayLocal, toDbDate } from "./dates";
import { db } from "./db";
import { CARS_KEY, carsPlanned, meltPlanned, parseOverrides } from "./billing/charges";
import { carsWords } from "./booking/validate";
import { clientName } from "./queries";
import { visitProgress } from "./progress";
import { onDay, routeVisits } from "./routing";
import { isSnowVisit, usualByProperty, usualKey } from "./ops/visit-times";
import { targetMinutes } from "./ops/pace";
import { getSettings } from "./settings";
import { previewCharges } from "./ops/visit-charges";
import { visitInvoice } from "./ops/visit-invoice";
import { autoPayPending } from "./billing/autopay";

export type RunStop = {
  visitId: string; client: string; phone: string | null; address: string; lat: number | null; lng: number | null;
  access: string | null; gate: string | null; pets: string | null; hazards: string | null; job: string; snow: boolean; iceMelt: boolean;
  notes: string | null; // the visit's instructions, else the job's: what the stop page shows, here for the phone app's route (it has no signal to ask later)
  state: string; startedBy: string | null; // who is on the way or on site
  time: string | null; people: string[]; communityName: string | null;
  sizeNote: string | null; // snow stop whose driveway size nobody has checked yet (the phone app shows it)
  size: { booked: DriveSize; asks: boolean } | null; // the same, for the crew to confirm here; `asks`: a bigger one needs the client's OK
  cars: number; // to clean the snow off
  extras: string[]; // one-off add-ons the client ordered for this visit: names only, crew never see prices
  isReturn: boolean; // a return visit on the same storm (never whether it's billable: crew don't see prices)
  isRedo: boolean; redoReason: string | null; // the client wasn't happy with the last visit, and why
  storm: boolean;    // part of a storm, so a return visit can follow it once it's done
  usualMin: number | null; // what this property usually takes, once it has enough timed visits
  // For "ahead or behind" (ops/route-pace.ts), worked out on the phone: the minutes this stop should take, and when it was really done (epoch ms).
  targetMin: number; arrivedAt: number | null; doneAt: number | null; doneBy: string | null;
  needs: string | null; // left to do before Done is taken: its required checklist items, the client's signature
  more: boolean; // this job has a checklist or needs the client's signature: the runner links to the stop page for them
  checklist: StopChecklist | null; // an open stop's checklist and its answers so far, to fill in on the phone with no signal
  sign: string | null; // what the client signs to, while their signature is still needed
  depthCheck: boolean; // booked after a large snowfall: Done asks for the snow depth here (ops/depth-check.ts). Never the estimate, never money
  bill?: StopBill; // owners only (crew never see prices): what this stop charges, and what's owing on it
};
export type StopBill = {
  lines: { name: string; cents: number }[];
  expected: boolean; // not done yet: what it would charge if done now, as booked
  note: string | null;
  invoice: { id: string; number: number; owingCents: number; autoPay: boolean } | null; // the visit's invoice, once it has one
};

/** What a stop bills, for the owner checking it at the door, and the invoice to take payment on. */
export async function stopBill(businessId: string, v: { id: string; jobId: string; isRedo: boolean; state: string }): Promise<StopBill> {
  if (v.isRedo) return { lines: [], expected: false, note: "Free redo: no charge.", invoice: null };
  if (v.state === "SKIPPED") return { lines: [], expected: false, note: "Skipped: no charge.", invoice: null };
  const done = v.state === "COMPLETED";
  const lines = done ? (await db.visitCharge.findMany({ where: { visitId: v.id }, select: { name: true, totalCents: true } })).map((c) => ({ name: c.name, cents: c.totalCents }))
    : (await previewCharges(db, v.id)).map((l) => ({ name: l.name, cents: l.totalCents }));
  const job = lines.length ? null : await db.job.findUniqueOrThrow({ where: { id: v.jobId }, select: { billingType: true, totalCents: true, kind: true, lineItems: { select: { name: true, totalCents: true } } } });
  const fixed = job?.billingType === "FIXED_PRICE" && job.kind !== "SNOW_PLAN";
  const inv = done ? await visitInvoice(db, businessId, v) : null;
  return {
    lines: fixed ? job.lineItems.map((l) => ({ name: l.name, cents: l.totalCents })) : lines, expected: !done,
    note: fixed ? "The job's fixed price: invoiced when its last visit is done." : done && !inv && lines.length ? "Not invoiced yet." : null,
    invoice: inv && inv.status !== "VOID" ? { id: inv.id, number: inv.number, owingCents: inv.status === "PAID" ? 0 : Math.max(0, inv.totalCents - inv.amountPaidCents), autoPay: !!inv.autoPayOn && autoPayPending(inv.autoPayState) } : null,
  };
}

const mineOrOpen = (userId: string, openDates?: { gte: Date; lte: Date }) =>
  // Given to nobody, or only to people who have left.
  ({ OR: [{ assignees: { some: { userId } } }, { assignees: { none: { user: { active: true } } }, ...(openDates ? { scheduledDate: openDates } : {}) }] });
/**
 * Crew work their own stops on any date, plus ones nobody is assigned to from yesterday to tomorrow (a route is a
 * day's work: an unassigned visit weeks away, or long done, is not theirs to read or change). Owners work any.
 * Spread into a visit `where`; every crew read and action (runner, stop page, uploads) goes through it.
 */
export const visitScope = (u: { id: string; role: string }, today = todayLocal()) =>
  u.role === "OWNER" ? {} : mineOrOpen(u.id, { gte: toDbDate(addDays(today, -1)), lte: toDbDate(addDays(today, 1)) });

/** Cars to clean off at each of these visits. */
export async function carsByVisit(visits: { id: string; jobId: string; isRedo: boolean; isReturn: boolean; lineOverrides: unknown; job: { billingType: string } }[]) {
  const [lines, extras] = await Promise.all([
    db.jobLineItem.findMany({ where: { jobId: { in: visits.map((v) => v.jobId) } }, select: { jobId: true, name: true, quantity: true, perVisit: true } }),
    db.visitExtra.findMany({ where: { visitId: { in: visits.map((v) => v.id) }, serviceKey: CARS_KEY }, select: { visitId: true, serviceKey: true, quantity: true, addedByClientId: true } }), // who added it: carried cars count on top (carsPlanned)
  ]);
  return new Map(visits.map((v) => [v.id, carsPlanned({ billingType: v.job.billingType, lineItems: lines.filter((l) => l.jobId === v.jobId) }, { isRedo: v.isRedo, isReturn: v.isReturn, overrides: parseOverrides(v.lineOverrides) }, extras.filter((e) => e.visitId === v.id))]));
}

/** Visits with ice melt to put down: what was ordered now, whatever was copied onto the visit when the storm started. */
export async function meltByVisit(visits: { id: string; jobId: string; isRedo: boolean; isReturn: boolean; lineOverrides: unknown; job: { iceMelt: boolean } }[]) {
  const [lines, extras] = await Promise.all([
    db.jobLineItem.findMany({ where: { jobId: { in: visits.map((v) => v.jobId) }, name: "Ice melt" }, select: { jobId: true, name: true } }),
    db.visitExtra.findMany({ where: { visitId: { in: visits.map((v) => v.id) } }, select: { visitId: true, serviceKey: true } }),
  ]);
  return new Map(visits.map((v) => [v.id, meltPlanned({ iceMelt: v.job.iceMelt, lineItems: lines.filter((l) => l.jobId === v.jobId) }, { isRedo: v.isRedo, isReturn: v.isReturn, overrides: parseOverrides(v.lineOverrides) }, extras.filter((e) => e.visitId === v.id))]));
}

/** Who is on the way to, or at, each of these visits. */
export async function startedBy(businessId: string, visits: { id: string; state: string }[]) {
  const going = visits.filter((v) => v.state === "EN_ROUTE" || v.state === "IN_PROGRESS").map((v) => v.id);
  return new Map((going.length ? await db.activityEvent.findMany({ where: { businessId, entityType: "Visit", entityId: { in: going }, type: { in: ["visit.en_route", "visit.in_progress"] } }, orderBy: { at: "asc" }, select: { entityId: true, actorUserId: true } }) : []).map((e) => [e.entityId, e.actorUserId]));
}

export async function runStops(businessId: string, date: string, userId: string | "all") {
  // An owner's own list ("mine + unassigned") is not date-limited; a crew member's is.
  const owner = userId !== "all" && (await db.user.findFirst({ where: { id: userId, businessId }, select: { role: true } }))?.role === "OWNER";
  // Same order as the route planner (community order, do-first stops, then the day's or the standing routeSort).
  const { visits } = await routeVisits(businessId, {
    state: { not: "CANCELLED" }, AND: [onDay(date), userId === "all" ? {} : owner ? mineOrOpen(userId) : visitScope({ id: userId, role: "CREW" })],
  });
  const extras = await db.visitExtra.findMany({ where: { visitId: { in: visits.map((v) => v.id) } }, orderBy: { createdAt: "asc" }, select: { visitId: true, name: true, serviceKey: true } });
  const cars = await carsByVisit(visits);
  const melts = await meltByVisit(visits), melt = (v: { id: string }) => melts.get(v.id)!;
  const usual = await usualByProperty(businessId, visits.map((v) => v.propertyId));
  const goals = await getSettings(db, businessId);
  const who = await db.visitAssignee.findMany({ where: { visitId: { in: visits.map((v) => v.id) }, user: { active: true } }, include: { user: { select: { name: true, email: true } } } });
  const started = await startedBy(businessId, visits);
  const crew = await crewFieldsFor(businessId, visits.map((v) => ({ clientId: v.job.client.id, property: v.property })));
  const deep = await depthReminders(businessId, visits.filter((x) => OPEN_VISIT.includes(x.state)));
  // ponytail: a few queries a stop, fine for a day's route; batch them if routes grow past ~100 stops.
  const bills = userId === "all" || owner ? await Promise.all(visits.map((v) => stopBill(businessId, v))) : null;
  const needs = await beforeDone(businessId, visits.filter((x) => OPEN_VISIT.includes(x.state) && (x.job.checklistTemplateId || x.job.requireSignature)));
  return visits.map((v, i): RunStop => ({
    visitId: v.id, client: clientName(v.job.client), phone: v.job.client.phone, address: v.property.formatted.replace(/, Calgary.*$/, ""),
    lat: v.property.lat, lng: v.property.lng, access: [v.property.accessNotes, ...crew[i]].filter(Boolean).join(" · ") || null, gate: v.property.gateCode, pets: v.property.petNotes, hazards: v.property.hazards, notes: v.instructions ?? v.job.instructions ?? null,
    job: v.isRedo ? "Redo" : v.isReturn ? "Return visit" : v.job.kind === "SNOW_PLAN" ? "Snow" : v.job.title, snow: isSnowVisit(v), iceMelt: melt(v),
    state: v.state, startedBy: started.get(v.id) ?? null, time: v.startAt && !v.anytime ? v.startAt.toLocaleTimeString("en-CA", { timeZone: "America/Edmonton", hour: "numeric", minute: "2-digit" }) : null,
    people: who.filter((a) => a.visitId === v.id).map((a) => a.user.name || a.user.email.split("@")[0]), communityName: v.property.community?.name ?? null,
    sizeNote: sizeNote(isSnowVisit(v), v.property),
    size: isSnowVisit(v) && !v.isReturn && !v.isRedo && !v.property.sizeCheckedAt ? { booked: v.property.driveSize ?? "STANDARD", asks: v.job.snowBillingMode !== "SEASONAL" && v.job.snowBillingMode !== "PER_EVENT" } : null,
    cars: cars.get(v.id)!,
    extras: [...(melt(v) ? ["Ice melt"] : []), ...(cars.get(v.id) ? [carsWords(cars.get(v.id)!)] : []), ...extras.filter((e) => e.visitId === v.id && e.serviceKey !== CARS_KEY && e.serviceKey !== "ice_melt").map((e) => e.name)],
    isReturn: v.isReturn && !v.isRedo, isRedo: v.isRedo, redoReason: v.redoReason, storm: !!v.snowEventId, usualMin: (!v.isReturn && usual.get(usualKey(v.propertyId, isSnowVisit(v)))) || null,
    targetMin: targetMinutes({ propertyId: v.propertyId, snow: isSnowVisit(v), driveSize: v.property.driveSize, isReturn: v.isReturn }, usual, goals).minutes,
    arrivedAt: v.arrivedAt?.getTime() ?? null, doneAt: v.state === "COMPLETED" ? v.completedAt?.getTime() ?? null : null, doneBy: v.state === "COMPLETED" ? v.completedById : null,
    needs: needs.get(v.id)?.needs ?? null, more: !!v.job.checklistTemplateId || v.job.requireSignature,
    checklist: needs.get(v.id)?.checklist ?? null, sign: needs.get(v.id)?.sign ? STATEMENTS.VISIT : null,
    depthCheck: deep.has(v.id),
    ...(bills ? { bill: bills[i] } : {}),
  }));
}

/**
 * "Name: value" for the custom fields the owner marked "Show to crew" (client's, then property's), per stop. Only
 * those fields: the rest, and anything about money, never reach crew pages.
 */
export async function crewFieldsFor(businessId: string, stops: { clientId: string; property: { customFields: unknown } }[]) {
  const defs = await activeFieldDefs(businessId, undefined, true);
  if (!defs.length) return stops.map(() => []);
  const clients = new Map((await db.client.findMany({ where: { businessId, id: { in: stops.map((s) => s.clientId) } }, select: { id: true, customFields: true } })).map((c) => [c.id, c.customFields]));
  const line = (target: "CLIENT" | "PROPERTY", values: unknown) => filledFields(defs.filter((d) => d.appliesTo === target), values, true).map(([k, v]) => `${k}: ${v}`);
  return stops.map((s) => [...line("CLIENT", clients.get(s.clientId)), ...line("PROPERTY", s.property.customFields)]);
}

/** One person's assigned work for a day as plain lines ("when · what · where"), for assignment alerts. Never prices. */
export async function dayLines(businessId: string, userId: string, date: string) {
  const mine = { businessId, assignees: { some: { userId } } };
  const [visits, tasks] = await Promise.all([
    db.visit.findMany({ where: { ...mine, AND: [onDay(date)], state: { notIn: ["CANCELLED", "SKIPPED"] } }, include: { job: { select: { kind: true, title: true } }, property: { select: { formatted: true } } }, orderBy: [{ startAt: "asc" }, { routeSort: "asc" }] }),
    db.task.findMany({ where: { ...mine, date: toDbDate(date), completedAt: null }, orderBy: { startAt: "asc" } }),
  ]);
  const props = new Map((await db.property.findMany({ where: { businessId, id: { in: tasks.map((t) => t.propertyId).filter((x): x is string => !!x) } }, select: { id: true, formatted: true } })).map((p) => [p.id, p.formatted]));
  const when = (d: Date | null, timed: boolean) => (d && timed ? d.toLocaleTimeString("en-CA", { timeZone: "America/Edmonton", hour: "numeric", minute: "2-digit" }) : "Any time");
  const street = (a: string | undefined) => (a ? ` · ${a.split(",")[0]}` : "");
  return {
    stops: visits.map((v) => `${when(v.startAt, !v.anytime)} · ${v.job.kind === "SNOW_PLAN" || v.snowEventId ? "Snow" : v.job.title}${street(v.property.formatted)}`),
    tasks: tasks.map((t) => `${when(t.startAt, !t.allDay)} · ${t.title}${street(t.propertyId ? props.get(t.propertyId) : undefined)}`),
  };
}
export const dayCount = (d: { stops: string[]; tasks: string[] }) =>
  [d.stops.length && `${d.stops.length} stop${d.stops.length === 1 ? "" : "s"}`, d.tasks.length && `${d.tasks.length} task${d.tasks.length === 1 ? "" : "s"}`].filter(Boolean).join(", ") || "nothing";

/** Crew warning for a snow stop whose size hasn't been checked on the satellite view. */
export function sizeNote(snow: boolean, p: { sizeCheckedAt: Date | null; driveSize: string | null }) {
  if (!snow || p.sizeCheckedAt) return null;
  const booked = p.driveSize === "LARGE" ? "large" : "standard (1–2 car)";
  return `Size not checked yet: booked as ${booked}. Bigger? Clear the booked size and tell the office.`;
}

/**
 * Split stops (already in route order) between people: keep each community together where possible and balance the
 * load. A stop's `weight` is its estimated minutes (drive there + time on site); without weights every stop counts 1.
 * Pure, unit-tested. Returns userId per visitId.
 */
export function splitRoute(stops: { id: string; community: string | null; weight?: number }[], people: string[]) {
  if (!people.length) return new Map<string, string>();
  const groups: { community: string | null; stops: typeof stops; weight: number }[] = [];
  for (const s of stops) {
    const g = groups.at(-1);
    if (g && g.community === s.community) { g.stops.push(s); g.weight += s.weight ?? 1; }
    else groups.push({ community: s.community, stops: [s], weight: s.weight ?? 1 });
  }
  const target = Math.ceil(groups.reduce((a, g) => a + g.weight, 0) / people.length);
  const out = new Map<string, string>();
  let p = 0, load = 0;
  for (const g of groups) {
    // Move to the next person when this group would push us well past the fair share.
    if (load > 0 && load + g.weight > target + Math.floor(target / 3) && p < people.length - 1) { p++; load = 0; }
    for (const s of g.stops) {
      out.set(s.id, people[p]);
      load += s.weight ?? 1;
      if (load >= target && p < people.length - 1 && g.weight > target) { p++; load = 0; } // a huge community gets split
    }
  }
  return out;
}

/** Today's progress per person (done / total), for Home and the storm page. */
export async function dayProgress(businessId: string, date: string) {
  const visits = await db.visit.findMany({ where: { businessId, AND: [onDay(date)], state: { not: "CANCELLED" } }, select: { state: true, completedById: true, assignees: { select: { userId: true } } } });
  const whose = (v: (typeof visits)[number]) => (v.assignees.length || !v.completedById ? v.assignees.map((a) => a.userId) : [v.completedById]); // given to nobody: whoever did it
  const users = await db.user.findMany({ where: { businessId }, select: { id: true, name: true, email: true, color: true } }); // deactivated people too: their stops are still in the day's total
  const rows = users.map((u) => {
    const mine = visits.filter((v) => whose(v).includes(u.id));
    return { id: u.id, name: u.name || u.email.split("@")[0], color: u.color, ...visitProgress(mine) };
  }).filter((r) => r.total > 0);
  const un = visits.filter((v) => !whose(v).length);
  if (un.length) rows.push({ id: "none", name: "Unassigned", color: "#94a3b8", ...visitProgress(un) });
  return rows;
}

export const dayOf = (d: Date | null) => dateOnly(d);
