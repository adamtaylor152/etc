// After a call the assistant took: Telnyx posts its insight (a short summary) and we fetch the transcript behind it.
// The call-start webhook puts our CallLog id in the conversation's metadata, which the insight webhook echoes back.
import { Prisma } from "@/generated/prisma/client";
import { todayLocal } from "../dates";
import { db, type Db } from "../db";
import { enqueue, enqueueSms, kickOutbox } from "../email/outbox";
import { env } from "../env";
import { clientName } from "../queries";
import { getSettings } from "../settings";
import { smsFrom, toE164 } from "../sms";
import { textStopped } from "./calls";
import { clientByPhone } from "./texts";

const MINUTE = 60_000;
const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

export type Insight = { conversationId: string; summary: string; needsFollowUp: boolean; dropped: boolean; callLogId: string; callId: string; target: string };

/**
 * Telnyx's conversation_insight_result event, or null if it isn't one for a phone call. Our insight's JSON
 * ({ summary, needs_follow_up, follow_up, dropped_booking }) wins; a plain-text insight in the group is the fallback. Pure, unit-tested.
 */
export function parseInsight(body: unknown): Insight | null {
  const b = obj(body), e = obj(b.data ?? b), p = obj(e.payload), m = obj(p.metadata);
  const conversationId = str(p.conversation_id, 100);
  if (e.event_type !== "conversation_insight_result" || !/^[\w-]+$/.test(conversationId)) return null;
  const channel = str(m.telnyx_conversation_channel, 40);
  if (channel && channel !== "phone_call") return null; // the portal's test chat
  let summary = "", needsFollowUp = false, dropped = false, plain = "";
  for (const r of p.status === "failed" || !Array.isArray(p.results) ? [] : p.results) {
    const raw = obj(r).result;
    let j: Record<string, unknown> = {};
    if (typeof raw === "string") { try { j = obj(JSON.parse(raw)); } catch { plain ||= str(raw, 2000); } } else j = obj(raw);
    if (str(j.summary, 2000)) {
      const todo = str(j.follow_up, 500);
      needsFollowUp = j.needs_follow_up === true;
      dropped = j.dropped_booking === true;
      summary = `${str(j.summary, 2000)}${needsFollowUp && todo ? ` To do: ${todo}` : ""}`;
    }
  }
  return { conversationId, summary: summary || plain, needsFollowUp, dropped, callLogId: str(m.call_log_id, 40), callId: str(m.call_control_id, 200), target: str(m.telnyx_end_user_target, 60) };
}

/** The assistant call with this Telnyx call id: claimed at its start, or logged under it (when it is the TeXML CallSid). Never a guess. */
export async function callById(tx: Db, businessId: string, callId: string) {
  return callId ? tx.callLog.findFirst({ where: { businessId, status: "assistant", OR: [{ assistantCallId: callId }, { providerId: callId }] } }) : null;
}

const START_WINDOW_MS = 30_000;
/**
 * What the conversation carries so its insight finds the call. /voice/after logs a call seconds before the assistant starts,
 * so that row is claimed here with Telnyx's call id: by exact id, else the one unclaimed call just logged from this number.
 * Two that could be it, or none: left unlinked. Everything later goes by the claim (or this row id), never by the number.
 */
export async function callMetadata(businessId: string, from: string, callId: string): Promise<Record<string, string>> {
  const known = await callById(db, businessId, callId);
  if (known) {
    if (!known.assistantCallId) await db.callLog.updateMany({ where: { id: known.id, assistantCallId: null }, data: { assistantCallId: callId } });
    return { call_log_id: known.id };
  }
  if (!from || !callId) return {};
  const rows = await db.callLog.findMany({ where: { businessId, from, status: "assistant", assistantCallId: null, conversationId: null, createdAt: { gt: new Date(Date.now() - START_WINDOW_MS) } }, take: 2, select: { id: true } });
  if (rows.length !== 1) return {};
  const { count } = await db.callLog.updateMany({ where: { id: rows[0].id, assistantCallId: null }, data: { assistantCallId: callId } });
  return count ? { call_log_id: rows[0].id } : {};
}

/** The call ended partway through a booking: text a link to finish it. Once per number per day; not if they did book, or said STOP. */
async function finishBooking(tx: Db, call: { businessId: string; from: string; clientId: string | null; createdAt: Date }) {
  const { businessId } = call, to = toE164(call.from);
  if (!to || Date.now() - call.createdAt.getTime() > 12 * 60 * MINUTE || !(await getSettings(tx, businessId)).droppedBookingText) return;
  const client = await clientByPhone(businessId, to), ids = [client?.id, call.clientId].filter((x): x is string => !!x);
  const since = { gte: call.createdAt };
  if (ids.length && await tx.request.count({ where: { businessId, clientId: { in: ids }, createdAt: since } })) return; // booked, here or online
  if (await tx.task.count({ where: { businessId, instructions: { startsWith: `Phone assistant, ${call.from}:` }, createdAt: since } })) return; // being called back
  if ((await tx.user.findMany({ where: { businessId }, select: { phone: true } })).some((u) => toE164(u.phone) === to) || await textStopped(businessId, to, client)) return;
  // It answers a booking they were making, so it needs no "text me" opt-in (like the missed-call text). Quiet hours wait for morning.
  await enqueueSms(tx, { businessId, template: "sms.finish_booking", client: { id: client?.id ?? null, phone: to, smsOptIn: true, smsOptOutAt: client?.smsOptOutAt }, props: client ? { clientId: client.id } : {}, dedupeKey: `finish-booking:${to}:${todayLocal()}` });
}

/** Save an insight on its call, once per conversation. Tells the owners when the caller still needs something. */
export async function saveInsight(businessId: string, i: Insight) {
  const from = toE164(i.target);
  const saved = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`insight:${i.conversationId}`}))`; // repeated deliveries take turns
    const open = { businessId, status: "assistant", conversationId: null };
    const logged = (await tx.callLog.findFirst({ where: { businessId, conversationId: i.conversationId } }))
      ?? (i.callLogId ? await tx.callLog.findFirst({ where: { ...open, id: i.callLogId } }) : null)
      ?? await callById(tx, businessId, i.callId).then((c) => (c && !c.conversationId ? c : null))
      ?? null; // the call was never logged (a callback that didn't arrive): don't lose its summary
    const row = logged ?? (from ? await tx.callLog.create({ data: { businessId, direction: "IN", from, to: smsFrom(), status: "assistant" } }) : null);
    if (!row) return null;
    if (row.summary) return row; // already have it
    const client = row.clientId ? await tx.client.findUnique({ where: { id: row.clientId } }) : toE164(row.from) ? await clientByPhone(businessId, row.from) : null; // may have become a client on this call
    const call = await tx.callLog.update({ where: { id: row.id }, data: { conversationId: i.conversationId, clientId: client?.id, ...(i.summary ? { summary: i.summary, needsFollowUp: i.needsFollowUp } : {}) } });
    // request_callback already told them during the call: no second notice.
    const told = !i.needsFollowUp || await tx.task.count({ where: { businessId, instructions: { startsWith: `Phone assistant, ${row.from}:` }, createdAt: { gte: row.createdAt } } });
    if (i.summary && !told) {
      for (const to of env.ownerEmails) await enqueue(tx, { businessId, template: "owner.notice", to, priority: 2, dedupeKey: `call-summary:${i.conversationId}:${to}`, props: { title: `${client ? clientName(client) : row.from || "A caller"} still needs something`, body: i.summary, path: `/calls/${call.id}` } });
    }
    if (i.summary && i.dropped && logged) await finishBooking(tx, logged);
    return call;
  });
  kickOutbox();
  return saved;
}

export type Line = { role: "caller" | "assistant"; text: string; at: string };
/** Telnyx's messages as a transcript: what was said, oldest first (tool calls left out). Pure, unit-tested. */
export function toTranscript(messages: unknown[]): Line[] {
  return messages.map(obj).flatMap((m): Line[] => {
    const text = str(m.text, 4000);
    return text && (m.role === "user" || m.role === "assistant") ? [{ role: m.role === "user" ? "caller" : "assistant", text, at: str(m.sent_at, 40) || str(m.created_at, 40) }] : [];
  }).sort((a, b) => a.at.localeCompare(b.at));
}

/** Fetch and keep a call's transcript. Not there yet, or Telnyx is down: left for retryTranscripts. */
export async function fetchTranscript(callId: string) {
  const call = await db.callLog.findUnique({ where: { id: callId } });
  if (!call?.conversationId || call.transcript || !process.env.TELNYX_API_KEY) return;
  await db.callLog.update({ where: { id: callId }, data: { transcriptTriedAt: new Date() } });
  const messages: unknown[] = [];
  for (let page = 1, pages = 1; page <= Math.min(pages, 10); page++) { // ponytail: 1,000 messages is plenty for a phone call
    const res = await fetch(`https://api.telnyx.com/v2/ai/conversations/${encodeURIComponent(call.conversationId)}/messages?page[size]=100&page[number]=${page}`, {
      headers: { Authorization: `Bearer ${process.env.TELNYX_API_KEY}` }, signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Telnyx ${res.status}`);
    const j = (await res.json()) as { data?: unknown[]; meta?: { total_pages?: number } };
    messages.push(...(j.data ?? []));
    pages = j.meta?.total_pages ?? 1;
  }
  const lines = toTranscript(messages);
  if (lines.length) await db.callLog.update({ where: { id: callId }, data: { transcript: lines } });
}

/** Tick: transcripts that didn't come the first time, for a day. */
export async function retryTranscripts() {
  const rows = await db.callLog.findMany({ where: { conversationId: { not: null }, transcript: { equals: Prisma.DbNull }, createdAt: { gt: new Date(Date.now() - 24 * 60 * MINUTE) } }, orderBy: [{ transcriptTriedAt: { sort: "asc", nulls: "first" } }, { createdAt: "desc" }], select: { id: true }, take: 10 }); // least recently tried first, so stuck ones don't hold up the rest
  for (const r of rows) await fetchTranscript(r.id).catch((e) => console.error("transcript", e));
}
