// Push: a short notice on the phone or computer of anyone who turned notifications on there (the account menu, or
// the bell in the crew header), and on every phone signed in to the etc. app (Expo push, no keys needed). A push is an outbox row like a text (template "push.*", `to` = the person's email for
// the log, entityId = their user id), so it is durable and retried with the rest. Off, with the control hidden, unless
// VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT are all set.
import { queueOnce } from "./email/queue";
import webpush from "web-push";
import type { EmailMessage, Prisma } from "@/generated/prisma/client";
import { clientName } from "./queries";
import { prettyDate } from "./dates";
import { db, type Db } from "./db";
import { money } from "./money";
import { dayCount, dayLines } from "./runner";
import { safePath } from "./safe-path";

/** The public key browsers subscribe with, or null when push is off. */
export const pushPublicKey = () => (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY && process.env.VAPID_SUBJECT ? process.env.VAPID_PUBLIC_KEY : null);

// The browsers' own push services. Anything else is refused: the server posts to whatever endpoint is stored.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /\.notify\.windows\.com$/];
/** An Expo push token as the app registers it. Pure, unit-tested. */
export const expoTokenOk = (t: string) => /^Expo(nent)?PushToken\[[\w-]{10,}\]$/.test(t);

/** Who has somewhere a push can land: an app phone always; a browser only once web push is set up. */
const reachable = () => ({ OR: [{ appPushTokens: { some: {} } }, ...(pushPublicKey() ? [{ pushSubscriptions: { some: {} } }] : [])] });

/** An endpoint we may post to: https, on a known push service. Pure, unit-tested. */
export function pushEndpointOk(endpoint: string) {
  try {
    const u = new URL(endpoint);
    return u.protocol === "https:" && !u.port && PUSH_HOSTS.some((h) => h.test(u.hostname));
  } catch { return false; }
}

const clip = (s: string, n = 180) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
type Link = { body?: string; path: string };

/**
 * Owner emails that also go to the owner's devices, with the same title (the email subject) and where a tap opens.
 * The sign-in link, the daily digest and template tests stay email only.
 */
const ownerAlerts = {
  "owner.notice": (p: { body: string; path: string }) => ({ body: p.body, path: p.path }),
  "owner.new_booking": (p: { requestId: string }) => ({ path: `/requests/${p.requestId}` }),
  "owner.photos_uploaded": (p: { requestId: string }) => ({ path: `/requests/${p.requestId}` }),
  "owner.snow_alert": (p: { days: { label: string; cm: number }[] }) => ({ body: p.days.map((d) => `${d.label}: ${d.cm} cm`).join(", "), path: "/snow" }),
  "owner.payment_received": async (p: { paymentId: string }, tx: Db) => {
    const pay = await tx.payment.findUnique({ where: { id: p.paymentId }, include: { client: true, invoice: { select: { number: true } } } });
    return pay ? { body: `${clientName(pay.client)} paid ${money(pay.amountCents)} on invoice #${pay.invoice.number}`, path: `/invoices/${pay.invoiceId}` } : { path: "/payments" };
  },
} satisfies Record<string, (p: never, tx: Db) => Link | Promise<Link>>;

async function queue(tx: Db, m: { businessId: string; user: { id: string; email: string }; template: "push.notice" | "push.crew_assignment"; subject: string; props: object; priority: number; dedupeKey?: string; sendAfter?: Date }) {
  const data = {
    businessId: m.businessId, template: m.template, to: m.user.email, cc: [], subject: m.subject, props: m.props as Prisma.InputJsonValue,
    priority: m.priority, dedupeKey: m.dedupeKey, entityType: "User", entityId: m.user.id, nextAttemptAt: m.sendAfter ?? new Date(),
  };
  if (!m.dedupeKey) return tx.emailMessage.create({ data });
  return queueOnce(tx, { ...data, dedupeKey: m.dedupeKey });
}

/**
 * Called by enqueue for every email: an owner alert to an owner with notifications on somewhere also queues a push.
 * Not for mail to clients (a referrer thank-you uses the notice template too).
 */
export async function pushAlongside(tx: Db, m: { businessId: string; template: string; to: string; subject: string; props: unknown; priority?: number; dedupeKey?: string; clientId?: string; sendAfter?: Date }) {
  const link = ownerAlerts[m.template as keyof typeof ownerAlerts] as ((p: unknown, tx: Db) => Link | Promise<Link>) | undefined;
  if (!link || m.clientId) return null;
  const user = await tx.user.findFirst({ where: { businessId: m.businessId, email: { equals: m.to.trim(), mode: "insensitive" }, role: "OWNER", active: true, ...reachable() }, select: { id: true, email: true } });
  if (!user) return null;
  const { body, path } = await link(m.props, tx);
  return queue(tx, {
    businessId: m.businessId, user, template: "push.notice", subject: m.subject, props: { title: m.subject, body: clip(body ?? ""), path },
    priority: Math.min(m.priority ?? 5, 3), dedupeKey: m.dedupeKey && `${m.dedupeKey}:push`, sendAfter: m.sendAfter, // a push costs nothing: never held back by the email cap
  });
}

/** The assignment alert's push (ops/assign-alerts.ts). Written at send time from their day as it stands then; never prices. */
export async function pushAssignment(tx: Db, m: { businessId: string; user: { id: string; email: string }; date: string; dedupeKey: string; sendAfter?: Date }) {
  if (!(await tx.user.count({ where: { id: m.user.id, ...reachable() } }))) return null;
  return queue(tx, { businessId: m.businessId, user: m.user, template: "push.crew_assignment", subject: "push.crew_assignment", props: { userId: m.user.id, date: m.date }, priority: 3, dedupeKey: m.dedupeKey, sendAfter: m.sendAfter });
}

/** A push on its own, no email with it (an incoming call). Nothing if they have no device to get it. */
export async function pushNotice(tx: Db, m: { businessId: string; user: { id: string; email: string }; title: string; body: string; path: string; dedupeKey: string }) {
  if (!(await tx.user.count({ where: { id: m.user.id, ...reachable() } }))) return null;
  return queue(tx, { businessId: m.businessId, user: m.user, template: "push.notice", subject: m.title, props: { title: m.title, body: clip(m.body), path: m.path }, priority: 1, dedupeKey: m.dedupeKey });
}

/** What the service worker shows (public/sw.js "push"): title, body, the in-app path a tap opens, and a tag that replaces an older notice for the same day. */
export async function pushPayload(m: Pick<EmailMessage, "template" | "props" | "businessId">) {
  if (m.template === "push.crew_assignment") {
    const p = m.props as { userId: string; date: string };
    const day = await dayLines(m.businessId, p.userId, p.date);
    const first = day.stops[0] ?? day.tasks[0];
    const count = dayCount(day);
    return { title: `Your work for ${prettyDate(p.date)} was updated`, body: count === "nothing" ? "Nothing is on it now." : `${count[0].toUpperCase()}${count.slice(1)}.${first ? ` First: ${first}` : ""}`, url: `/run?date=${p.date}`, tag: `day:${p.date}` };
  }
  const p = m.props as { title: string; body: string; path: string };
  return { title: p.title, body: p.body, url: safePath(p.path), tag: undefined };
}

const GONE = [404, 410]; // the push service says this browser unsubscribed or expired
const EXPO_SEND = "https://exp.host/--/api/v2/push/send";

/** Send to app phones through Expo. Tokens Expo says are gone are removed. Returns how many took it and the first passing failure. */
async function sendExpo(tokens: { id: string; token: string }[], p: Awaited<ReturnType<typeof pushPayload>>) {
  if (!tokens.length) return { sent: 0, failed: null as unknown };
  const res = await fetch(EXPO_SEND, {
    method: "POST", signal: AbortSignal.timeout(10_000), // the outbox sends one at a time: a hung push must not hold up email
    headers: { "Content-Type": "application/json", Accept: "application/json", ...(process.env.EXPO_ACCESS_TOKEN ? { Authorization: `Bearer ${process.env.EXPO_ACCESS_TOKEN}` } : {}) },
    body: JSON.stringify(tokens.map((t) => ({ to: t.token, title: p.title, body: p.body, data: { url: p.url }, sound: "default", priority: "high", ttl: 24 * 3600, ...(p.tag ? { collapseId: p.tag } : {}) }))),
  });
  if (!res.ok) return { sent: 0, failed: new Error(`Expo push ${res.status}: ${(await res.text()).slice(0, 300)}`) };
  const tickets = ((await res.json()) as { data?: { status: string; message?: string; details?: { error?: string } }[] }).data ?? [];
  const gone = tokens.filter((_, i) => tickets[i]?.details?.error === "DeviceNotRegistered");
  if (gone.length) await db.appPushToken.deleteMany({ where: { id: { in: gone.map((t) => t.id) } } });
  const bad = tickets.find((t) => t.status !== "ok" && t.details?.error !== "DeviceNotRegistered");
  return { sent: tickets.filter((t) => t.status === "ok").length, failed: bad ? new Error(bad.message ?? "Expo push failed") : null };
}

/** Send one outbox push to every device of its person (browsers and app phones). Gone devices are removed; a push no device took is retried. */
export async function sendPush(m: EmailMessage, maxAttempts: number) {
  const done = (data: Prisma.EmailMessageUpdateInput) => db.emailMessage.update({ where: { id: m.id }, data });
  const key = pushPublicKey();
  const who = { userId: m.entityId ?? "", user: { active: true } };
  const [subs, tokens] = await Promise.all([key ? db.pushSubscription.findMany({ where: who }) : [], db.appPushToken.findMany({ where: who })]);
  if (!subs.length && !tokens.length) return done({ status: "SUPPRESSED", lastError: key || tokens.length ? "no devices" : "push not configured" });
  try {
    const p = await pushPayload(m);
    let sent = 0, failed: unknown = null;
    if (subs.length && key) {
      const payload = JSON.stringify(p);
      webpush.setVapidDetails(process.env.VAPID_SUBJECT!, key, process.env.VAPID_PRIVATE_KEY!);
      const results = await Promise.allSettled(subs.map((s) => webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 24 * 3600, urgency: "high" })));
      const status = (r: PromiseSettledResult<unknown>) => (r.status === "rejected" ? (r.reason as { statusCode?: number })?.statusCode ?? 0 : 200);
      const gone = subs.filter((_, i) => GONE.includes(status(results[i])));
      if (gone.length) await db.pushSubscription.deleteMany({ where: { id: { in: gone.map((s) => s.id) } } });
      sent += results.filter((r) => r.status === "fulfilled").length;
      failed = (results.find((r, i) => r.status === "rejected" && !GONE.includes(status(results[i]))) as PromiseRejectedResult | undefined)?.reason ?? null;
    }
    const app = await sendExpo(tokens, p).catch((e: unknown) => ({ sent: 0, failed: e }));
    sent += app.sent;
    failed ??= app.failed;
    // ponytail: one device taking it counts as sent, so a second device that failed for a moment misses this one; per-device rows if that matters.
    if (sent) return done({ status: "SENT", sentAt: new Date(), lastError: null });
    if (!failed) return done({ status: "SUPPRESSED", lastError: "no devices" });
    throw failed;
  } catch (e) {
    console.error(`push ${m.id} (${m.template}) failed`, e);
    return done({
      status: m.attempts >= maxAttempts ? "FAILED" : "QUEUED", lastError: String((e as { body?: string })?.body || e).slice(0, 1000),
      nextAttemptAt: new Date(Date.now() + Math.min(2 ** m.attempts, 120) * 60_000),
    });
  }
}
