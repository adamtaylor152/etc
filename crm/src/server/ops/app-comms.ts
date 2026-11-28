// The phone app's Messages and Reports (src/app/api/app/owner/messages*, reports). Read models shaped for a phone,
// mirroring the web pages (/messages, /reports); sending goes through ops/texts' sendText and every number comes from
// the report registry (server/reports). No business rule lives here.
import { Prisma } from "@/generated/prisma/client";
import { prettyPhone } from "@/components/phone";
import { todayLocal } from "../dates";
import { db } from "../db";
import { clientName } from "../queries";
import { instants, parseRange, PRESETS, REPORTS, totals, type Table } from "../reports";
import { getSettings } from "../settings";
import { smsEnabled, toE164 } from "../sms";
import { sendText } from "./texts";

type Actor = { id: string; businessId: string };

// ---------- messages ----------

/** A conversation is a client, or a number nobody is linked to yet ("n" + its digits, as the web's /messages/[key]). */
const convoKey = (clientId: string | null, other: string) => clientId ?? `n${other.replace("+", "")}`;

/** Every conversation (its newest text) with its unread count: unread ones first, then newest first. Same query as the web inbox. */
export async function conversations(businessId: string) {
  const convo = Prisma.sql`coalesce("clientId", CASE WHEN direction = 'IN' THEN "from" ELSE "to" END)`;
  const [latest, unread] = await Promise.all([
    db.$queryRaw<{ id: string }[]>`SELECT DISTINCT ON (${convo}) id FROM "TextMessage" WHERE "businessId" = ${businessId} ORDER BY ${convo}, "createdAt" DESC`,
    db.$queryRaw<{ k: string; n: number }[]>`SELECT ${convo} AS k, count(*)::int AS n FROM "TextMessage" WHERE "businessId" = ${businessId} AND direction = 'IN' AND "readAt" IS NULL GROUP BY 1`,
  ]);
  const unreadBy = new Map(unread.map((r) => [r.k, r.n]));
  const texts = await db.textMessage.findMany({
    where: { id: { in: latest.map((r) => r.id) } }, orderBy: { createdAt: "desc" },
    select: { clientId: true, direction: true, from: true, to: true, body: true, status: true, createdAt: true, mediaPending: true, client: true, _count: { select: { media: true } } },
  });
  const list = texts.map((t) => {
    const other = t.direction === "IN" ? t.from : t.to;
    const photos = t._count.media || (Array.isArray(t.mediaPending) ? t.mediaPending.length : 0);
    return {
      key: convoKey(t.clientId, other), name: t.client ? clientName(t.client) : prettyPhone(other), phone: other, known: !!t.client,
      preview: t.body || (photos ? (photos > 1 ? `${photos} photos` : "Photo") : ""), mine: t.direction === "OUT", at: t.createdAt.toISOString(),
      unread: unreadBy.get(t.clientId ?? other) ?? 0, failed: t.status.includes("fail"),
    };
  });
  // Stable sort: newest first within each group.
  list.sort((a, b) => Number(b.unread > 0) - Number(a.unread > 0));
  return { enabled: smsEnabled(), conversations: list };
}

/** Where a conversation's texts are, or null when the key isn't a client of this business or a phone number. */
async function resolve(businessId: string, key: string) {
  if (key.startsWith("n")) {
    const number = toE164(`+${key.slice(1)}`);
    if (!number) return null;
    return { client: null, phone: number, where: { businessId, clientId: null, OR: [{ from: number }, { to: number }] } satisfies Prisma.TextMessageWhereInput };
  }
  const client = await db.client.findFirst({ where: { id: key, businessId } });
  if (!client) return null;
  return { client, phone: toE164(client.phone), where: { businessId, clientId: client.id } satisfies Prisma.TextMessageWhereInput };
}

/** Why the composer is off (the web thread's words), or null when a text can go out. */
function cantText(client: { firstName: string; smsOptOutAt: Date | null } | null, phone: string | null) {
  if (!smsEnabled()) return "Texting isn't set up yet. Ask whoever runs your hosting to turn it on.";
  if (!phone) return "No mobile number on file. Add one on the client page.";
  if (client?.smsOptOutAt) return `${client.firstName} texted STOP. They have to text START before you can text them.`;
  return null;
}

/** One conversation, oldest first (the latest 400, as the web). Opening it marks its incoming texts read, as the web does. */
export async function thread(businessId: string, key: string, opts: { markRead?: boolean } = {}) {
  const r = await resolve(businessId, key);
  if (!r) return null;
  const rows = await db.textMessage.findMany({
    where: r.where, orderBy: { createdAt: "desc" }, take: 400,
    select: { id: true, direction: true, body: true, status: true, type: true, error: true, createdAt: true, mediaPending: true, media: { where: { deletedAt: null }, select: { id: true, mediaType: true } } },
  });
  if (opts.markRead !== false) await db.textMessage.updateMany({ where: { ...r.where, direction: "IN", readAt: null }, data: { readAt: new Date() } });
  const settings = await getSettings(db, businessId);
  return {
    key, name: r.client ? clientName(r.client) : prettyPhone(r.phone), phone: r.phone, clientId: r.client?.id ?? null,
    optedOut: !!r.client?.smsOptOutAt, unknown: !r.client,
    cantText: cantText(r.client, r.phone), quickReplies: settings.quickReplies,
    texts: rows.reverse().map((t) => ({
      id: t.id, mine: t.direction === "OUT", body: t.body, status: t.status, type: t.type, at: t.createdAt.toISOString(),
      failed: t.status.includes("fail"), error: t.error ? (t.direction === "OUT" ? "Couldn't send. Try again, or check texting is set up." : "Couldn't download an attachment.") : null,
      photos: t.media.filter((m) => m.mediaType === "IMAGE").length, files: t.media.filter((m) => m.mediaType !== "IMAGE").length,
      pending: Array.isArray(t.mediaPending) ? t.mediaPending.length : 0,
    })),
  };
}

/** Send a text in a conversation. sendText enforces texting on, a number on file and STOP; this only maps the key. */
export async function sendInThread(user: Actor, key: string, body: string) {
  return key.startsWith("n") ? sendText(user, { to: `+${key.slice(1)}`, body }) : sendText(user, { clientId: key, body });
}

// ---------- reports ----------

/** The periods the phone offers (the web's presets). */
export const REPORT_PERIODS = Object.keys(PRESETS);

const sum = (t: Table, column: string) => {
  const i = t.columns.findIndex(([name]) => name === column);
  return i < 0 ? 0 : (totals(t)[i] ?? 0);
};

/** A phone-sized Reports summary for a preset period. Every figure is a report from the registry, summed. */
export async function reportSummary(businessId: string, preset: string, today = todayLocal()) {
  const r = parseRange({ range: preset }, today, "month");
  const run = (k: string) => REPORTS[k].run(businessId, r);
  const [payments, issued, expenses, aged, visitsDone, quotes] = await Promise.all([
    run("payments"), run("gst"), run("gst-paid"), run("aged-receivables"),
    // The web page's own two counts.
    db.visit.count({ where: { businessId, state: "COMPLETED", completedAt: instants(r) } }),
    db.quote.groupBy({ by: ["status"], where: { businessId, sentAt: instants(r) }, _count: true }),
  ]);
  const moneyInCents = sum(payments, "Net");
  const expensesCents = sum(expenses, "Paid");
  const outstandingCents = sum(aged, "Total");
  const currentCents = sum(aged, "Current");
  // Top clients: money in by client, from the payments report's rows.
  const clientCol = payments.columns.findIndex(([n]) => n === "Client"), netCol = payments.columns.findIndex(([n]) => n === "Net");
  const byClient = new Map<string, number>();
  for (const row of payments.rows) byClient.set(String(row[clientCol]), (byClient.get(String(row[clientCol])) ?? 0) + Number(row[netCol] ?? 0));
  const sent = quotes.reduce((a, q) => a + q._count, 0);
  const won = quotes.filter((q) => q.status === "APPROVED" || q.status === "CONVERTED").reduce((a, q) => a + q._count, 0);
  return {
    period: r.preset, label: PRESETS[r.preset], from: r.from, to: r.to,
    periods: REPORT_PERIODS.map((k) => ({ key: k, label: PRESETS[k] })),
    moneyInCents, payments: payments.rows.length, tipsCents: sum(payments, "Tip"), feesCents: sum(payments, "Card fee"),
    invoicedCents: sum(issued, "Total"), invoices: issued.rows.length, taxCollectedCents: issued.columns[4] ? sum(issued, issued.columns[4][0]) : 0,
    expensesCents, expenses: expenses.rows.length,
    netCents: moneyInCents - expensesCents,
    outstandingCents, overdueCents: outstandingCents - currentCents, owingClients: aged.rows.length,
    visitsDone, quotesSent: sent, quotesWon: won,
    topClients: [...byClient].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, cents]) => ({ name, cents })),
  };
}
