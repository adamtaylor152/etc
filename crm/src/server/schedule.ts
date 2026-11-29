// Everything on the calendar: visits, tasks, events and request assessments, coloured by person (or by type).
import { addDays, dateOnly, todayLocal, toDbDate } from "./dates";
import { db } from "./db";
import { clientName } from "./queries";
import { conflicts } from "./availability";
import { loadAvailability } from "./schedule-data";

export type Person = { id: string; name: string; color: string };
export type CalItem = {
  id: string; kind: "visit" | "task" | "event" | "assessment"; title: string; sub: string; start: string; end?: string; allDay: boolean;
  color: string; done: boolean; late: boolean; editable: boolean; href: string; people: Person[]; snow?: boolean;
  warnings?: string[]; confirmed?: boolean; rescheduleAsked?: boolean;
};
/** Nobody's work, on the calendar and on the team board. */
export const UNASSIGNED = "#94a3b8";
// Used when nobody is assigned: the calendar's key names each one.
export const KIND_COLOR = { visit: UNASSIGNED, task: "#173f5e", event: "#b8991f", assessment: "#b36109" } as const;

export const personName = (u: { name: string | null; email: string }) => u.name || u.email.split("@")[0];
/** Whoever a piece of work is given to. Someone who has left doesn't count, unless it is their own page asking (`keep`). */
const people = (list: { user: { id: string; name: string | null; email: string; color: string; active: boolean } }[], keep?: string) => list.filter(({ user: u }) => u.active || u.id === keep).map(({ user: u }) => ({ id: u.id, name: personName(u), color: u.color }));

/** A request's assessment is a task named after the request; on screen it is named after the client. */
export const isAssessment = (title: string) => /^Assessment: request #\d+$/.test(title);
export const taskLabel = (title: string, client?: string) => (isAssessment(title) && client ? `Assessment · ${client}` : title);
export async function team(businessId: string): Promise<Person[]> {
  const users = await db.user.findMany({ where: { businessId, active: true }, orderBy: { createdAt: "asc" } });
  return users.map((u) => ({ id: u.id, name: personName(u), color: u.color }));
}

export async function calendarItems(businessId: string, from = addDays(todayLocal(), -62), to = addDays(todayLocal(), 120), keep?: string) {
  const today = todayLocal();
  const range = { gte: toDbDate(from), lte: toDbDate(to) };
  const [visits, tasks, requests] = await Promise.all([
    db.visit.findMany({
      where: { businessId, state: { not: "CANCELLED" }, job: { closedAt: null }, OR: [{ scheduledDate: null, state: "SCHEDULED" }, { scheduledDate: range }] },
      include: { job: { include: { client: true } }, property: true, assignees: { include: { user: true } } },
    }),
    db.task.findMany({ where: { businessId, OR: [{ date: null, completedAt: null }, { date: range }] }, include: { assignees: { include: { user: true } } } }),
    db.request.findMany({ where: { businessId, assessmentAt: { gte: new Date(`${from}T00:00:00Z`), lte: new Date(`${to}T23:59:59Z`) }, status: { not: "ARCHIVED" } }, include: { client: true, property: true } }),
  ]);
  const clientIds = [...new Set(tasks.map((t) => t.clientId).filter((x): x is string => !!x))];
  const clients = new Map((clientIds.length ? await db.client.findMany({ where: { id: { in: clientIds } } }) : []).map((c) => [c.id, clientName(c)]));
  const items: CalItem[] = [];
  const unscheduled: CalItem[] = [];
  for (const v of visits) {
    const p = people(v.assignees, keep);
    const d = dateOnly(v.scheduledDate);
    const done = v.state === "COMPLETED" || v.state === "SKIPPED";
    const it: CalItem = {
      id: v.id, kind: "visit", title: `${clientName(v.job.client)} · ${v.job.kind === "SNOW_PLAN" ? "Snow" : v.job.title}`, sub: v.property.formatted.split(",")[0],
      start: v.startAt && !v.anytime ? v.startAt.toISOString() : d ?? "", end: v.endAt && !v.anytime ? v.endAt.toISOString() : undefined, allDay: v.anytime || !v.startAt,
      color: p[0]?.color ?? KIND_COLOR.visit, done, late: !!d && d < today && v.state === "SCHEDULED", editable: v.state === "SCHEDULED" && !v.snowEventId,
      href: `/visits/${v.id}`, people: p, snow: !!v.snowEventId, confirmed: !!v.confirmedAt, rescheduleAsked: !!v.rescheduleRequestedAt,
    };
    (d ? items : unscheduled).push(it);
  }
  const going = new Set<string>(); // assessments someone has as a task: that block stands for both
  for (const t of tasks) {
    if (isAssessment(t.title)) going.add(t.title);
    const p = people(t.assignees, keep);
    const d = dateOnly(t.date);
    const it: CalItem = {
      id: t.id, kind: t.kind === "EVENT" ? "event" : "task", title: taskLabel(t.title, t.clientId ? clients.get(t.clientId) : undefined), sub: t.clientId ? clients.get(t.clientId) ?? "" : t.kind === "EVENT" ? "Event" : "Task",
      start: !t.allDay && t.startAt ? t.startAt.toISOString() : d ?? "", end: !t.allDay && t.endAt ? t.endAt.toISOString() : undefined, allDay: t.allDay || !t.startAt,
      color: p[0]?.color ?? KIND_COLOR[t.kind === "EVENT" ? "event" : "task"], done: !!t.completedAt, late: !!d && d < today && !t.completedAt, editable: true,
      href: `/tasks/${t.id}`, people: p,
    };
    (d ? items : unscheduled).push(it);
  }
  for (const r of requests) {
    if (going.has(`Assessment: request #${r.number}`)) continue;
    items.push({
      id: r.id, kind: "assessment", title: `Assessment · ${clientName(r.client)}`, sub: r.property?.formatted.split(",")[0] ?? "", start: r.assessmentAt!.toISOString(),
      allDay: false, color: KIND_COLOR.assessment, done: r.status === "CONVERTED", late: false, editable: false, href: `/requests/${r.id}`, people: [],
    });
  }
  // Conflict warnings (double-booked, day off, time off, outside hours) for upcoming, not-done items.
  const av = await loadAvailability(businessId, today, to);
  for (const it of items) {
    if (it.done || it.kind === "assessment") continue;
    const b = av.busy.find((x) => x.id === it.id);
    if (b && b.date >= today) it.warnings = conflicts(b, av.busy, av.people, av.timeOff).filter((w) => !(it.snow && w.endsWith("(their day off)"))); // a storm is worked on days off
  }
  return { items, unscheduled };
}
