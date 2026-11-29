// Which request or quote a text or call is about, so the conversation shows there and not only in Messages.
// A link is for the owners to read: it never changes who a text goes to.
import type { Prisma } from "@/generated/prisma/client";
import type { Db } from "./db";

export type RecordLink = { requestId?: string | null; quoteId?: string | null };
type Who = { businessId: string; clientId?: string | null; number?: string | null };
type Rec = { jobId?: string; quoteId?: string; invoiceId?: string; requestId?: string };

const DAY = 86_400_000;
const REQUEST_OPEN = ["NEW", "ASSESSMENT_SCHEDULED"] as const;
const QUOTE_OPEN = ["DRAFT", "AWAITING_RESPONSE", "CHANGES_REQUESTED"] as const;
// ponytail: one talked-about thing at a time, and a request left open this long no longer collects new texts.
const STALE_DAYS = 60;

const themText = (w: Who): Prisma.TextMessageWhereInput[] => [...(w.clientId ? [{ clientId: w.clientId }] : []), ...(w.number ? [{ clientId: null, OR: [{ from: w.number }, { to: w.number }] }] : [])];
const themCall = (w: Who): Prisma.CallLogWhereInput[] => [...(w.clientId ? [{ clientId: w.clientId }] : []), ...(w.number ? [{ clientId: null, OR: [{ from: w.number }, { to: w.number }] }] : [])];

/** What a new text or call with them is about: what was last talked about if it's still open, else their newest open request, else their newest open quote. */
export async function openRecord(tx: Db, w: Who): Promise<RecordLink> {
  const OR = [...themText(w), ...(w.number ? [{ from: w.number }, { to: w.number }] : [])];
  if (!OR.length) return {};
  const since = { gt: new Date(Date.now() - STALE_DAYS * DAY) };
  const request: Prisma.RequestWhereInput = { businessId: w.businessId, status: { in: [...REQUEST_OPEN] }, createdAt: since };
  const quote: Prisma.QuoteWhereInput = { businessId: w.businessId, status: { in: [...QUOTE_OPEN] }, createdAt: since };
  const last = await tx.textMessage.findFirst({ where: { businessId: w.businessId, AND: [{ OR }, { OR: [{ request }, { quote }] }] }, orderBy: { createdAt: "desc" }, select: { requestId: true, quoteId: true } });
  if (last) return last;
  if (!w.clientId) return {};
  const r = await tx.request.findFirst({ where: { ...request, clientId: w.clientId }, orderBy: { createdAt: "desc" }, select: { id: true } });
  if (r) return { requestId: r.id };
  const q = await tx.quote.findFirst({ where: { ...quote, clientId: w.clientId }, orderBy: { createdAt: "desc" }, select: { id: true, requestId: true } });
  return q ? { quoteId: q.id, requestId: q.requestId } : {};
}

/**
 * A request or quote was just made: the last day's conversation with them (texts, texted photos, calls) led to it, so it
 * belongs to it. Automatic texts ("on my way") and anything already about something else are left alone.
 */
export async function claimConversation(tx: Db, w: Who, to: { requestId: string } | { quoteId: string }) {
  const since = { gt: new Date(Date.now() - DAY) };
  const texts = themText(w), calls = themCall(w), free = { businessId: w.businessId, requestId: null, quoteId: null };
  if (!texts.length) return;
  const ids = (await tx.textMessage.findMany({
    where: { ...free, createdAt: since, AND: [{ OR: texts }, { OR: [{ direction: "IN" }, { sentById: { not: null } }, { conversationId: { not: null } }] }] }, select: { id: true },
  })).map((t) => t.id);
  if (ids.length) {
    await tx.textMessage.updateMany({ where: { id: { in: ids } }, data: to });
    await tx.attachment.updateMany({ where: { ...free, textMessageId: { in: ids }, jobId: null }, data: to });
  }
  await tx.callLog.updateMany({ where: { ...free, startedAt: since, OR: calls }, data: to });
}

/** The texts and calls that belong to a record: a quote has its request's too, a job has those of the request and quote it came from. Null = none. */
export async function threadOf(tx: Db, rec: Rec) {
  if (rec.requestId) return { OR: [{ requestId: rec.requestId }, { quote: { requestId: rec.requestId } }] };
  const from = rec.quoteId ? { ...(await tx.quote.findUnique({ where: { id: rec.quoteId }, select: { requestId: true } })), quoteId: rec.quoteId }
    : rec.jobId ? await tx.job.findUnique({ where: { id: rec.jobId }, select: { requestId: true, quoteId: true } }) : null;
  const OR = [...(from?.requestId ? [{ requestId: from.requestId }] : []), ...(from?.quoteId ? [{ quoteId: from.quoteId }] : [])];
  return OR.length ? { OR } : null;
}
