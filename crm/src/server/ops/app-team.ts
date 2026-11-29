// The phone app's team screens (owners): time sheets a week at a time and expenses a month at a time, shaped as the
// web's /timesheets and /expenses pages show them. Read models only; every change goes through ops/costing.ts.
import { tipsByPerson } from "./tips";
import { addDays, dateOnly, mondayOf, todayLocal, toDbDate } from "../dates";
import { db } from "../db";
import { signedMediaPath } from "../media";
import { clientName } from "../queries";
import { personName, team } from "../schedule";
import { EXPENSE_CATEGORIES } from "./costing";

const local = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "America/Edmonton" });
const isDay = (s: string | null | undefined): s is string => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);
const isMonth = (s: string | null | undefined): s is string => !!s && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);

/**
 * One Monday-to-Sunday week of everyone's time (the week `week` falls in; this week by default): per person, minutes per
 * day, approved and not yet; and every entry by day. A running clock counts its minutes so far, as on the web.
 */
export async function timesheetWeek(businessId: string, week?: string | null, now = new Date()) {
  const today = todayLocal(now);
  const monday = mondayOf(isDay(week) ? week : today);
  const days = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  const [entries, people] = await Promise.all([
    db.timeEntry.findMany({
      where: { businessId, startedAt: { gte: new Date(`${addDays(monday, -1)}T00:00:00Z`), lt: new Date(`${addDays(monday, 8)}T00:00:00Z`) } },
      include: { user: true }, orderBy: { startedAt: "asc" },
    }),
    team(businessId),
  ]);
  const tips = await tipsByPerson(businessId, monday, days[6]);
  const inWeek = entries.filter((e) => days.includes(local(e.startedAt)));
  const jobIds = [...new Set(inWeek.map((e) => e.jobId).filter((x): x is string => !!x))];
  const jobs = new Map((jobIds.length ? await db.job.findMany({ where: { id: { in: jobIds }, businessId }, include: { client: true } }) : []).map((j) => [j.id, `#${j.number} ${clientName(j.client)}`]));
  const mins = (e: (typeof inWeek)[number]) => e.minutes ?? Math.max(0, Math.round((now.getTime() - e.startedAt.getTime()) / 60_000));
  const sum = (list: typeof inWeek) => list.reduce((n, e) => n + mins(e), 0);
  // Someone no longer active who still has time this week stays on the sheet.
  const listed = new Set(people.map((p) => p.id));
  const extra = [...new Map(inWeek.filter((e) => !listed.has(e.userId)).map((e) => [e.userId, { id: e.userId, name: personName(e.user), color: e.user.color }])).values()];
  const shaped = inWeek.map((e) => ({
    id: e.id, userId: e.userId, person: personName(e.user), date: local(e.startedAt), startedAt: e.startedAt, endedAt: e.endedAt,
    minutes: mins(e), running: !e.endedAt, approved: !!e.approvedAt, note: e.note,
    job: e.jobId ? jobs.get(e.jobId) ?? "A job" : null, jobId: e.jobId, visitId: e.visitId,
  }));
  return {
    monday, sunday: days[6], today, thisWeek: days.includes(today), prev: addDays(monday, -7), next: addDays(monday, 7),
    totalMinutes: sum(inWeek), approvedMinutes: sum(inWeek.filter((e) => e.approvedAt)), running: inWeek.filter((e) => !e.endedAt).length,
    people: [...people, ...extra].map((p) => {
      const mine = inWeek.filter((e) => e.userId === p.id);
      const approved = sum(mine.filter((e) => e.approvedAt));
      return {
        id: p.id, name: p.name, color: p.color,
        days: days.map((d) => ({ date: d, minutes: sum(mine.filter((e) => local(e.startedAt) === d)) })),
        tipCents: tips.get(p.id) ?? 0, totalMinutes: sum(mine), approvedMinutes: approved, openMinutes: sum(mine) - approved,
        canApprove: mine.some((e) => e.endedAt && !e.approvedAt), canUnapprove: approved > 0, running: mine.some((e) => !e.endedAt),
      };
    }),
    days: days.filter((d) => shaped.some((e) => e.date === d)).map((d) => {
      const list = shaped.filter((e) => e.date === d);
      return { date: d, minutes: list.reduce((n, e) => n + e.minutes, 0), entries: list };
    }),
  };
}

/** One month of expenses (this month by default), newest first, optionally one category; with the totals the web shows. */
export async function expenseMonth(businessId: string, opts: { month?: string | null; category?: string | null } = {}) {
  const month = isMonth(opts.month) ? opts.month : todayLocal().slice(0, 7);
  const category = opts.category && EXPENSE_CATEGORIES.includes(opts.category) ? opts.category : null;
  const [y, m] = month.split("-").map(Number);
  const next = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, "0")}`;
  const prev = `${m === 1 ? y - 1 : y}-${String(m === 1 ? 12 : m - 1).padStart(2, "0")}`;
  const rows = await db.expense.findMany({
    where: { businessId, date: { gte: toDbDate(`${month}-01`), lt: toDbDate(`${next}-01`) }, ...(category ? { category } : {}) },
    orderBy: [{ date: "desc" }, { createdAt: "desc" }],
  });
  const jobIds = [...new Set(rows.map((r) => r.jobId).filter((x): x is string => !!x))];
  const attIds = rows.map((r) => r.attachmentId).filter((x): x is string => !!x);
  const [jobs, atts] = await Promise.all([
    jobIds.length ? db.job.findMany({ where: { id: { in: jobIds }, businessId }, select: { id: true, number: true, title: true } }) : [],
    attIds.length ? db.attachment.findMany({ where: { id: { in: attIds }, businessId, deletedAt: null }, select: { id: true, mediaType: true } }) : [],
  ]);
  const jobName = new Map(jobs.map((j) => [j.id, `#${j.number} ${j.title}`]));
  const media = new Map(atts.map((a) => [a.id, a.mediaType]));
  return {
    month, prev, next, category, categories: EXPENSE_CATEGORIES,
    totalCents: rows.reduce((n, r) => n + r.amountCents, 0), gstCents: rows.reduce((n, r) => n + r.gstCents, 0),
    expenses: rows.map((r) => {
      const kind = r.attachmentId ? media.get(r.attachmentId) : undefined;
      return {
        id: r.id, date: dateOnly(r.date), category: r.category, description: r.description, vendor: r.vendor,
        amountCents: r.amountCents, gstCents: r.gstCents, jobId: r.jobId, job: r.jobId ? jobName.get(r.jobId) ?? null : null,
        // A short-lived signed link, so the phone can open the receipt without a browser session.
        receiptUrl: r.attachmentId && kind ? signedMediaPath(r.attachmentId, kind === "IMAGE" ? "lg" : "file", 1) : null,
      };
    }),
  };
}

/** What the add-an-expense form picks from: the categories and the open jobs, newest first. */
export async function expenseForm(businessId: string) {
  const jobs = await db.job.findMany({
    where: { businessId, closedAt: null }, orderBy: { number: "desc" }, take: 100,
    select: { id: true, number: true, title: true, client: { select: { firstName: true, lastName: true, companyName: true } } },
  });
  return { categories: EXPENSE_CATEGORIES, today: todayLocal(), jobs: jobs.map((j) => ({ id: j.id, number: j.number, title: j.title, client: clientName(j.client) })) };
}
