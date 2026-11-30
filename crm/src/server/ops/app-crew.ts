// The phone app's crew screens: one stop's checklist and signature, and the person's own week of time. Same rules as
// the crew web pages (src/app/(crew)/stop/[id], /time): only a visit on their own route, and never a price or cost.
import { tipsByPerson } from "./tips";
import { addDays, localDayStart, mondayOf, todayLocal, TZ } from "@/server/dates";
import { db } from "@/server/db";
import { saveAnswers, visitChecklist, type Answers, type ChecklistItem } from "@/server/ops/checklists";
import { myPace } from "@/server/ops/profit";
import { saveSignature, STATEMENTS } from "@/server/ops/signatures";
import { clientName } from "@/server/queries";
import { crewFieldsFor, visitScope } from "@/server/runner";
import { clockTotals, isGeneral } from "@/server/status/clock";
import { TransitionError } from "@/server/status/visit";

type Who = { id: string; businessId: string; role: string };
const OPEN = ["SCHEDULED", "EN_ROUTE", "IN_PROGRESS"];

const myVisit = (user: Who, visitId: string) =>
  db.visit.findFirst({ where: { id: visitId, businessId: user.businessId, ...visitScope(user) }, include: { job: { include: { client: true } }, property: true } });

/** What the stop screen needs beyond the route list: notes, the checklist with answers, and the signature. Null if not theirs. */
export async function stopDetail(user: Who, visitId: string) {
  const v = await myVisit(user, visitId);
  if (!v) return null;
  const open = OPEN.includes(v.state);
  const [crew] = await crewFieldsFor(v.businessId, [{ clientId: v.job.clientId, property: v.property }]); // only "Show to crew" fields
  // An open stop makes its checklist on first look (as the web page does); a closed one only shows one it already has.
  const vc = open ? await visitChecklist(v.businessId, v.id) : await db.visitChecklist.findUnique({ where: { visitId: v.id } });
  const signed = await db.signature.findFirst({ where: { visitId: v.id, kind: "VISIT" }, orderBy: { signedAt: "desc" } });
  const photos = await db.attachment.count({ where: { visitId: v.id, deletedAt: null, kind: { in: ["BEFORE", "AFTER"] } } });
  return {
    visitId: v.id, state: v.state, open, client: clientName(v.job.client),
    notes: [v.instructions ?? v.job.instructions, ...crew].filter(Boolean).join("\n") || null,
    photos,
    checklist: vc ? { name: vc.templateName, items: vc.items as ChecklistItem[], answers: (vc.answers ?? {}) as Answers, done: !!vc.completedAt } : null,
    signature: v.job.requireSignature || signed
      ? { required: v.job.requireSignature, statement: STATEMENTS.VISIT, signedBy: signed?.signerName ?? null, signedAt: signed?.signedAt ?? null, suggestedName: clientName(v.job.client) }
      : null,
  };
}

const assertOpen = (state: string) => { if (!OPEN.includes(state)) throw new TransitionError("This visit is already finished"); };

/** Save checklist answers on the caller's own open visit. */
export async function stopChecklist(user: Who, visitId: string, answers: Answers) {
  const v = await myVisit(user, visitId);
  if (!v) throw new TransitionError("Visit not found");
  assertOpen(v.state);
  await saveAnswers(user, v.id, answers);
}

/** The client signs on the crew member's phone. */
export async function stopSignature(user: Who, visitId: string, input: { name: string; dataUrl: string; ip: string | null; userAgent: string | null }) {
  const v = await myVisit(user, visitId);
  if (!v) throw new TransitionError("Visit not found");
  assertOpen(v.state);
  await saveSignature({
    businessId: user.businessId, kind: "VISIT", visitId: v.id, clientId: v.job.clientId, dataUrl: input.dataUrl, signerName: input.name,
    ip: input.ip, userAgent: input.userAgent, inPerson: true, actorUserId: user.id,
  });
}

const local = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: TZ });

/** The caller's own week (Monday to Sunday): each day's entries and minutes, totals, and what's running now. No costs. */
export async function myWeek(user: { id: string; businessId: string }, week?: string | null, now = new Date()) {
  const monday = mondayOf(week && /^\d{4}-\d{2}-\d{2}$/.test(week) ? week : todayLocal());
  const mine = { businessId: user.businessId, userId: user.id };
  const [entries, running] = await Promise.all([
    db.timeEntry.findMany({ where: { ...mine, startedAt: { gte: localDayStart(monday), lt: localDayStart(addDays(monday, 7)) } }, orderBy: { startedAt: "asc" } }),
    db.timeEntry.findFirst({ where: { ...mine, endedAt: null } }),
  ]);
  const jobIds = [...new Set(entries.map((e) => e.jobId).filter((x): x is string => !!x))];
  const jobs = new Map((jobIds.length ? await db.job.findMany({ where: { id: { in: jobIds }, businessId: user.businessId }, select: { id: true, kind: true, title: true, property: { select: { formatted: true } } } }) : [])
    .map((j) => [j.id, `${j.kind === "SNOW_PLAN" ? "Snow" : j.title} · ${j.property.formatted.split(",")[0]}`]));
  const minutes = (e: { minutes: number | null; startedAt: Date }) => e.minutes ?? Math.max(0, Math.round((now.getTime() - e.startedAt.getTime()) / 60_000));
  const days = Array.from({ length: 7 }, (_, i) => addDays(monday, i)).map((date) => {
    const list = entries.filter((e) => local(e.startedAt) === date);
    return {
      date, minutes: list.reduce((n, e) => n + minutes(e), 0),
      entries: list.map((e) => ({ id: e.id, startedAt: e.startedAt, endedAt: e.endedAt, minutes: minutes(e), what: isGeneral(e) ? "Day clock" : e.jobId ? jobs.get(e.jobId) ?? "Visit" : "Visit", approved: !!e.approvedAt })),
    };
  });
  const t = clockTotals(entries, now);
  return {
    monday, prev: addDays(monday, -7), next: addDays(monday, 7), days,
    tipCents: (await tipsByPerson(user.businessId, monday, addDays(monday, 6), user.id)).get(user.id) ?? 0, // their share of tips that came in this week
    totals: { minutes: t.total, visitMinutes: t.job, approvedMinutes: clockTotals(entries.filter((e) => e.approvedAt), now).total },
    pace: await myPace(user, monday), // their own stops this week against the usual time for them, in words: as on the /time page
    running: running ? { since: running.startedAt, onVisit: !isGeneral(running) } : null,
  };
}
