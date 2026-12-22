// Profit per property and pace per person, from what is already recorded: visit charges and invoices, time entries
// and hourly costs, Arrived/Done times. Owners only, except myPace: a crew member's own week, with no money in it.
import { addDays, dateOnly, localDayStart, toDbDate } from "../dates";
import { db } from "../db";
import { getSettings } from "../settings";
import { profitOf } from "./costing";
import { encouragement, goalFor, MIN_STOPS, PACE_GROUPS, paceGroup, paceOf, targetMinutes, type PaceGroup } from "./pace";
import { isSnowVisit, MAX_ON_SITE, onSiteMinutes, usualByProperty, usualKey } from "./visit-times";

export type Days = { from: string; to: string }; // inclusive Calgary days
const instants = (r: Days) => ({ gte: localDayStart(r.from), lt: localDayStart(addDays(r.to, 1)) });
const dayCount = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;

/**
 * The part of a season price that belongs to a period: spread evenly over the season's days, so a whole season is
 * the whole price and a month is that month's days of it. Pure, unit-tested.
 */
export function seasonShareCents(priceCents: number, season: Days, r: Days) {
  const from = r.from > season.from ? r.from : season.from, to = r.to < season.to ? r.to : season.to;
  return from > to ? 0 : Math.round((priceCents * dayCount(from, to)) / dayCount(season.from, season.to));
}

/**
 * Completed visits of a period, as stops: who was on each (its assignees, else whoever tapped Done), minutes on site
 * (Arrived to Done, else its timers; null when neither, or when it is longer than a stop can be), and the property's
 * usual minutes. No money is read here.
 * ponytail: the timers are fetched by a list of visit ids; fine for a season's visits, join when it isn't.
 */
export async function doneStops(businessId: string, r: Days, only: { propertyIds?: string[]; userId?: string } = {}) {
  const visits = await db.visit.findMany({
    where: {
      businessId, state: "COMPLETED", completedAt: instants(r), propertyId: only.propertyIds ? { in: only.propertyIds } : undefined,
      ...(only.userId ? { OR: [{ assignees: { some: { userId: only.userId } } }, { assignees: { none: {} }, completedById: only.userId }] } : {}),
    },
    select: { id: true, propertyId: true, isReturn: true, arrivedAt: true, completedAt: true, completedById: true, snowEventId: true, job: { select: { kind: true, title: true } }, property: { select: { driveSize: true } }, assignees: { select: { userId: true } } },
  });
  const [timers, usual] = await Promise.all([
    visits.length ? db.timeEntry.findMany({ where: { businessId, visitId: { in: visits.map((v) => v.id) }, endedAt: { not: null } }, select: { visitId: true, userId: true, minutes: true } }) : [],
    usualByProperty(businessId, visits.map((v) => v.propertyId)),
  ]);
  const byVisit = Map.groupBy(timers, (t) => t.visitId);
  const stops = visits.map((v) => {
    const mine = byVisit.get(v.id) ?? [], snow = isSnowVisit(v), min = onSiteMinutes(v, mine);
    return {
      id: v.id, propertyId: v.propertyId, isReturn: v.isReturn, snow, driveSize: v.property.driveSize, timed: mine.length > 0,
      people: v.assignees.length ? v.assignees.map((a) => a.userId) : v.completedById ? [v.completedById] : [],
      minutes: min != null && min <= MAX_ON_SITE ? min : null, usual: v.isReturn ? null : usual.get(usualKey(v.propertyId, snow)) ?? null,
    };
  });
  return { stops, usual };
}

/**
 * Each property's money for a period.
 * Revenue: the charges of its visits completed in the period (invoiced or not), plus invoice lines that are its jobs'
 * work without a visit charge (a fixed-price job, a monthly price) on invoices issued in the period, less its share
 * of those invoices' discounts. Deposits, void and written-off invoices are left out. A seasonal snow plan counts its
 * season price spread by days (seasonShareCents) in place of its instalment invoices.
 * Labour: every time entry of the period on its jobs × that person's hourly cost. A completed visit nobody timed is
 * estimated: minutes on site (Arrived to Done), else the property's usual minutes, × the hourly cost of each person
 * on the stop (everyone assigned was there for it); with no time and no usual, or nobody on it, it counts no labour.
 * `est` says how much of a row rests on estimates.
 * ponytail: a plan ended mid-season still spreads its whole season price; a written-off invoice's visit charges still count.
 */
export async function propertyProfit(businessId: string, r: Days, only: { propertyIds?: string[] } = {}) {
  const at = instants(r), on = { gte: toDbDate(r.from), lte: toDbDate(r.to) };
  const [{ stops }, jobs, users] = await Promise.all([
    doneStops(businessId, r, only),
    db.job.findMany({ where: { businessId, propertyId: only.propertyIds ? { in: only.propertyIds } : undefined }, select: { id: true, propertyId: true, snowBillingMode: true, seasonalPriceCents: true, season: { select: { startsOn: true, endsOn: true } } } }),
    db.user.findMany({ where: { businessId }, select: { id: true, hourlyCostCents: true, name: true, email: true } }),
  ]);
  const jobOf = new Map(jobs.map((j) => [j.id, j])), cost = new Map(users.map((u) => [u.id, u.hourlyCostCents]));
  const spread = (j: (typeof jobs)[number]) => j.snowBillingMode === "SEASONAL" && !!j.seasonalPriceCents && !!j.season;
  const inJobs = only.propertyIds ? { in: jobs.map((j) => j.id) } : { not: null };
  const issued = { kind: "STANDARD" as const, status: { notIn: ["VOID" as const, "BAD_DEBT" as const] }, OR: [{ issuedOn: on }, { issuedOn: null, createdAt: at }] };
  const work = { select: { totalCents: true, jobId: true, visit: { select: { jobId: true } } } };
  const [time, expenses, charges, lines, discounted] = await Promise.all([
    db.timeEntry.findMany({ where: { businessId, endedAt: { not: null }, startedAt: at, jobId: inJobs }, select: { jobId: true, userId: true, minutes: true } }),
    db.expense.findMany({ where: { businessId, date: on, jobId: inJobs }, select: { jobId: true, amountCents: true } }),
    db.visitCharge.findMany({ where: { businessId, visit: { state: "COMPLETED", completedAt: at, propertyId: only.propertyIds ? { in: only.propertyIds } : undefined } }, select: { totalCents: true, visit: { select: { propertyId: true } } } }),
    db.invoiceLineItem.findMany({ where: { charge: null, invoice: { businessId, ...issued }, OR: only.propertyIds ? [{ jobId: inJobs }, { visit: { jobId: { in: jobs.map((j) => j.id) } } }] : [{ jobId: { not: null } }, { visitId: { not: null } }] }, select: { ...work.select, invoice: { select: { instalmentKey: true } } } }),
    db.invoice.findMany({ where: { businessId, ...issued, discountCents: { gt: 0 } }, select: { discountCents: true, lineItems: work } }),
  ]);

  type Row = { visits: number; onSite: number[]; revenueCents: number; time: { minutes: number | null; hourlyCostCents: number }[]; expenses: { amountCents: number }[]; est: { seasonCents: number; onSite: number; usual: number; none: number; uncosted: boolean }; noCost: Set<string> };
  const rows = new Map<string, Row>();
  const row = (propertyId: string) => rows.get(propertyId) ?? rows.set(propertyId, { visits: 0, onSite: [], revenueCents: 0, time: [], expenses: [], est: { seasonCents: 0, onSite: 0, usual: 0, none: 0, uncosted: false }, noCost: new Set() }).get(propertyId)!;
  const labour = (x: Row, userId: string, minutes: number | null) => { const c = cost.get(userId) ?? 0; if (!c && minutes) { x.est.uncosted = true; x.noCost.add(userId); } x.time.push({ minutes, hourlyCostCents: c }); };

  for (const c of charges) row(c.visit.propertyId).revenueCents += c.totalCents;
  for (const l of lines) {
    const j = jobOf.get(l.jobId ?? l.visit?.jobId ?? "");
    if (j && !(spread(j) && l.invoice.instalmentKey)) row(j.propertyId).revenueCents += l.totalCents;
  }
  for (const inv of discounted) {
    const mine = inv.lineItems.map((l) => ({ cents: l.totalCents, job: jobOf.get(l.jobId ?? l.visit?.jobId ?? ""), isWork: !!(l.jobId ?? l.visit?.jobId) })).filter((l) => l.isWork);
    const all = mine.reduce((n, l) => n + l.cents, 0);
    for (const [propertyId, ls] of Map.groupBy(mine.filter((l) => l.job), (l) => l.job!.propertyId)) if (all > 0) row(propertyId).revenueCents -= Math.round((inv.discountCents * ls.reduce((n, l) => n + l.cents, 0)) / all);
  }
  for (const j of jobs) {
    if (!spread(j)) continue;
    const cents = seasonShareCents(j.seasonalPriceCents!, { from: dateOnly(j.season!.startsOn)!, to: dateOnly(j.season!.endsOn)! }, r);
    if (cents) { const x = row(j.propertyId); x.revenueCents += cents; x.est.seasonCents += cents; }
  }
  for (const t of time) { const j = jobOf.get(t.jobId!); if (j) labour(row(j.propertyId), t.userId, t.minutes); }
  for (const e of expenses) { const j = jobOf.get(e.jobId!); if (j) row(j.propertyId).expenses.push(e); }
  for (const s of stops) {
    const x = row(s.propertyId);
    x.visits++;
    if (s.minutes != null) x.onSite.push(s.minutes);
    if (s.timed) continue; // its time entries are its labour
    const min = s.minutes ?? s.usual;
    if (min == null || !s.people.length) { x.est.none++; continue; }
    x.est[s.minutes != null ? "onSite" : "usual"]++;
    for (const p of s.people) labour(x, p, min);
  }
  const properties = await db.property.findMany({ where: { businessId, id: { in: [...rows.keys()] } }, select: { id: true, formatted: true, client: { select: { id: true, firstName: true, lastName: true, companyName: true } } } });
  return properties.map((p) => {
    const x = rows.get(p.id)!;
    // Whose time counted as $0 (no hourly cost on their page): the profit and margin are too high by their labour.
    const uncosted = users.filter((u) => x.noCost.has(u.id)).map((u) => ({ id: u.id, name: u.name || u.email.split("@")[0] }));
    return { property: p, uncosted, visits: x.visits, avgMinutes: x.onSite.length ? Math.round(x.onSite.reduce((a, b) => a + b, 0) / x.onSite.length) : null, ...profitOf(x.revenueCents, x.time, x.expenses), est: x.est, estimated: estimateWords(x.est, uncosted.map((u) => u.name)) };
  }).sort((a, b) => a.profitCents - b.profitCents);
}

/** What a property's figures rest on, in words ("" when everything was recorded). */
function estimateWords(e: { seasonCents: number; onSite: number; usual: number; none: number }, uncosted: string[]) {
  const n = (k: number) => `${k} visit${k === 1 ? "" : "s"}`;
  return [
    e.seasonCents > 0 && "season price spread by days",
    e.onSite > 0 && `${n(e.onSite)} costed from time on site`,
    e.usual > 0 && `${n(e.usual)} costed from the usual time`,
    e.none > 0 && `${n(e.none)} with no time: no labour counted`,
    uncosted.length > 0 && `no hourly cost set for ${uncosted.join(" or ")}`,
  ].filter(Boolean).join("; ");
}

type Stop = Awaited<ReturnType<typeof doneStops>>["stops"][number];
/** Stops that say something about pace: timed, and not a return visit (a quick touch-up). */
const paced = (stops: Stop[]) => stops.filter((s): s is Stop & { minutes: number } => s.minutes != null && !s.isReturn);
const groupsOf = <T extends Stop>(stops: T[]) => (Object.keys(PACE_GROUPS) as PaceGroup[]).map((g) => [g, stops.filter((s) => paceGroup(s) === g)] as const).filter(([, list]) => list.length);

/**
 * Each person's pace for a period: all their timed stops, then by kind of work and driveway size, each against the
 * owner's goal and against the properties' own usual times. A stop several people shared counts for each of them
 * with the stop's minutes. Under MIN_STOPS a line carries its count and nothing else (paceOf).
 */
export async function staffPace(businessId: string, r: Days) {
  const [{ stops }, users, goals] = await Promise.all([doneStops(businessId, r), db.user.findMany({ where: { businessId }, select: { id: true, name: true, email: true } }), getSettings(db, businessId)]);
  const timed = paced(stops);
  const people = users.map((u) => {
    const mine = timed.filter((s) => s.people.includes(u.id));
    return { id: u.id, name: u.name || u.email.split("@")[0], all: paceOf(mine), groups: groupsOf(mine).map(([g, list]) => ({ group: g, label: PACE_GROUPS[g], goal: goalFor(g, goals), ...paceOf(list) })) };
  }).filter((p) => p.all.n > 0).sort((a, b) => a.name.localeCompare(b.name));
  return { people, goals, untimed: stops.filter((s) => s.minutes == null && !s.isReturn).length };
}

/** What the business actually does, to suggest goals from: the median minutes per kind of stop and the share within the usual time, last 12 months. */
export async function paceSuggestions(businessId: string, today: string) {
  const timed = paced((await doneStops(businessId, { from: addDays(today, -364), to: today })).stops);
  return { groups: Object.fromEntries(groupsOf(timed).map(([g, list]) => [g, paceOf(list)])) as Partial<Record<PaceGroup, ReturnType<typeof paceOf>>>, all: paceOf(timed) };
}

/** A crew member's own week (Monday to Sunday): stops done and their typical minutes against the target for those stops. Their own stops only; no money. */
export async function myPace(user: { id: string; businessId: string }, monday: string) {
  const [{ stops, usual }, goals] = await Promise.all([doneStops(user.businessId, { from: monday, to: addDays(monday, 6) }, { userId: user.id }), getSettings(db, user.businessId)]);
  return { done: stops.length, ...encouragement(paced(stops).map((s) => ({ minutes: s.minutes, target: targetMinutes(s, usual, goals).minutes }))), enough: paced(stops).length >= MIN_STOPS };
}
