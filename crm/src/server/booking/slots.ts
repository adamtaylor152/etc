// Online booking times: open start times anyone on the team can take (working hours, time off, their visits/tasks),
// and booking the on-site assessment for a quote request into one of them.
import { fmtMin, freeSlots, toMin, unavailable, weekday, type Busy, type TimeOffRow, type WorkHours } from "../availability";
import { addDays, dateOnly, fromLocalInput, prettyDate, todayLocal, toDbDate } from "../dates";
import { db } from "../db";
import { enqueue, kickOutbox } from "../email/outbox";
import { env } from "../env";
import { alertAssigned } from "../ops/assign-alerts";
import { clientName } from "../queries";
import { logActivity } from "../records";
import { loadAvailability } from "../schedule-data";
import { getSettings } from "../settings";
import { WINDOWS, windowHint, windowOf, type Win } from "../windows";

export const ASSESS_MIN = 60, LEAD_DAYS = 1, WINDOW_DAYS = 14;
type Av = { people: { id: string; hours: WorkHours }[]; timeOff: TimeOffRow[]; busy: Busy[] };

/** Who can take date/start for durationMin (first free person, in team order), or null. Unassigned timed items block everyone. */
export function whoIsFree(av: Av, date: string, start: number, durationMin = ASSESS_MIN) {
  for (const p of av.people) {
    if (unavailable(p.hours, av.timeOff, p.id, date, start, start + durationMin)) continue;
    const mine = av.busy.filter((b) => b.date === date && (b.userIds.includes(p.id) || !b.userIds.length));
    if (freeSlots(p.hours[String(weekday(date))], mine, durationMin, 1).includes(start)) return p.id;
  }
  return null;
}

/** First person and start time free for an assessment inside a window (30-min steps), or null. */
export function freeInWindow(av: Av, date: string, w: Pick<Win, "from" | "to">) {
  for (let t = toMin(w.from); t + ASSESS_MIN <= toMin(w.to); t += 30) {
    const userId = whoIsFree(av, date, t);
    if (userId) return { userId, start: t };
  }
  return null;
}

/** Open hourly start times per day (union across people). Pure. */
export function openTimes(av: Av, from: string, days: number, durationMin = ASSESS_MIN, wins: Win[] = WINDOWS) {
  const out: { date: string; windows: string[]; times: { start: number; label: string }[] }[] = [];
  for (let i = 0; i < days; i++) {
    const date = addDays(from, i);
    const set = new Set<number>();
    for (const p of av.people) {
      if (unavailable(p.hours, av.timeOff, p.id, date, null, null)) continue;
      const mine = av.busy.filter((b) => b.date === date && (b.userIds.includes(p.id) || !b.userIds.length));
      for (const t of freeSlots(p.hours[String(weekday(date))], mine, durationMin, 60)) set.add(t);
    }
    const windows = wins.filter((w) => freeInWindow(av, date, w)).map((w) => w.key);
    if (set.size || windows.length) out.push({ date, windows, times: [...set].sort((a, b) => a - b).map((start) => ({ start, label: fmtMin(start) })) });
  }
  return out;
}

export async function publicTimes(businessId: string) {
  const from = addDays(todayLocal(), LEAD_DAYS);
  return openTimes(await loadAvailability(businessId, from, addDays(from, WINDOW_DAYS)), from, WINDOW_DAYS, ASSESS_MIN, (await getSettings(db, businessId)).arrivalWindows);
}

/** Validates a requested window ({date, window}) or exact time ({date, start}) against live availability; null if it's gone. */
export async function claimSlot(businessId: string, slot: unknown) {
  const s = slot as { date?: unknown; start?: unknown; window?: unknown } | null;
  if (!s || typeof s.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s.date)) return null;
  const first = addDays(todayLocal(), LEAD_DAYS);
  if (s.date < first || s.date > addDays(first, WINDOW_DAYS)) return null;
  const av = await loadAvailability(businessId, s.date, s.date);
  const w = windowOf((await getSettings(db, businessId)).arrivalWindows, s.window);
  if (w) {
    const hit = freeInWindow(av, s.date, w);
    return hit ? { date: s.date, ...hit, window: { ...w, hint: windowHint(w) } } : null;
  }
  if (typeof s.start !== "number" || !Number.isInteger(s.start)) return null;
  const userId = whoIsFree(av, s.date, s.start);
  return userId ? { date: s.date, start: s.start, userId, window: null } : null;
}

/**
 * Open days/windows for moving an existing visit: the people already on it must be free (anyone, if nobody is assigned),
 * and the visit itself doesn't count as in the way. Same lead time and horizon as online booking.
 */
async function visitAvailability(businessId: string, visit: { id: string; assignees: { userId: string }[] }, from: string, to: string) {
  const av = await loadAvailability(businessId, from, to);
  const on = visit.assignees.map((a) => a.userId);
  return { ...av, people: on.length ? av.people.filter((p) => on.includes(p.id)) : av.people, busy: av.busy.filter((x) => x.id !== visit.id) };
}
export async function rescheduleTimes(businessId: string, visit: { id: string; assignees: { userId: string }[] }) {
  const from = addDays(todayLocal(), LEAD_DAYS), wins = (await getSettings(db, businessId)).arrivalWindows;
  return { windows: wins, days: openTimes(await visitAvailability(businessId, visit, from, addDays(from, WINDOW_DAYS)), from, WINDOW_DAYS, ASSESS_MIN, wins).filter((d) => d.windows.length) };
}
/** Re-checks a picked day + window against live availability; null if it's gone. */
export async function claimReschedule(businessId: string, visit: { id: string; assignees: { userId: string }[] }, date: string, windowKey: string) {
  const first = addDays(todayLocal(), LEAD_DAYS);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < first || date > addDays(first, WINDOW_DAYS)) return null;
  const w = windowOf((await getSettings(db, businessId)).arrivalWindows, windowKey);
  return w && freeInWindow(await visitAvailability(businessId, visit, date, date), date, w) ? w : null;
}

/** Open days and windows for a redo: anyone free will do (the same people first, when it's booked). */
export const redoTimes = (businessId: string) => rescheduleTimes(businessId, { id: "", assignees: [] });
/** Re-checks a picked redo time against live availability: who takes it (the same person if they're free), or null if it's gone. */
export async function claimRedoSlot(businessId: string, prefer: string[], date: string, windowKey: string) {
  const first = addDays(todayLocal(), LEAD_DAYS);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < first || date > addDays(first, WINDOW_DAYS)) return null;
  const w = windowOf((await getSettings(db, businessId)).arrivalWindows, windowKey);
  if (!w) return null;
  const av = await loadAvailability(businessId, date, date);
  const hit = freeInWindow({ ...av, people: av.people.filter((p) => prefer.includes(p.id)) }, date, w) ?? freeInWindow(av, date, w);
  return hit ? { w, userId: hit.userId } : null;
}

type MovableVisit = {
  id: string; businessId: string; jobId: string; scheduledDate: Date | null; recurrenceDate: Date | null; assignees: { userId: string }[];
  job: { title: string; clientId: string; client: { firstName: string; lastName: string; companyName?: string | null; email: string; emailBouncedAt: Date | null } };
};
/** The client moves their own visit to a claimed day + window (reminder link or phone assistant): owner notice, client email, crew alert. */
export async function clientMovesVisit(v: MovableVisit, date: string, w: Win, via: "link" | "phone") {
  await db.$transaction(async (tx) => {
    await tx.visit.update({
      where: { id: v.id },
      data: { scheduledDate: toDbDate(date), startAt: fromLocalInput(`${date}T${w.from}`), endAt: fromLocalInput(`${date}T${w.to}`), anytime: false, confirmedAt: new Date(), rescheduleRequest: null, rescheduleRequestedAt: null, ...(v.recurrenceDate ? { detachedFromRecurrence: true } : {}) },
    });
    await logActivity(tx, { businessId: v.businessId, type: "visit.rescheduled_by_client", entityType: "Visit", entityId: v.id, actorType: "CLIENT", actorClientId: v.job.clientId, clientId: v.job.clientId, jobId: v.jobId, data: { from: dateOnly(v.scheduledDate), date, window: w.label, via } });
    const body = `${v.job.title}: moved from ${prettyDate(dateOnly(v.scheduledDate))} to ${prettyDate(date)}, ${w.label} (${windowHint(w)})${via === "phone" ? ", by phone with the assistant" : ""}.`;
    for (const to of env.ownerEmails) await enqueue(tx, { businessId: v.businessId, template: "owner.notice", to, priority: 2, props: { title: `${clientName(v.job.client)} moved their visit`, body, path: `/visits/${v.id}` } });
    if (!v.job.client.emailBouncedAt) await enqueue(tx, { businessId: v.businessId, template: "visit.scheduled", to: v.job.client.email, replyTo: env.helpEmail, priority: 4, props: { visitId: v.id }, dedupeKey: `visit:${v.id}:scheduled:${date}:client`, clientId: v.job.clientId, entityType: "Visit", entityId: v.id });
    await alertAssigned(tx, v.businessId, null, v.assignees.map((x) => x.userId), date); // tell the crew their day changed
  });
  kickOutbox();
}

/** What the client is told: "Monday, November 30, Early (6–11 a.m.)" or "... at 10:00 a.m.". */
export function slotText(slot: { date: string; start: number; window: { label: string; hint: string } | null }) {
  const day = new Date(`${slot.date}T12:00:00Z`).toLocaleDateString("en-CA", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
  return slot.window ? `${day}, ${slot.window.label} (${slot.window.hint})` : `${day} at ${fmtMin(slot.start)}`;
}

/** Puts the assessment on the request and on that person's day (as a task, like a hand-made request). */
export async function bookAssessment(businessId: string, requestId: string, slot: { date: string; start: number; userId: string; window: { label: string; hint: string } | null }) {
  const hm = `${String(Math.floor(slot.start / 60)).padStart(2, "0")}:${String(slot.start % 60).padStart(2, "0")}`;
  const at = fromLocalInput(`${slot.date}T${hm}`)!;
  await db.$transaction(async (tx) => {
    const r = await tx.request.update({ where: { id: requestId }, data: { assessmentAt: at, status: "ASSESSMENT_SCHEDULED" } });
    await tx.task.create({
      data: {
        businessId, title: `Assessment: request #${r.number}`, requestId: r.id, clientId: r.clientId, propertyId: r.propertyId, date: toDbDate(slot.date),
        allDay: false, startAt: at, endAt: new Date(at.getTime() + ASSESS_MIN * 60_000),
        instructions: `Booked online${slot.window ? ` for the ${slot.window.label} window (${slot.window.hint}); told the client that window` : ""}. Request #${r.number}: ${r.title}`, assignees: { create: [{ userId: slot.userId }] },
      },
    });
    await logActivity(tx, { businessId, type: "request.assessment_booked", entityType: "Request", entityId: r.id, clientId: r.clientId, data: { at: at.toISOString() } });
  });
  return at;
}
