// One activity feed for a client (or a single job/quote/invoice/request, or the whole account):
// work events (ActivityEvent), texts, calls, notes, emails and requests merged newest-first.
import type { Prisma } from "@/generated/prisma/client";
import { changeLines } from "./changes";
import { threadOf } from "./conversations";
import { db } from "./db";
import { cad } from "./money";
import { clientName } from "./queries";
import { SKIP_LABEL } from "./status/visit";

/** A stored reason as words: a skip reason gets its shared label, any other code is lowercased, free text is kept. Unit-tested. */
export function reasonLabel(reason: string): string {
  return (SKIP_LABEL as Record<string, string>)[reason] ?? (/^[A-Z_]+$/.test(reason) ? reason.toLowerCase().replaceAll("_", " ") : reason);
}

export const FEED_TYPES = ["work", "money", "text", "call", "note", "email"] as const;
export type FeedType = (typeof FEED_TYPES)[number];
export type FeedItem = {
  id: string; type: FeedType; object: "request" | "quote" | "job" | "visit" | "invoice" | "payment" | "client" | "storm" | "text" | "call" | "note" | "email";
  at: Date; title: string; detail?: string; href?: string; client?: { id: string; name: string }; tone?: "red" | "green";
  direction?: "IN" | "OUT"; photos?: string[];
  by?: string; // who did it: a name, the client, the assistant, or "Automatic"
  changes?: string[]; // what an edit changed, one line each
};

// Every type passed to logActivity() has a title here (a unit test reads the source to check).
export const EVENT_TITLE: Record<string, string> = {
  "booking.received": "Booked online", "request.created": "Request created", "booking.imported": "Imported booking", "client.created": "Client added",
  "request.archived": "Request archived", "invoice.deferred": "Visit invoice left for the billing run", "request.assessment_booked": "Assessment booked", "request.unarchived": "Request reopened",
  "quote.created": "Quote created", "quote.sent": "Quote sent", "quote.approved": "Quote approved", "quote.changes_requested": "Client asked for changes to a quote", "quote.declined": "Quote declined", "quote.reopened": "Quote reopened",
  "quote.edited": "Quote edited", "quote.archived": "Quote archived", "invoice.written_off": "Invoice written off", "invoice.write_off_undone": "Invoice write-off undone", "photo.removed": "Photo removed",
  "quote.converted": "Quote converted to a job", "quote.signed": "Quote signed", "review.rated": "Rated us", "referral.rewarded": "Earned a referral credit", "referral.unqualified": "Referral credit taken back (payment refunded)", "invoice.refund_settled": "Refund settled: not owed", "invoice.deposit_refunded": "Deposit refunded: asked for again", "invoice.signed": "Invoice signed", "visit.signed": "Client signed off the visit", "visit.confirmed": "Client confirmed the visit", "visit.reschedule_requested": "Client asked to reschedule",
  "job.created": "Job created", "job.closed": "Job closed", "job.reopened": "Job reopened", "job.updated": "Job edited", "job.schedule_changed": "Repeat schedule changed", "job.paused": "Recurring job paused", "job.resumed": "Recurring job resumed", "job.invoicing_changed": "Invoice schedule changed", "visit.lines_changed": "Visit price changed", "visit.depth_corrected": "Visit depth corrected",
  "plan.created": "Snow plan started", "plan.updated": "Snow plan changed", "plan.paused": "Snow plan paused", "plan.resumed": "Snow plan resumed", "plan.renewed": "Snow plan renewed",
  "visit.en_route": "On the way", "visit.in_progress": "Arrived", "visit.completed": "Visit completed", "visit.checklist_done": "Checklist completed", "visit.skipped": "Visit skipped",
  "visit.extra_added": "Client added an extra to a visit", "visit.extra_removed": "Client removed an extra from a visit",
  "visit.scheduled": "Visit reopened", "visit.cancelled": "Visit cancelled", "visit.scheduled_for": "Visit rescheduled",
  "invoice.created": "Invoice created", "invoice.sent": "Invoice sent", "invoice.edited": "Invoice edited", "invoice.linked": "Invoice linked to a job", "invoice.unlinked": "Invoice unlinked from its job", "invoice.voided": "Invoice voided",
  "payment.received": "Payment received", "payment.matched": "Payment matched", "payment.deleted": "Payment removed",
  "invoice.late_fee": "Late fee added", "payment.refunded": "Payment refunded", "payment.credit_added": "Account credit added", "payment.credit_removed": "Account credit removed",
  "card.saved": "Card saved", "card.removed": "Card removed", "autopay.on": "Auto-pay turned on", "autopay.off": "Auto-pay turned off", "autopay.failed": "Automatic payment failed",
  "visit.return_added": "Return visit added", "visit.auto_routed": "Added to the route automatically", "visit.behind_crew": "Behind the crew: booked for tomorrow", "visit.taken_over": "Taken over by the next storm", "booking.corrected": "Booking corrected", "visit.redo_booked": "Free redo booked", "visit.rescheduled_by_client": "Client moved the visit",
  "storm.created": "Storm created", "storm.started": "Storm started", "storm.depth": "Snow depth updated", "storm.push": "Another round added to the storm", "storm.finished": "Storm finished", "storm.cancelled": "Storm cancelled",
  "job.price_change_sent": "New price sent to the client", "job.price_accepted": "Client accepted the new price", "job.price_declined": "Client declined the new price",
  "message.resent": "Message sent to the client",
  "client.unsubscribed": "Unsubscribed from marketing emails", "client.merged": "Duplicate client merged in", "client.imported": "Clients imported",
};
/** What an event is called on screen. One the list above does not know yet is put into words ("visit.return_added" -> "Visit return added"): the key itself is never shown. Pure, unit-tested. */
export function eventTitle(type: string): string {
  const words = type.replace(/[._]+/g, " ").trim();
  return EVENT_TITLE[type] ?? (words ? words[0].toUpperCase() + words.slice(1) : "Activity");
}
const OBJECT_OF: Record<string, FeedItem["object"]> = { Request: "request", Quote: "quote", Job: "job", Visit: "visit", Invoice: "invoice", Payment: "payment", Client: "client", SnowEvent: "storm" };
const HREF: Partial<Record<FeedItem["object"], (id: string) => string>> = {
  request: (id) => `/requests/${id}`, quote: (id) => `/quotes/${id}`, job: (id) => `/jobs/${id}`, visit: (id) => `/visits/${id}`,
  invoice: (id) => `/invoices/${id}`, client: (id) => `/clients/${id}`, storm: (id) => `/snow/${id}`,
};
const CALL_STATUS: Record<string, string> = { answered: "", missed: "Missed", voicemail: "Voicemail", no_answer: "No answer", assistant: "Assistant" };
const mins = (s: number | null) => (s == null ? "" : s < 60 ? `${s}s` : `${Math.round(s / 60)} min`);

export type FeedScope = { businessId: string; clientId?: string; jobId?: string; quoteId?: string; invoiceId?: string; requestId?: string };

/** Merge already-mapped items newest first and cut to a page. Pure, unit-tested. */
export function mergeFeed(lists: FeedItem[][], types: readonly FeedType[], limit: number): FeedItem[] {
  return lists.flat().filter((i) => types.includes(i.type)).sort((a, b) => b.at.getTime() - a.at.getTime() || a.id.localeCompare(b.id)).slice(0, limit);
}

/** Which events a record's history shows. */
async function recordEvents(record: "job" | "quote" | "invoice" | "request", id: string): Promise<Prisma.ActivityEventWhereInput[]> {
  if (record === "job") return [{ jobId: id }, { entityType: "Job", entityId: id }];
  if (record === "invoice") return [{ entityType: "Invoice", entityId: id }];
  if (record === "quote") {
    const from = (await db.quote.findUnique({ where: { id }, select: { requestId: true } }))?.requestId;
    return [{ entityType: "Quote", entityId: id }, ...(from ? [{ entityType: "Request", entityId: from }] : [])];
  }
  const [quotes, jobs] = await Promise.all([db.quote.findMany({ where: { requestId: id }, select: { id: true } }), db.job.findMany({ where: { requestId: id }, select: { id: true } })]);
  return [{ entityType: "Request", entityId: id }, { entityType: "Quote", entityId: { in: quotes.map((q) => q.id) } }, { entityType: "Job", entityId: { in: jobs.map((j) => j.id) }, type: { in: ["job.created", "plan.created"] } }];
}

export async function activityFeed(scope: FeedScope, opts: { types?: readonly FeedType[]; before?: Date; limit?: number } = {}): Promise<FeedItem[]> {
  const types = opts.types?.length ? opts.types : FEED_TYPES;
  const limit = opts.limit ?? 50;
  const at = opts.before ? { lt: opts.before } : undefined;
  const b = scope.businessId;
  const record = scope.jobId ? "job" : scope.quoteId ? "quote" : scope.invoiceId ? "invoice" : scope.requestId ? "request" : null;
  const recordId = scope.jobId ?? scope.quoteId ?? scope.invoiceId ?? scope.requestId;
  const want = (t: FeedType) => types.includes(t);
  // A record's own texts and calls; everything the client's when there's no record.
  const thread = record && (want("text") || want("call")) ? await threadOf(db, { jobId: scope.jobId, quoteId: scope.quoteId, invoiceId: scope.invoiceId, requestId: scope.requestId }) : null;
  const talk = !record || !!thread;
  // A record's history runs through: a request shows the quotes and jobs made from it, a quote shows its request.
  const history = record && (want("work") || want("money")) ? await recordEvents(record, recordId!) : undefined;
  const withClient = !scope.clientId && !record; // account-wide feed shows who each row is about

  const [events, texts, calls, notes, emails] = await Promise.all([
    want("work") || want("money")
      ? db.activityEvent.findMany({
          where: { businessId: b, at, ...(scope.clientId ? { clientId: scope.clientId } : {}),
            ...(history ? { OR: history } : {}) },
          orderBy: { at: "desc" }, take: limit,
        })
      : [],
    want("text") && talk ? db.textMessage.findMany({ where: { businessId: b, createdAt: at, ...(scope.clientId ? { clientId: scope.clientId } : {}), ...thread }, include: { media: { where: { mediaType: "IMAGE", deletedAt: null }, select: { id: true } }, client: withClient }, orderBy: { createdAt: "desc" }, take: limit }) : [],
    want("call") && talk ? db.callLog.findMany({ where: { businessId: b, startedAt: at, ...(scope.clientId ? { clientId: scope.clientId } : {}), ...thread }, omit: { transcript: true }, include: { client: withClient }, orderBy: { startedAt: "desc" }, take: limit }) : [],
    want("note") ? db.note.findMany({
      where: { businessId: b, createdAt: at, ...(scope.clientId ? { clientId: scope.clientId } : {}), ...(record ? { [`${record}Id`]: recordId } : {}) },
      include: { attachments: { where: { deletedAt: null, mediaType: "IMAGE" }, select: { id: true } }, client: withClient }, orderBy: { createdAt: "desc" }, take: limit,
    }) : [],
    want("email") && !record ? db.emailMessage.findMany({
      where: { businessId: b, createdAt: at, clientId: scope.clientId ?? { not: null }, template: { not: { startsWith: "sms." } } },
      orderBy: { createdAt: "desc" }, take: limit,
    }) : [],
  ]);
  // Record numbers for titles ("Quote sent #12"), one query per type.
  const idsOf = (t: string) => [...new Set(events.filter((e) => e.entityType === t).map((e) => e.entityId))];
  const [qn, jn, inv, rn] = await Promise.all([
    idsOf("Quote").length ? db.quote.findMany({ where: { id: { in: idsOf("Quote") } }, select: { id: true, number: true } }) : [],
    idsOf("Job").length ? db.job.findMany({ where: { id: { in: idsOf("Job") } }, select: { id: true, number: true } }) : [],
    idsOf("Invoice").length ? db.invoice.findMany({ where: { id: { in: idsOf("Invoice") } }, select: { id: true, number: true } }) : [],
    idsOf("Request").length ? db.request.findMany({ where: { id: { in: idsOf("Request") } }, select: { id: true, number: true } }) : [],
  ]);
  const numbers = new Map([...qn, ...jn, ...inv, ...rn].map((r) => [r.id, r.number]));
  const clientIds = withClient ? [...new Set([...events.map((e) => e.clientId), ...emails.map((e) => e.clientId)].filter((x): x is string => !!x))] : [];
  const names = new Map((clientIds.length ? await db.client.findMany({ where: { id: { in: clientIds } } }) : []).map((c) => [c.id, clientName(c)]));
  const who = (id: string | null | undefined, c?: { id: string; firstName: string; lastName: string; companyName: string | null } | null) =>
    c ? { id: c.id, name: clientName(c) } : id && names.has(id) ? { id, name: names.get(id)! } : undefined;

  // Who did each thing.
  const userIds = [...new Set([...events.map((e) => e.actorUserId), ...texts.map((t) => t.sentById), ...calls.map((c) => c.loggedById), ...notes.map((n) => n.authorId)].filter((x): x is string => !!x))];
  const users = new Map((userIds.length ? await db.user.findMany({ where: { businessId: b, id: { in: userIds } }, select: { id: true, name: true, email: true } }) : []).map((u) => [u.id, u.name || u.email]));
  const user = (id: string | null) => (id ? users.get(id) : undefined);
  const actor = (e: { actorType: string; actorUserId: string | null; data: unknown }) => {
    if (e.actorType === "USER") return user(e.actorUserId) ?? "The team";
    if (e.actorType === "SYSTEM") return "Automatic";
    return (e.data as { via?: unknown } | null)?.via === "assistant" ? "Client, with the assistant" : "Client";
  };

  return mergeFeed([
    events.map((e): FeedItem => {
      const object = OBJECT_OF[e.entityType] ?? "client";
      const d = (e.data ?? {}) as Record<string, unknown>;
      const isMoney = object === "payment" || e.type.startsWith("payment.") || e.type === "invoice.sent" || e.type === "invoice.deferred";
      const n = typeof d.number === "number" ? d.number : numbers.get(e.entityId);
      const num = n != null && !EVENT_TITLE[e.type]?.includes("#") ? ` · ${e.entityType === "Invoice" ? "Invoice" : e.entityType === "Quote" ? "Quote" : e.entityType === "Job" ? "Job" : "Request"} #${n}` : "";
      const amount = typeof d.amountCents === "number" ? cad(d.amountCents) : typeof d.totalCents === "number" ? cad(d.totalCents) : "";
      return {
        id: e.id, type: isMoney ? "money" : "work", object, at: e.at, title: `${eventTitle(e.type)}${num}`,
        detail: [amount, typeof d.method === "string" ? d.method.toLowerCase().replace("etransfer", "e-Transfer") : "", typeof d.reason === "string" ? reasonLabel(d.reason) : ""].filter(Boolean).join(" · ") || undefined,
        href: object === "payment" && typeof d.invoiceId === "string" ? `/invoices/${d.invoiceId}` : HREF[object]?.(e.entityId),
        by: actor(e), changes: changeLines(d.changes).concat(Array.isArray(d.changed) ? [`Changed: ${d.changed.filter((c) => typeof c === "string").join(", ")}`] : []),
        client: who(e.clientId), tone: e.type === "payment.received" ? "green" : e.type === "visit.skipped" || e.type === "invoice.voided" ? "red" : undefined,
      };
    }),
    // Only the assistant texts photo links (/u/...).
    texts.map((t): FeedItem => ({
      id: t.id, type: "text", object: "text", by: t.direction === "IN" ? undefined : user(t.sentById) ?? (t.conversationId || t.body.endsWith(" - etc. assistant") || t.body.includes("/u/") ? "Assistant" : "Automatic"), at: t.createdAt, direction: t.direction,
      title: t.direction === "IN" ? "Text received" : t.status.includes("fail") ? "Text not sent" : "Text sent",
      detail: t.body || (t.media.length ? "📷 Photo" : ""), photos: t.media.map((m) => m.id),
      href: `/messages/${t.clientId ?? `n${(t.direction === "IN" ? t.from : t.to).replace("+", "")}`}`, client: who(t.clientId, "client" in t ? t.client : null),
      tone: t.status.includes("fail") ? "red" : undefined,
    })),
    calls.map((c): FeedItem => ({
      id: c.id, type: "call", object: "call", by: c.loggedById ? `Logged by ${user(c.loggedById) ?? "the team"}` : undefined, at: c.startedAt, direction: c.direction,
      title: `${CALL_STATUS[c.status] ? `${CALL_STATUS[c.status]} call` : c.direction === "IN" ? "Incoming call" : "Outgoing call"}${c.durationSec ? ` · ${mins(c.durationSec)}` : ""}`,
      detail: [c.needsFollowUp ? "Needs follow-up" : "", c.summary, c.notes].filter(Boolean).join(" · ") || undefined, client: who(c.clientId, "client" in c ? c.client : null), tone: c.status === "missed" ? "red" : undefined,
      href: c.conversationId ? `/calls/${c.id}` : c.clientId ? `/clients/${c.clientId}?tab=activity` : undefined,
    })),
    notes.map((n): FeedItem => ({
      id: n.id, type: "note", object: "note", by: user(n.authorId), at: n.createdAt, title: n.pinned ? "Pinned note" : "Note", detail: n.body, photos: n.attachments.map((a) => a.id),
      client: who(n.clientId, "client" in n ? n.client : null),
    })),
    emails.map((m): FeedItem => ({
      id: m.id, type: "email", object: "email", at: m.sentAt ?? m.createdAt, title: m.status === "FAILED" ? "Email failed" : m.status === "SENT" ? "Email sent" : "Email queued",
      detail: m.subject, client: who(m.clientId), tone: m.status === "FAILED" ? "red" : undefined,
    })),
  ], types, limit);
}
