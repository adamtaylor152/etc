// Text message bodies. Short, plain, signed "- etc." Links are minted at send time (no raw tokens stored).
import { dateOnly, dayWord, todayLocal } from "../dates";
import { db } from "../db";
import { env } from "../env";
import { routeEnds } from "../routing";
import { travelMatrix } from "../routing-matrix";
import { etaWindow } from "../routing/eta";
import { mintToken } from "../tokens";
import { beforeAfter, PHOTOS } from "../before-after";
import { autoPayPending } from "../billing/autopay";
import { visitInvoice } from "../ops/visit-invoice";
import { money } from "../money";
import { addOns, dollars } from "../ops/drive-size";
import { iceMeltPrice } from "../ops/visit-charges";
import { prettyDate } from "../dates";
import { dayCount, dayLines } from "../runner";
import { smsMeta, smsText, type SmsKey } from "./wording";
import { skipNotice } from "../status/visit";

/** The emails a job can send again. */
export const JOB_MESSAGES = ["booking.confirmation", "visit.scheduled", "visit.reminder", "storm.heads_up", "visit.on_my_way", "visit.done", "visit.skipped"] as const;
export type JobMessageKind = (typeof JOB_MESSAGES)[number];
const LINK_WORDS: Record<JobMessageKind, string> = {
  "booking.confirmation": "here's your etc. booking confirmation", "visit.scheduled": "you're booked with etc. Here are the details", "visit.reminder": "a reminder of your etc. visit",
  "storm.heads_up": "snow day! You're on our route today", "visit.on_my_way": "the etc. crew is on the way", "visit.done": "your etc. visit is all done. Photos and details", "visit.skipped": "we couldn't do your visit today. Here's why and what's next",
};

type Ctx = { businessId: string };
const first = (n: string) => n.trim().split(" ")[0] || "there";
/** A text the owner can reword (Settings › Messages): the template supplies the values, wording.ts has the built-in words. */
const worded = (key: SmsKey, vars: Record<string, string>) => ({ key, vars });

/**
 * The before & after video, made before a text links to the "all done" page: that page shows one only once it's made
 * (it never waits), and a client with no email has no email to make it.
 */
async function videoReady(visitId: string) {
  const v = await db.visit.findUniqueOrThrow({ where: { id: visitId }, include: { attachments: PHOTOS } });
  await beforeAfter(v, v.attachments);
}

/** What's still owing on a done visit's invoice and how to pay it, as the email says it: " $35 to pay: e-Transfer to …". Empty when nothing is (none yet, paid, or a card charging itself). */
async function toPay(businessId: string, v: { id: string; jobId: string; isRedo: boolean; job: { client: { cardLast4: string | null } } }) {
  const inv = await visitInvoice(db, businessId, v), owe = inv?.status === "AWAITING_PAYMENT" ? inv.totalCents - inv.amountPaidCents : 0;
  if (owe <= 0 || (inv!.autoPayOn && autoPayPending(inv!.autoPayState) && v.job.client.cardLast4)) return "";
  const etransfer = (await db.business.findUnique({ where: { id: businessId }, select: { etransferEmail: true } }))?.etransferEmail || env.etransferEmail;
  return ` ${dollars(owe)} to pay: ${etransfer ? `e-Transfer to ${etransfer} with ${inv!.etransferRef} in the message, or cash to the crew.` : "cash to the crew."}`;
}

/**
 * ", arriving around 9:00–9:30 a.m." for a visit the crew just set off to, or "" when we can't say honestly: only with
 * real road times (never the straight-line guess), from where the crew last finished today (else their start point).
 */
export async function arrival(v: { id: string; businessId: string; enRouteAt: Date | null; scheduledDate: Date | null; property: { lat: number | null; lng: number | null }; assignees: { userId: string }[] }) {
  if (!v.enRouteAt || v.property.lat == null || v.property.lng == null) return "";
  const crew = v.assignees.map((a) => a.userId);
  const last = await db.visit.findFirst({
    where: { businessId: v.businessId, id: { not: v.id }, state: "COMPLETED", completedAt: { gte: new Date(v.enRouteAt.getTime() - 3 * 3_600_000), lte: v.enRouteAt }, ...(crew.length ? { assignees: { some: { userId: { in: crew } } } } : {}) },
    orderBy: { completedAt: "desc" }, select: { property: { select: { lat: true, lng: true } } },
  });
  const from = last?.property.lat != null && last.property.lng != null ? { lat: last.property.lat, lng: last.property.lng } : (await routeEnds(v.businessId, crew[0])).start;
  const m = await travelMatrix([from, { lat: v.property.lat, lng: v.property.lng }]);
  const min = m.minutes[0][1];
  return m.road && min <= 90 ? `, arriving around ${etaWindow(new Date(v.enRouteAt.getTime() + min * 60_000))}` : "";
}

export const smsTemplates = {
  "sms.on_my_way": async (p: { visitId: string }) => {
    const v = await db.visit.findUniqueOrThrow({ where: { id: p.visitId }, include: { job: { include: { client: true } }, property: true, assignees: { select: { userId: true } } } });
    return worded("sms.on_my_way", { first_name: first(v.job.client.firstName), address: v.property.formatted.split(",")[0], arrival: await arrival(v) });
  },
  "sms.visit_done": async (p: { visitId: string }, ctx: Ctx) => {
    const v = await db.visit.findUniqueOrThrow({ where: { id: p.visitId }, include: { job: { include: { client: true } }, property: true } });
    const payment = await toPay(ctx.businessId, v);
    // No email to get "all done" by: the link opens that email as a page instead (photos, receipt, pay button), not just the photos.
    const c = v.job.client, emailed = !!c.email.trim() && !c.emailBouncedAt;
    if (!emailed) await videoReady(v.id);
    const link = emailed ? `${env.appUrl}/v/${await mintToken(db, ctx.businessId, "VISIT_REPORT", { visitId: v.id, clientId: c.id })}`
      : `${env.appUrl}/e/${await mintToken(db, ctx.businessId, "MESSAGE_VIEW", { visitId: v.id, clientId: c.id, redirectPath: "visit.done" })}`;
    return worded("sms.visit_done", { first_name: first(c.firstName), address: v.property.formatted.split(",")[0], payment, link });
  },
  "sms.storm_heads_up": async (p: { visitId: string }) => {
    const v = await db.visit.findUniqueOrThrow({ where: { id: p.visitId }, include: { job: { include: { client: true } }, property: true } });
    return worded("sms.storm_heads_up", { first_name: first(v.job.client.firstName), address: v.property.formatted.split(",")[0] });
  },
  // Once, when someone ticks "text me" on the booking form (carriers and RCS review expect a confirmation).
  "sms.review_request": async (p: { clientId: string; reviewId: string; followUp?: boolean }, ctx: Ctx) => {
    const c = await db.client.findUniqueOrThrow({ where: { id: p.clientId } });
    const raw = await mintToken(db, ctx.businessId, "REVIEW", { clientId: c.id, redirectPath: p.reviewId });
    if (p.followUp) return `Hi ${first(c.firstName)}, got 30 seconds to tell us how we did? ${env.appUrl}/r/${raw} We won't ask again. - etc.`;
    return worded("sms.review_request", { first_name: first(c.firstName), link: `${env.appUrl}/r/${raw}` });
  },
  // A storm gave the visit a one-time shovel was waiting for to the address's every-snowfall plan (ops/storms.ts supersede).
  "sms.booking_replaced": async (p: { jobId: string }) => {
    const j = await db.job.findUniqueOrThrow({ where: { id: p.jobId }, include: { client: true, property: true } });
    return worded("sms.booking_replaced", { first_name: first(j.client.firstName), address: j.property.formatted.split(",")[0] });
  },
  "sms.visit_skipped": async (p: { visitId: string }) => {
    const v = await db.visit.findUniqueOrThrow({ where: { id: p.visitId }, include: { job: { include: { client: true } }, property: true } });
    const n = skipNotice(v.skipReason)!;
    return `Hi ${first(v.job.client.firstName)}, we came by ${v.property.formatted.split(",")[0]} but ${n.what}. No charge for this visit. ${n.next} - etc.`;
  },
  // To whoever called and got no answer (maybe not a client yet). Once per number per day; see ops/calls.ts.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- no props, but enqueueSms needs a props type
  "sms.missed_call": async (_p: Record<string, never>) => `Sorry we missed your call! Reply here by text, or book at ${env.siteUrl}/book.html - etc. (Reply STOP to opt out)`,
  // Asked for on a call with the phone assistant (ops/voice.ts): their client page, where they see visits and pay by card.
  "sms.hub_link": async (p: { clientId: string }, ctx: Ctx) => {
    const c = await db.client.findUniqueOrThrow({ where: { id: p.clientId } });
    return `Hi ${first(c.firstName)}, here's your etc. page for visits, invoices and card payments: ${env.appUrl}/hub/${await mintToken(db, ctx.businessId, "CLIENT_HUB", { clientId: c.id })} - etc.`;
  },
  // Sent by hand from a job (ops/job-messages.ts): one of its emails as a web page.
  "sms.email_link": async (p: { kind: JobMessageKind; clientId: string; visitId?: string; requestId?: string }, ctx: Ctx) => {
    const c = await db.client.findUniqueOrThrow({ where: { id: p.clientId } });
    const raw = await mintToken(db, ctx.businessId, "MESSAGE_VIEW", { clientId: c.id, visitId: p.visitId, requestId: p.requestId, redirectPath: p.kind });
    // "All done" by hand says what's owing too, as the automatic one does.
    if (p.kind === "visit.done" && p.visitId) {
      await videoReady(p.visitId);
      const v = await db.visit.findUniqueOrThrow({ where: { id: p.visitId }, include: { job: { include: { client: true } } } });
      return `Hi ${first(c.firstName)}, your etc. visit is all done.${await toPay(ctx.businessId, v)} Photos and details: ${env.appUrl}/e/${raw} - etc.`;
    }
    return `Hi ${first(c.firstName)}, ${LINK_WORDS[p.kind]}: ${env.appUrl}/e/${raw} - etc.`;
  },
  // Asked for with the assistant: photos for a quote.
  "sms.photo_link": async (p: { requestId: string }, ctx: Ctx) => {
    const r = await db.request.findUniqueOrThrow({ where: { id: p.requestId }, include: { client: true } });
    return `Hi ${first(r.client.firstName)}, send us photos for your quote here: ${env.appUrl}/u/${await mintToken(db, ctx.businessId, "PHOTO_UPLOAD", { requestId: r.id, clientId: r.clientId })} - etc.`;
  },
  // Booked on a call with the assistant: the booking in writing, since most phone bookings have no email. Goes only to a number on the account.
  "sms.booking_confirmed": async (p: { requestId: string; tomorrow?: boolean; waits?: boolean }, ctx: Ctx) => {
    const r = await db.request.findUniqueOrThrow({ where: { id: p.requestId }, include: { client: true, property: true } });
    return `Hi ${first(r.client.firstName)}, you're booked with etc.: ${r.title}${r.property ? ` at ${r.property.formatted.split(",")[0]}` : ""}${r.estimateText ? `, estimate ${r.estimateText}` : ""}.${p.tomorrow ? " First visit tomorrow: the crew has already been through your area today." : p.waits ? ` It waits for the next snowfall: we've already cleared your driveway for this one. To have us back sooner, call ${env.phone}.` : ""} Terms: ${env.siteUrl}/terms.html. Your page: ${env.appUrl}/hub/${await mintToken(db, ctx.businessId, "CLIENT_HUB", { clientId: r.clientId })} - etc.`;
  },
  // A booking with the phone assistant that was cut off. clientId only when the number is on that client's account.
  "sms.finish_booking": async (p: { clientId?: string }, ctx: Ctx) =>
    `Looks like we got cut off! Finish your booking here: ${p.clientId ? `${env.appUrl}/hub/${await mintToken(db, ctx.businessId, "CLIENT_HUB", { clientId: p.clientId })}/order` : `${env.siteUrl}/book.html`} or reply here - etc. (Reply STOP to opt out)`,
  "sms.visit_reminder": async (p: { visitId: string }, ctx: Ctx) => {
    const v = await db.visit.findUniqueOrThrow({ where: { id: p.visitId }, include: { job: { include: { client: true } }, property: true } });
    const raw = await mintToken(db, ctx.businessId, "VISIT_CONFIRM", { visitId: v.id, clientId: v.job.clientId });
    return worded("sms.visit_reminder", { first_name: first(v.job.client.firstName), address: v.property.formatted.split(",")[0], day: dayWord(dateOnly(v.scheduledDate) ?? todayLocal()), link: `${env.appUrl}/c/${raw}` });
  },
  "sms.price_change": async (p: { jobId: string }, ctx: Ctx) => {
    const job = await db.job.findUniqueOrThrow({ where: { id: p.jobId }, include: { client: true, property: true, lineItems: true } });
    const pend = job.pendingPrice as { base: number; walk: number } | null;
    const raw = await mintToken(db, ctx.businessId, "PRICE_CHANGE", { jobId: job.id, clientId: job.clientId });
    const price = pend ? `${dollars(pend.base + pend.walk + addOns(job, await iceMeltPrice(db, ctx.businessId)).cents)}${job.kind === "SNOW_PLAN" ? " per snowfall" : ""}` : "a new price";
    return worded("sms.price_change", { first_name: first(job.client.firstName), address: job.property.formatted.split(",")[0], price, link: `${env.appUrl}/p/${raw}` });
  },
  // Same tokenized link as the quote email; the title is kept short so the link is never clipped off the end.
  "sms.quote": async (p: { quoteId: string; followUp?: boolean }, ctx: Ctx) => {
    const q = await db.quote.findUniqueOrThrow({ where: { id: p.quoteId }, include: { client: true } });
    const url = `${env.appUrl}/q/${await mintToken(db, ctx.businessId, "QUOTE", { quoteId: q.id, clientId: q.clientId })}`;
    const what = (q.title ?? "your job").slice(0, 60);
    return worded(p.followUp ? "sms.quote_follow_up" : "sms.quote", { first_name: first(q.client.firstName), quote_title: what, total: money(q.totalCents), link: url });
  },
  "sms.campaign": async (p: { campaignId: string; clientId: string }) => {
    const c = await db.campaign.findUniqueOrThrow({ where: { id: p.campaignId } });
    return `${(c.smsBody ?? "").trim()} Reply STOP to opt out.`;
  },
  "sms.referral_thanks": async (p: { clientId: string; cents: number }) => {
    const c = await db.client.findUniqueOrThrow({ where: { id: p.clientId } });
    return worded("sms.referral_thanks", { first_name: first(c.firstName), amount: `$${(p.cents / 100).toFixed(0)}` });
  },
  // To someone on the team (not a client): their day changed. Built at send time; never prices.
  "sms.crew_assignment": async (p: { userId: string; date: string }, ctx: Ctx) => {
    const day = await dayLines(ctx.businessId, p.userId, p.date);
    const first = day.stops[0] ?? day.tasks[0];
    return `etc. crew: your work for ${prettyDate(p.date)} was updated (${dayCount(day)}). ${env.appUrl}/run?date=${p.date}${first ? ` First: ${first}` : ""}`;
  },
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- no props, but enqueueSms needs a props type
  "sms.opt_in": async (_p: Record<string, never>) => "You're signed up for etc. booking texts. Reply STOP to stop, HELP for help.",
} satisfies Record<string, (p: never, ctx: Ctx) => Promise<string | ReturnType<typeof worded>>>;

export type SmsTemplateName = keyof typeof smsTemplates;

/** The text to send. Rewordable ones use the owner's wording when there is one, with the parts a text can't go without put back. */
export async function renderSms(template: SmsTemplateName, props: unknown, ctx: Ctx) {
  const t = smsTemplates[template] as ((p: unknown, ctx: Ctx) => Promise<string | ReturnType<typeof worded>>) | undefined;
  if (!t) throw new Error(`unknown sms template ${template}`);
  const out = await t(props, ctx);
  if (typeof out === "string") return out;
  const o = await db.emailTemplateOverride.findFirst({ where: { businessId: ctx.businessId, template: out.key, enabled: true }, select: { body: true } });
  if (!o?.body?.trim() || !smsMeta(out.key)) return smsText(out.key, null, out.vars);
  const biz = await db.business.findUniqueOrThrow({ where: { id: ctx.businessId }, select: { name: true, phone: true } });
  return smsText(out.key, o.body, { ...out.vars, business_name: biz.name, business_phone: biz.phone ?? env.phone });
}
