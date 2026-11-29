// The phone app's owner tools (src/app/api/app/owner/*): clients, requests, the schedule, quotes and snow, shaped for a
// phone. Read models only, plus thin wrappers over the existing ops; no business rule lives here.
import { cardLabel } from "@/server/billing/autopay";
import { Prisma } from "@/generated/prisma/client";
import { activityFeed } from "../activity";
import { invoiceView } from "../billing/invoice";
import { ledger } from "../billing/ledger";
import { saveClient } from "../clients";
import { addDays, dateOnly, fromLocalInput, todayLocal, toDbDate, toLocalInput } from "../dates";
import { db } from "../db";
import { forecast, snowByDay } from "../forecast";
import { clientName, jobsWithStatus, like, nameHas, textHas, words } from "../queries";
import { personName } from "../schedule";
import { optionTotal, quoteOptions } from "../status/quote";
import { TransitionError } from "../status/visit";
import { startNewStorm } from "./storms";
import { rescheduleVisitTimed } from "./visits";

type Actor = { id: string; businessId: string };
const street = (formatted: string) => formatted.split(",")[0];
const people = (list: { user: { id: string; name: string | null; email: string; color: string } }[]) => list.map(({ user: u }) => ({ id: u.id, name: personName(u), color: u.color }));

// ---------- clients ----------

/** Clients matching every word of `q` (name, email, phone digits, an address); newest first. Archived clients only when asked. */
export async function searchClients(businessId: string, q?: string, opts: { archived?: boolean; limit?: number } = {}) {
  const ws = words(q);
  // Phone digits can't be searched with Prisma's filters: one small id query per word (as the clients list does).
  const byPhone = await Promise.all(ws.map((w) => {
    const digits = w.replace(/\D/g, "");
    return digits.length >= 3
      ? db.$queryRaw<{ id: string }[]>`SELECT id FROM "Client" WHERE "businessId" = ${businessId} AND regexp_replace(coalesce(phone, ''), '\\D', '', 'g') LIKE ${like(digits)}`
      : Promise.resolve([]);
  }));
  const where: Prisma.ClientWhereInput = {
    businessId, archivedAt: opts.archived ? { not: null } : null,
    AND: ws.map((w, i) => ({ OR: [nameHas(w), { email: textHas(w) }, { properties: { some: { archivedAt: null, formatted: textHas(w) } } }, { id: { in: byPhone[i].map((r) => r.id) } }] })),
  };
  const rows = await db.client.findMany({
    where, orderBy: { createdAt: "desc" }, take: Math.min(opts.limit ?? 50, 200),
    select: { id: true, firstName: true, lastName: true, companyName: true, email: true, phone: true, properties: { where: { archivedAt: null }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }], take: 1, select: { formatted: true } } },
  });
  const owing = rows.length
    ? await db.invoice.groupBy({ by: ["clientId"], where: { businessId, status: "AWAITING_PAYMENT", clientId: { in: rows.map((r) => r.id) } }, _sum: { totalCents: true, amountPaidCents: true } })
    : [];
  const owes = new Map(owing.map((o) => [o.clientId, (o._sum.totalCents ?? 0) - (o._sum.amountPaidCents ?? 0)]));
  return rows.map((c) => ({ id: c.id, name: clientName(c), email: c.email || null, phone: c.phone, address: c.properties[0]?.formatted ?? null, owingCents: owes.get(c.id) ?? 0 }));
}

export async function clientDetail(businessId: string, id: string, today = todayLocal()) {
  const c = await db.client.findFirst({
    where: { id, businessId },
    include: {
      properties: { where: { archivedAt: null }, include: { community: { select: { name: true } } }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] },
      quotes: { orderBy: { number: "desc" }, take: 20 },
      invoices: { where: { status: { not: "VOID" } }, orderBy: { number: "desc" } },
      payments: { select: { id: true, invoiceId: true, amountCents: true, refundedCents: true, receivedAt: true, method: true } },
      requests: { where: { status: { in: ["NEW", "ASSESSMENT_SCHEDULED"] } }, orderBy: { createdAt: "desc" } },
    },
  });
  if (!c) return null;
  const [jobs, visits, credits, activity] = await Promise.all([
    jobsWithStatus({ businessId, clientId: id, closedAt: null }, today),
    db.visit.findMany({
      where: { businessId, job: { clientId: id }, state: "SCHEDULED", OR: [{ scheduledDate: { gte: toDbDate(today) } }, { scheduledDate: null }] },
      include: { job: { select: { title: true, kind: true } }, property: { select: { formatted: true } } }, orderBy: { scheduledDate: { sort: "asc", nulls: "last" } }, take: 10,
    }),
    db.clientCredit.aggregate({ where: { clientId: id, appliedToInvoiceId: null }, _sum: { amountCents: true } }),
    activityFeed({ businessId, clientId: id }, { limit: 10 }),
  ]);
  const phones = (Array.isArray(c.phones) && c.phones.length ? c.phones : c.phone ? [{ number: c.phone, label: "Mobile" }] : []) as { number: string; label: string }[];
  const emails = (Array.isArray(c.emails) && c.emails.length ? c.emails : c.email ? [{ address: c.email, label: "Main" }] : []) as { address: string; label: string }[];
  return {
    id: c.id, name: clientName(c), firstName: c.firstName, lastName: c.lastName, companyName: c.companyName,
    phones: phones.map((p) => ({ number: p.number, label: p.label })), emails: emails.map((e) => ({ address: e.address, label: e.label })),
    notes: c.notes, tags: c.tags, doNotService: c.doNotService, archived: !!c.archivedAt,
    // Card on file: display data only. Owners can remove it or turn auto-pay off, never add a card or turn auto-pay on.
    card: c.cardLast4 ? { label: cardLabel(c), expMonth: c.cardExpMonth, expYear: c.cardExpYear, autoPay: !!c.autoPayConsentAt } : null,
    balanceCents: ledger(c.invoices, c.payments).balanceCents, creditCents: credits._sum.amountCents ?? 0,
    properties: c.properties.map((p) => ({ id: p.id, address: p.formatted, community: p.community?.name ?? null, gateCode: p.gateCode, accessNotes: p.accessNotes })),
    requests: c.requests.map((r) => ({ id: r.id, number: r.number, title: r.title, status: r.status, createdAt: r.createdAt })),
    jobs: jobs.map((j) => ({ id: j.id, number: j.number, title: j.title, kind: j.kind, status: j.status, address: j.property.formatted })),
    visits: visits.map((v) => ({ id: v.id, date: dateOnly(v.scheduledDate), startAt: v.anytime ? null : v.startAt, title: v.job.kind === "SNOW_PLAN" ? "Snow" : v.job.title, address: v.property.formatted })),
    invoices: c.invoices.map((i) => ({
      id: i.id, number: i.number, subject: i.subject, status: invoiceView({ ...i, dueOn: dateOnly(i.dueOn) }, today), totalCents: i.totalCents,
      balanceCents: i.status === "AWAITING_PAYMENT" ? i.totalCents - i.amountPaidCents : 0, dueOn: dateOnly(i.dueOn),
    })),
    quotes: c.quotes.map((q) => ({ id: q.id, number: q.number, title: q.title, status: q.status, totalCents: q.totalCents })),
    activity: activity.map((a) => ({ id: a.id, at: a.at, title: a.title, detail: a.detail ?? null })),
  };
}

/** The app's short new-client form, as saveClient's input: one email, one mobile, one address. */
export type NewClient = { firstName: string; lastName?: string; companyName?: string; email?: string; phone?: string; address?: string };
export const newClientInput = (n: NewClient) => ({
  firstName: n.firstName, lastName: n.lastName ?? "", companyName: n.companyName || undefined,
  emails: n.email?.trim() ? [{ address: n.email, label: "Main" }] : [], phones: n.phone?.trim() ? [{ number: n.phone, label: "Mobile", sms: true }] : [],
  ...(n.address?.trim() ? { property: { formatted: n.address } } : {}),
});
export const createClient = (user: Actor, n: NewClient) => saveClient(user, newClientInput(n));

// ---------- requests ----------

const REQUEST_OPEN = ["NEW", "ASSESSMENT_SCHEDULED"] as const;
export type RequestFilter = "open" | "converted" | "archived" | "all";

export async function requestList(businessId: string, filter: RequestFilter = "open", limit = 100) {
  const status: Prisma.RequestWhereInput = filter === "open" ? { status: { in: [...REQUEST_OPEN] } } : filter === "converted" ? { status: "CONVERTED" } : filter === "archived" ? { status: "ARCHIVED" } : {};
  const rows = await db.request.findMany({
    where: { businessId, ...status }, orderBy: { createdAt: "desc" }, take: Math.min(limit, 200),
    include: { client: { select: { firstName: true, lastName: true, companyName: true } }, property: { select: { formatted: true } } },
  });
  return rows.map((r) => ({ id: r.id, number: r.number, title: r.title, status: r.status, client: clientName(r.client), address: r.property?.formatted ?? null, services: r.services, createdAt: r.createdAt }));
}

export async function requestDetail(businessId: string, id: string) {
  const r = await db.request.findFirst({
    where: { id, businessId },
    include: { client: true, property: { include: { community: { select: { name: true } } } }, jobs: { select: { id: true, number: true, title: true } }, quotes: { select: { id: true, number: true, status: true } } },
  });
  if (!r) return null;
  const photos = await db.attachment.count({ where: { businessId, requestId: id, deletedAt: null } });
  return {
    id: r.id, number: r.number, title: r.title, status: r.status, source: r.source, createdAt: r.createdAt,
    client: { id: r.clientId, name: clientName(r.client), phone: r.client.phone, email: r.client.email || null, doNotService: r.client.doNotService },
    services: r.services, snowPlan: r.snowPlan, iceMelt: r.iceMelt, clearCars: r.clearCars, preferredDate: dateOnly(r.preferredDate), estimate: r.estimateText,
    propertyId: r.propertyId, address: r.property?.formatted ?? null, community: r.property?.community?.name ?? null, accessNotes: r.accessNotes, notes: r.notes,
    assessmentAt: r.assessmentAt, lostReason: r.lostReason, photos,
    jobs: r.jobs, quotes: r.quotes,
  };
}

// ---------- schedule ----------

/** Every visit, task and assessment from `from` to `to` (inclusive), for everyone, by day; each with who's on it. */
export async function agenda(businessId: string, from: string, to: string) {
  const range = { gte: toDbDate(from), lte: toDbDate(to) };
  const [visits, tasks, requests] = await Promise.all([
    db.visit.findMany({
      where: { businessId, state: { not: "CANCELLED" }, job: { closedAt: null }, scheduledDate: range },
      include: { job: { select: { title: true, kind: true, client: { select: { firstName: true, lastName: true, companyName: true } } } }, property: { select: { formatted: true } }, assignees: { include: { user: true } } },
    }),
    db.task.findMany({ where: { businessId, date: range }, include: { assignees: { include: { user: true } } } }),
    db.request.findMany({
      where: { businessId, status: { not: "ARCHIVED" }, assessmentAt: { gte: new Date(`${from}T00:00:00Z`), lte: new Date(`${to}T23:59:59Z`) } },
      include: { client: { select: { firstName: true, lastName: true, companyName: true } }, property: { select: { formatted: true } } },
    }),
  ]);
  type Item = {
    id: string; kind: "visit" | "task" | "assessment"; date: string; startAt: Date | null; endAt: Date | null; title: string; client: string | null;
    address: string | null; state: string; snow: boolean; canMove: boolean; people: { id: string; name: string; color: string }[];
  };
  const items: Item[] = [
    ...visits.map((v): Item => ({
      id: v.id, kind: "visit", date: dateOnly(v.scheduledDate)!, startAt: v.anytime ? null : v.startAt, endAt: v.anytime ? null : v.endAt,
      title: v.job.kind === "SNOW_PLAN" ? "Snow" : v.job.title, client: clientName(v.job.client), address: v.property.formatted, state: v.state,
      snow: !!v.snowEventId, canMove: v.state === "SCHEDULED" && !v.snowEventId, people: people(v.assignees),
    })),
    ...tasks.map((t): Item => ({
      id: t.id, kind: "task", date: dateOnly(t.date)!, startAt: t.allDay ? null : t.startAt, endAt: t.allDay ? null : t.endAt,
      title: t.title, client: null, address: null, state: t.completedAt ? "DONE" : "OPEN", snow: false, canMove: false, people: people(t.assignees),
    })),
    ...requests.map((r): Item => ({
      id: r.id, kind: "assessment", date: toLocalInput(r.assessmentAt!).slice(0, 10), startAt: r.assessmentAt, endAt: null, title: `Assessment: ${r.title}`,
      client: clientName(r.client), address: r.property?.formatted ?? null, state: r.status, snow: false, canMove: false, people: [],
    })),
  ].filter((i) => i.date >= from && i.date <= to);
  // By day; within a day, timed items first by time, then anytime items by street.
  items.sort((a, b) => a.date.localeCompare(b.date) || (a.startAt ? 0 : 1) - (b.startAt ? 0 : 1) || (a.startAt?.getTime() ?? 0) - (b.startAt?.getTime() ?? 0) || street(a.address ?? a.title).localeCompare(street(b.address ?? b.title)));
  const days: { date: string; items: Item[] }[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push({ date: d, items: items.filter((i) => i.date === d) });
  return days;
}

/** Move a visit to another day. A timed visit keeps its time of day (Calgary time); an anytime one stays anytime. */
export async function moveVisitToDay(user: Actor, visitId: string, date: string) {
  const v = await db.visit.findFirst({ where: { id: visitId, businessId: user.businessId } });
  if (!v) throw new TransitionError("That visit is gone");
  if (v.state !== "SCHEDULED") throw new TransitionError("Only a visit that hasn't started can be moved");
  if (v.snowEventId) throw new TransitionError("Storm visits stay on their storm's day");
  const at = (d: Date | null) => (d ? fromLocalInput(`${date}T${toLocalInput(d).slice(11)}`) : null);
  const timed = !v.anytime && !!v.startAt;
  return rescheduleVisitTimed(user, visitId, timed ? { date, startAt: at(v.startAt), endAt: at(v.endAt) } : { date });
}

// ---------- quotes ----------

export type QuoteFilter = "open" | "draft" | "awaiting" | "approved" | "closed" | "all";
const QUOTE_FILTER: Record<QuoteFilter, Prisma.QuoteWhereInput> = {
  open: { status: { in: ["DRAFT", "AWAITING_RESPONSE", "CHANGES_REQUESTED", "APPROVED"] } }, draft: { status: { in: ["DRAFT", "CHANGES_REQUESTED"] } },
  awaiting: { status: "AWAITING_RESPONSE" }, approved: { status: "APPROVED" }, closed: { status: { in: ["CONVERTED", "ARCHIVED", "DECLINED"] } }, all: {},
};

export async function quoteList(businessId: string, filter: QuoteFilter = "open", limit = 100) {
  const rows = await db.quote.findMany({
    where: { businessId, ...QUOTE_FILTER[filter] }, orderBy: { number: "desc" }, take: Math.min(limit, 200),
    include: { client: { select: { firstName: true, lastName: true, companyName: true } }, property: { select: { formatted: true } } },
  });
  return rows.map((q) => ({ id: q.id, number: q.number, title: q.title, status: q.status, client: clientName(q.client), address: q.property?.formatted ?? null, totalCents: q.totalCents, sentAt: q.sentAt, createdAt: q.createdAt }));
}

export async function quoteDetail(businessId: string, id: string) {
  const q = await db.quote.findFirst({ where: { id, businessId }, include: { client: true, property: { select: { formatted: true } }, lineItems: { orderBy: { sortOrder: "asc" } } } });
  if (!q) return null;
  const lines = q.lineItems.map((l) => ({ id: l.id, name: l.name, description: l.description, quantity: Number(l.quantity), unitPriceCents: l.unitPriceCents, totalCents: l.totalCents, isOptional: l.isOptional, isSelected: l.isSelected, optionKey: l.optionKey }));
  const d = { discountType: q.discountType, discountValue: q.discountValue, discountCents: q.discountCents };
  return {
    id: q.id, number: q.number, title: q.title, message: q.message, status: q.status, validUntil: dateOnly(q.validUntil), sentAt: q.sentAt, approvedAt: q.approvedAt,
    changeRequest: q.status === "CHANGES_REQUESTED" ? q.changeRequestMessage : null, declineReason: q.declineReason, chosenOption: q.chosenOption,
    client: { id: q.clientId, name: clientName(q.client), email: q.client.email || null, phone: q.client.phone },
    address: q.property?.formatted ?? null,
    options: quoteOptions(q.options).map((o) => ({ ...o, subtotalCents: optionTotal(lines, d, o.key) })), // pre-tax, after discount
    lines, subtotalCents: q.subtotalCents, discountCents: q.discountCents, taxCents: q.taxCents, totalCents: q.totalCents,
    canSend: (q.status === "DRAFT" || q.status === "CHANGES_REQUESTED" || q.status === "AWAITING_RESPONSE") && lines.length > 0,
  };
}

// ---------- snow ----------

/** The season, storms still open or from the last week, and the snow forecast by day (null when the forecast can't be reached). */
export async function snowStatus(businessId: string, today = todayLocal()) {
  const day = toDbDate(today);
  const season = await db.season.findFirst({ where: { businessId, startsOn: { lte: day }, endsOn: { gte: day } } });
  const [storms, plans, periods] = await Promise.all([
    db.snowEvent.findMany({
      where: { businessId, OR: [{ status: { in: ["FORECAST", "ACTIVE"] } }, { createdAt: { gte: new Date(Date.now() - 7 * 86_400_000) } }] }, orderBy: { number: "desc" }, take: 10,
      include: { _count: { select: { visits: true } }, visits: { where: { state: "COMPLETED" }, select: { id: true } } },
    }),
    season ? db.job.count({ where: { businessId, kind: "SNOW_PLAN", seasonId: season.id, closedAt: null, planPausedAt: null } }) : 0,
    forecast(),
  ]);
  return {
    season: season && { name: season.name, triggerCm: season.defaultTriggerCm, activePlans: plans },
    storms: storms.map((s) => ({ id: s.id, number: s.number, name: s.name, status: s.status, cm: s.measuredCm ?? s.forecastCm, pushes: s.pushCount, visits: s._count.visits, done: s.visits.length, createdAt: s.createdAt })),
    forecast: periods && snowByDay(periods).filter((d) => d.day >= today).slice(0, 7),
  };
}

/** "It's snowing": a storm for today, started at this depth (the same as the Snow page's form; refused while a storm is going, unless `another`). */
export async function itsSnowing(user: Actor, cm: number, notes?: string, another = false) {
  const { ev, created } = await startNewStorm(user, { forecastCm: cm, notes: notes?.slice(0, 1000) }, cm, { another });
  return { id: ev.id, name: ev.name, created };
}
