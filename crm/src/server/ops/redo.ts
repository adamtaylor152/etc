// Free redos: the client wasn't happy with a visit, so we come back. They pick the time (client page or the assistant);
// staff can book one too. Never charged: chargesForVisit returns nothing for a redo, whatever the job bills.
import type { Prisma } from "@/generated/prisma/client";
import { claimRedoSlot } from "../booking/slots";
import { dateOnly, fromLocalInput, prettyDate, todayLocal, toDbDate } from "../dates";
import { db } from "../db";
import { enqueue, kickOutbox } from "../email/outbox";
import { env } from "../env";
import { clientName } from "../queries";
import { logActivity } from "../records";
import { getSettings } from "../settings";
import { TransitionError } from "../status/visit";
import { windowHint } from "../windows";
import { alertAssigned } from "./assign-alerts";
import { autoInsert } from "./auto-insert";

/** A redo that is booked and not done yet. */
export const OPEN_REDO = ["SCHEDULED", "EN_ROUTE", "IN_PROGRESS"];
/** How long after a visit is done its client can book a redo themselves. Staff can any time, with a warning. */
export const REDO_HOURS = 24;
const HOUR = 3_600_000;

const include = { job: { include: { client: true } }, property: true, assignees: true, redos: { where: { state: { not: "CANCELLED" as const } }, orderBy: { createdAt: "desc" as const } } } satisfies Prisma.VisitInclude;
export type RedoVisit = Prisma.VisitGetPayload<{ include: typeof include }>;
export const loadForRedo = (where: Prisma.VisitWhereInput) => db.visit.findFirst({ where, include });

type Facts = { state: string; completedAt: Date | null; isRedo: boolean; redos: { state: string }[]; job: { kind: string; closedAt: Date | null } };
export const pastWindow = (v: Pick<Facts, "completedAt">, now = new Date()) => !v.completedAt || now.getTime() - v.completedAt.getTime() > REDO_HOURS * HOUR;

/** Why this visit can't have a redo (null = it can). `client`: booking it themselves, so only within the window and only once. Pure, unit-tested. */
export function redoRefusal(v: Facts, by: "client" | "staff", now = new Date()): string | null {
  if (v.state !== "COMPLETED") return "Only a visit that's done can be redone";
  if (v.redos.some((r) => OPEN_REDO.includes(r.state))) return "A redo is already booked for this visit";
  // Reopening one of these would start its storms, repeats and invoices again.
  if (v.job.closedAt && v.job.kind !== "ONE_OFF") return "This plan has ended, so it can't be redone online";
  if (by === "staff") return null;
  if (v.isRedo || v.redos.length) return "This has already been redone once";
  return pastWindow(v, now) ? `Redos can be booked up to ${REDO_HOURS} hours after the visit` : null;
}

export type RedoInput = {
  businessId: string; visitId: string; reason: string;
  /** Client: their open day + arrival window. Staff: a day, or none. No date = we'll be in touch with a time. */
  date?: string | null; window?: string | null;
} & ({ by: "client"; clientId: string; via: "web" | "assistant" } | { by: "staff"; userId: string; confirmLate: boolean });

/** Book the redo. Everything is checked again here, under a lock, whoever asks. */
export async function bookRedo(i: RedoInput) {
  const reason = i.reason.trim().slice(0, 1000), client = i.by === "client";
  if (reason.length < 3) throw new TransitionError("Tell us what wasn't right");
  const settings = await getSettings(db, i.businessId);
  if (client && !settings.clientRedo) throw new TransitionError("Redos can't be booked online right now");
  const made = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`redo:${i.businessId}`}))`; // two bookings can't take one opening, or make two redos
    const v = await tx.visit.findFirst({ where: { id: i.visitId, businessId: i.businessId, ...(client ? { job: { clientId: i.clientId } } : {}) }, include });
    if (!v) throw new TransitionError("Visit not found");
    const no = redoRefusal(v, i.by);
    if (no) throw new TransitionError(no);
    if (i.by === "staff" && pastWindow(v) && !i.confirmLate) throw new TransitionError(`This visit was done more than ${REDO_HOURS} hours ago. Confirm you want to redo it anyway.`);
    if (i.date && !/^\d{4}-\d{2}-\d{2}$/.test(i.date)) throw new TransitionError("Pick a day");
    if (i.by === "staff" && i.date && i.date < todayLocal()) throw new TransitionError("That day is in the past");
    const slot = client && i.date ? await claimRedoSlot(i.businessId, v.assignees.map((a) => a.userId), i.date, i.window ?? "") : null;
    if (client && i.date && !slot) throw new TransitionError("That time just filled up. Please pick another.");
    const people = slot ? [slot.userId] : v.assignees.map((a) => a.userId);
    const reopen = !!v.job.closedAt;
    if (reopen) await tx.job.update({ where: { id: v.jobId }, data: { closedAt: null } });
    const redo = await tx.visit.create({
      data: {
        // No storm: a redo stays put when the storm it came from finishes, is cancelled or re-measured.
        businessId: i.businessId, jobId: v.jobId, propertyId: v.propertyId, source: "MANUAL", isReturn: true, isRedo: true, redoOfId: v.id, redoReason: reason, redoReopenedJob: reopen,
        instructions: `Free redo. What wasn't right: ${reason}`,
        ...(i.date ? { scheduledDate: toDbDate(i.date) } : {}),
        ...(slot ? { startAt: fromLocalInput(`${i.date}T${slot.w.from}`), endAt: fromLocalInput(`${i.date}T${slot.w.to}`), anytime: false, confirmedAt: new Date() } : { anytime: true }),
        assignees: { create: people.map((userId) => ({ userId })) },
      },
    });
    await logActivity(tx, {
      businessId: i.businessId, type: "visit.redo_booked", entityType: "Visit", entityId: redo.id, clientId: v.job.clientId, jobId: v.jobId,
      ...(i.by === "client" ? { actorType: "CLIENT" as const, actorClientId: i.clientId } : { actorType: "USER" as const, actorUserId: i.userId }),
      data: { from: v.id, date: i.date ?? null, via: i.by === "client" ? i.via : "staff", late: pastWindow(v) },
    });
    const when = slot ? `${prettyDate(i.date!)}, ${slot.w.label} (${windowHint(slot.w)})` : i.date ? prettyDate(i.date) : null;
    const c = v.job.client;
    if (i.by === "client") for (const to of env.ownerEmails) await enqueue(tx, {
      businessId: i.businessId, template: "owner.notice", to, priority: 2, dedupeKey: `redo:${redo.id}:${to}`,
      props: { title: `${clientName(c)} wants ${when ? "a redo" : "a redo: needs a time"}`, body: `${v.job.kind === "SNOW_PLAN" ? "Snow clearing" : v.job.title} on ${prettyDate(dateOnly(v.scheduledDate))}, ${v.property.formatted.split(",")[0]}. What wasn't right: ${reason}\n\n${when ? `Booked for ${when}` : "None of the open times worked, so it needs one"}, at no charge${i.via === "assistant" ? ", with the assistant" : ""}.`, path: `/visits/${redo.id}` },
    });
    if (i.date && c.email && !c.emailBouncedAt) await enqueue(tx, { businessId: i.businessId, template: "visit.scheduled", to: c.email, replyTo: env.helpEmail, priority: 4, props: { visitId: redo.id }, dedupeKey: `visit:${redo.id}:scheduled:${i.date}:client`, clientId: c.id, entityType: "Visit", entityId: redo.id });
    await alertAssigned(tx, i.businessId, i.by === "staff" ? i.userId : null, people, i.date);
    return { redo, when };
  });
  if (i.date === todayLocal()) await autoInsert(i.businessId, made.redo.jobId, made.redo.id); // nobody on it yet: onto a route that's out
  kickOutbox();
  return made;
}
