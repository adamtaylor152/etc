// Job screen › Client messages: send one of a job's emails again, or text a link that opens the same email as a web page.
import type { Prisma } from "@/generated/prisma/client";
import { dateOnly, todayLocal } from "../dates";
import { db, type Db } from "../db";
import { enqueue, enqueueSms, kickOutbox, renderMessage } from "../email/outbox";
import { JOB_MESSAGES, type JobMessageKind } from "../email/sms-templates";
import { EMAIL_META } from "../email/wording";
import { env } from "../env";
import { smsEnabled } from "../sms";
import { messageStands, skipNotice, TransitionError } from "../status/visit";
import { peekToken } from "../tokens";
import { logActivity } from "../records";
import { visitInvoice } from "./visit-invoice";

type Actor = { id: string; businessId: string };
type V = { state: string; scheduledDate: Date | null; snowEventId: string | null; skipReason: string | null; skippedAt: Date | null };

/** The messages that are true of a visit now: nobody is told "on our way" about a visit that's over. Pure, unit-tested. */
export function messagesFor(v: V, plan: boolean, today = todayLocal()): JobMessageKind[] {
  const day = dateOnly(v.scheduledDate);
  if (v.state === "COMPLETED") return ["visit.done"];
  if (v.state === "EN_ROUTE") return ["visit.on_my_way"];
  if (v.state === "SKIPPED") return skipNotice(v.skipReason) && v.skippedAt && todayLocal(v.skippedAt) === today ? ["visit.skipped"] : []; // it says "today"
  if (v.state !== "SCHEDULED" || !day || day < today) return [];
  if (v.snowEventId) return day === today ? ["storm.heads_up"] : [];
  return plan ? [] : ["visit.scheduled", "visit.reminder"];
}

/** The confirmation is made from what was booked, which only the first one's row has. */
const confirmationOf = (tx: Db, businessId: string, requestId: string) =>
  tx.emailMessage.findFirst({ where: { businessId, template: "booking.confirmation", entityType: "Request", entityId: requestId }, orderBy: { createdAt: "asc" }, select: { props: true } });

/** What a job can send now, and when each last went. Grouped by visit: the confirmation, what's coming, then what's done, newest first. */
export async function jobMessages(businessId: string, jobId: string) {
  const job = await db.job.findFirstOrThrow({ where: { id: jobId, businessId }, include: { visits: { orderBy: [{ scheduledDate: "desc" }, { createdAt: "desc" }] } } });
  const plan = job.kind === "SNOW_PLAN", open = (v: { state: string }) => v.state === "SCHEDULED" || v.state === "EN_ROUTE";
  const visits = [...job.visits.filter(open).reverse(), ...job.visits.filter((v) => !open(v))];
  const rows = [
    ...(job.requestId && await confirmationOf(db, businessId, job.requestId) ? [{ kind: "booking.confirmation" as JobMessageKind, ref: job.requestId, visitId: "", day: null as string | null, open: true }] : []),
    ...visits.flatMap((v) => messagesFor(v, plan).map((kind) => ({ kind, ref: v.id, visitId: v.id, day: dateOnly(v.scheduledDate), open: open(v) }))),
  ];
  const sent = await db.emailMessage.findMany({
    where: { businessId, entityId: { in: [...new Set(rows.map((r) => r.ref))] }, template: { in: [...JOB_MESSAGES, "sms.email_link"] } },
    orderBy: { createdAt: "desc" }, select: { template: true, entityId: true, props: true, status: true, sentAt: true },
  });
  const last = (r: (typeof rows)[number]) => ({
    email: sent.find((m) => m.entityId === r.ref && m.template === r.kind),
    text: sent.find((m) => m.entityId === r.ref && m.template === "sms.email_link" && (m.props as { kind?: string }).kind === r.kind),
  });
  return rows.map((r) => ({ ...r, label: EMAIL_META[r.kind].label, ...last(r) }));
}

export async function sendJobMessage(user: Actor, i: { jobId: string; kind: JobMessageKind; visitId?: string; via: "EMAIL" | "SMS" }) {
  const businessId = user.businessId;
  await db.$transaction(async (tx) => {
    const job = await tx.job.findFirst({ where: { id: i.jobId, businessId }, include: { client: true, visits: { where: { id: i.visitId || "none" } } } });
    if (!job) throw new TransitionError("That job is gone");
    const c = job.client, v = job.visits[0], booking = i.kind === "booking.confirmation";
    const first = booking && job.requestId ? await confirmationOf(tx, businessId, job.requestId) : null;
    if (booking ? !first : !v || !messagesFor(v, job.kind === "SNOW_PLAN").includes(i.kind)) throw new TransitionError("That message no longer fits this visit. Check where the visit is at and try again.");
    const ref = booking ? { entityType: "Request", entityId: job.requestId! } : { entityType: "Visit", entityId: v.id };

    // A double click, even one either side of the minute in the key. A corrected address or number is a new recipient.
    const to = (i.via === "SMS" ? c.phone : c.email)?.trim() ?? "";
    // Read from the history, which also has the sends that let a waiting email go. One at a time, so two at once can't both find nothing.
    const key = `resend:${i.via}:${i.kind}:${ref.entityId}:${to}:`, reason = `${EMAIL_META[i.kind].label}, ${i.via === "SMS" ? "link by text" : "by email"}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
    if (await tx.activityEvent.count({ where: { businessId, type: "message.resent", entityId: ref.entityId, at: { gte: new Date(Date.now() - 60_000) }, AND: [{ data: { path: ["reason"], equals: reason } }, { data: { path: ["to"], equals: to } }] } })) return;
    const dedupeKey = key + Date.now();

    if (i.via === "SMS") {
      if (!smsEnabled()) throw new TransitionError("Texting isn't set up yet (Telnyx key missing)");
      // "All done" whose automatic text is still waiting: that one goes now, not a second text.
      const auto = i.kind === "visit.done" && (await tx.emailMessage.updateMany({ where: { businessId, template: "sms.visit_done", entityId: ref.entityId, status: "QUEUED" }, data: { nextAttemptAt: new Date(), priority: 3 } })).count > 0;
      const queued = auto || await enqueueSms(tx, { businessId, template: "sms.email_link", client: c, props: { kind: i.kind, clientId: c.id, ...(booking ? { requestId: job.requestId! } : { visitId: v.id }) }, dedupeKey, ...ref });
      if (!queued) throw new TransitionError(`${c.firstName} hasn't agreed to texts, texted STOP, or has no mobile number. Send it by email instead.`);
    } else {
      if (!to) throw new TransitionError(`${c.firstName} has no email address. Add one first, or text the link.`);
      // The first one hasn't gone yet ("all done" is held 5 minutes for photos): that one goes now, so they don't get two.
      // A booking's is held until its route has been looked at, so it keeps its time.
      const waiting = { businessId, template: i.kind, entityId: ref.entityId, to, status: "QUEUED" as const };
      const held = booking ? await tx.emailMessage.count({ where: waiting }) : (await tx.emailMessage.updateMany({ where: waiting, data: { nextAttemptAt: new Date(), priority: 3 } })).count;
      if (!held) {
        const props = booking ? first!.props : i.kind === "visit.done" ? { visitId: v.id, invoiceId: (await visitInvoice(tx, businessId, v))?.id ?? null } : { visitId: v.id };
        await enqueue(tx, { businessId, template: i.kind, to, replyTo: env.helpEmail, priority: 3, props: props as never, dedupeKey, clientId: c.id, ...ref });
      }
    }
    await logActivity(tx, { businessId, type: "message.resent", ...ref, actorType: "USER", actorUserId: user.id, clientId: c.id, jobId: job.id, data: { reason, to } });
  });
  kickOutbox();
}

/** /e/[token]: the email as a web page, as it would read if it were sent now. Null when the link is no good or there's nothing left to show. */
export async function viewMessage(raw: string) {
  const t = await peekToken(db, raw, ["MESSAGE_VIEW"]);
  if (!t.ok) return null;
  const { businessId, visitId, requestId } = t.token, kind = t.token.redirectPath as JobMessageKind;
  let props: Prisma.JsonValue, to = "";
  if (requestId) {
    const m = await confirmationOf(db, businessId, requestId);
    if (!m) return null;
    props = m.props;
  } else {
    const v = visitId ? await db.visit.findFirst({ where: { id: visitId, businessId }, include: { job: { select: { client: { select: { email: true } } } } } }) : null;
    if (!v || !messageStands(kind, v)) return null;
    props = { visitId: v.id }; // "all done" works out its invoice now
    to = v.job.client.email;
  }
  return (await renderMessage({ template: kind, props, businessId, to }, t.token)).html;
}
