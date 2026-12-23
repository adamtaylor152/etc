// Every email the app sends. The outbox stores {template, props}; links that sign someone in are minted
// at send time so raw tokens never sit in the database.
import type { ReactElement } from "react";
import { BookingConfirmation, OwnerNewBooking, type BookingEmailProps } from "@/emails/booking";
import { AppCode, OwnerLogin } from "@/emails/login";
import { AutoPayFailed, InvoiceSent, OwnerPaymentReceived, PaymentReceipt, RefundReceipt, StatementEmail, type InvoiceEmailData } from "@/emails/invoice";
import { autoPayPending, cardLabel, declineText } from "../billing/autopay";
import { HubLink, OwnerNotice, PlanRenewal, PriceChange, QuoteApproved, QuoteSent, type QuoteEmailData } from "@/emails/quote";
import { DailyDigest, ReviewRequest, VisitScheduled } from "@/emails/schedule";
import { BookingReplaced, OnMyWay, OwnerSnowAlert, StormHeadsUp, VisitSkipped } from "@/emails/snow";
import { carriedInvoice, type DoneProps } from "../ops/visit-invoice";
import { skipNotice } from "../status/visit";
import { OwnerPhotosUploaded, PhotoUploadRequest, VisitDone } from "@/emails/visit";
import { beforeAfter, PHOTOS } from "../before-after";
import { tipOptions } from "../billing/adjustments";
import { carsPlanned, parseOverrides } from "../billing/charges";
import { invoiceTotals } from "../billing/invoice";
import { parseSettings } from "../settings";
import { money } from "../money";
import { stripeEnabled } from "../stripe";
import { dateOnly, dayWord, prettyDate, todayLocal, toDbDate, TZ } from "../dates";
import { signedMediaPath } from "../media";
import { clientName } from "../queries";
import { dayCount, dayLines } from "../runner";
import { db } from "../db";
import { renewable } from "../ops/jobs";
import { CampaignEmail } from "@/emails/campaign";
import { clickUrl, openPixelUrl, RENEW_LINK, unsubscribeUrl, type Block } from "../ops/campaigns";
import { env } from "../env";
import { childToken, mintAppCode, mintToken } from "../tokens";
import type { LinkToken, TokenPurpose } from "@/generated/prisma/client";
import { parseTiers } from "../snow/tiers";
import { optionLines, optionTotals, quoteOptions } from "../status/quote";
import { addOns, currentCharge, dollars, SIZES, type Pending } from "../ops/drive-size";
import { iceMeltPrice } from "../ops/visit-charges";
import { invoicePdf, quotePdf, statementPdf, type PdfFile } from "../pdf/documents";
import { loadStatement, type StatementRange } from "../statement";
import { samples } from "./samples";
import type { EmailKey, Wording } from "./wording";

/** `view`: shown as a web page under this link (ops/job-messages.ts), not sent. */
type Ctx = { businessId: string; to: string; view?: LinkToken };
/** A link in a client email. On the web page it hangs off the link the page was opened with: the same one each view, gone when that is. */
const linkIn = (ctx: Pick<Ctx, "businessId" | "view">, purpose: TokenPurpose, refs: Parameters<typeof mintToken>[3]) =>
  ctx.view ? childToken(db, ctx.view, purpose, refs!) : mintToken(db, ctx.businessId, purpose, refs);
// attachments: PDFs made at send time, like the body (the outbox row only stores {template, props}).
type Template<P> = { subject: (p: P) => string; render: (p: P, ctx: Ctx) => Promise<ReactElement>; attachments?: (p: P, ctx: Ctx) => Promise<(PdfFile | null)[]> };

const ownerLogin: Template<{ userId: string; next: string }> = {
  subject: () => "Sign in to etc. CRM",
  async render(p, ctx) {
    const raw = await mintToken(db, ctx.businessId, "LOGIN", { userId: p.userId, redirectPath: p.next });
    return <OwnerLogin url={`${env.appUrl}/auth/go?t=${raw}`} />;
  },
};

// The phone app's sign-in code, for crew and owners. Minted at send time, like the link above.
const teamAppCode: Template<{ userId: string }> = {
  subject: () => "Your etc. app sign-in code",
  render: async (p, ctx) => <AppCode code={await mintAppCode(db, ctx.businessId, p.userId)} />,
};

type OwnerBooking = { requestId: string; badge: string; booking: BookingEmailProps };
const ownerNewBooking: Template<OwnerBooking> = {
  subject: (p) => `New booking #${p.booking.number}: ${p.booking.name}, ${p.booking.services.join(", ")}`,
  async render(p, ctx) {
    const path = `/requests/${p.requestId}`;
    // Owners get a personal sign-in link; anyone else on the Cc list gets a link that needs a login.
    const user = await db.user.findFirst({ where: { businessId: ctx.businessId, email: ctx.to.toLowerCase(), active: true } });
    const crmUrl = user
      ? `${env.appUrl}/auth/go?t=${await mintToken(db, ctx.businessId, "OWNER_DEEP_LINK", { userId: user.id, redirectPath: path })}`
      : `${env.appUrl}${path}`;
    return <OwnerNewBooking {...p.booking} crmUrl={crmUrl} badge={p.badge} />;
  },
};

type Confirmation = BookingEmailProps & { requestId?: string; wantsPhotos?: boolean };
const bookingConfirmation: Template<Confirmation> = {
  subject: () => "We got your booking. Thanks from Silas & etc.!",
  async render(p, ctx) {
    // Something needs quoting: give them a link to send photos (minted now, so no raw token is stored).
    const uploadUrl = p.wantsPhotos && p.requestId
      ? `${env.appUrl}/u/${await linkIn(ctx, "PHOTO_UPLOAD", { requestId: p.requestId })}` : undefined;
    return <BookingConfirmation {...p} uploadUrl={uploadUrl} />;
  },
};

const ownerPhotosUploaded: Template<{ requestId: string; number: number }> = {
  subject: (p) => `Photos added to request #${p.number}`,
  async render(p, ctx) {
    const user = await db.user.findFirst({ where: { businessId: ctx.businessId, email: ctx.to.toLowerCase(), active: true } });
    const path = `/requests/${p.requestId}`;
    const url = user ? `${env.appUrl}/auth/go?t=${await mintToken(db, ctx.businessId, "OWNER_DEEP_LINK", { userId: user.id, redirectPath: path })}` : `${env.appUrl}${path}`;
    return <OwnerPhotosUploaded number={p.number} url={url} />;
  },
};

/** "24 min", "1 h 5 min": how long the crew was there, when they tapped Arrived and it's believable. */
const onSite = (from: Date | null, to: Date | null) => {
  const m = from && to ? Math.round((to.getTime() - from.getTime()) / 60_000) : 0;
  return m < 2 || m > 12 * 60 ? null : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
};

const visitDone: Template<DoneProps> = {
  subject: () => "All done! Your before & after from etc.",
  async render(p, ctx) {
    const v = await db.visit.findUniqueOrThrow({
      where: { id: p.visitId },
      include: { job: { include: { client: true, lineItems: true } }, property: true, extras: true, attachments: PHOTOS },
    });
    const asked = carsPlanned(v.job, { ...v, overrides: parseOverrides(v.lineOverrides) }, v.extras), cars = Math.min(asked, v.carsCleared ?? asked);
    const report = await linkIn(ctx, "VISIT_REPORT", { visitId: v.id, clientId: v.job.clientId });
    const inv = await carriedInvoice(db, ctx.businessId, p, v);
    // Made here if it isn't yet, page or email: a link texted to a client with no email has no email to make it first.
    const video = await beforeAfter(v, v.attachments);
    const snow = v.job.kind === "SNOW_PLAN" || v.job.title.startsWith("Snow"), mins = onSite(v.arrivedAt, v.completedAt);
    return (
      <VisitDone
        name={clientName(v.job.client)} address={v.property.formatted.split(",")[0]} when={prettyDate(v.completedAt ? todayLocal(v.completedAt) : dateOnly(v.scheduledDate))}
        what={snow ? "Snow clearing" : v.job.title} snow={snow} art={`${env.appUrl}/email`}
        stats={[
          ...(v.depthCm ? [{ label: "of snow cleared", value: `${v.depthCm} cm` }] : []),
          ...(mins ? [{ label: "on site", value: mins }] : []),
          ...(v.completedAt ? [{ label: "finished", value: v.completedAt.toLocaleTimeString("en-CA", { timeZone: TZ, hour: "numeric", minute: "2-digit" }) }] : []),
          ...(v.iceMeltApplied ? [{ label: "ice melt", value: "Done" }] : []),
          ...(cars ? [{ label: `car${cars === 1 ? "" : "s"} cleaned off`, value: String(cars) }] : []),
        ]}
        photos={v.attachments.map((a) => ({ kind: a.kind as "BEFORE" | "AFTER", url: env.appUrl + signedMediaPath(a.id, "md") }))}
        video={video && { gif: env.appUrl + video.gif, upright: video.upright, playable: !!video.mp4 }}
        reportUrl={`${env.appUrl}/v/${report}`} site={env.siteUrl} phone={env.phone}
        d={inv && await invoiceData(inv.id, ctx.businessId, ctx.view)} paid={inv?.status === "PAID"}
      />
    );
  },
  attachments: async (p, ctx) => {
    const inv = await carriedInvoice(db, ctx.businessId, p, await db.visit.findUniqueOrThrow({ where: { id: p.visitId }, select: { id: true, jobId: true, isRedo: true } }));
    // Only once it's paid: an unpaid invoice's PDF says how to e-Transfer it, and people who follow that never see the tip.
    return inv?.status === "PAID" ? [await invoicePdf(inv.id, ctx.businessId)] : [];
  },
};

const photoUploadRequest: Template<{ requestId: string; name: string; services: string[] }> = {
  subject: () => "Send us a few photos for your quote",
  async render(p, ctx) {
    const raw = await mintToken(db, ctx.businessId, "PHOTO_UPLOAD", { requestId: p.requestId });
    return <PhotoUploadRequest name={p.name} services={p.services} url={`${env.appUrl}/u/${raw}`} site={env.siteUrl} phone={env.phone} />;
  },
};

async function invoiceData(invoiceId: string, businessId: string, view?: LinkToken): Promise<InvoiceEmailData> {
  const inv = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { client: true, lineItems: { orderBy: { sortOrder: "asc" } } } });
  const biz = await db.business.findUniqueOrThrow({ where: { id: businessId } });
  const t = invoiceTotals([inv.subtotalCents], inv.discountCents, biz);
  const raw = await linkIn({ businessId, view }, "INVOICE", { invoiceId: inv.id, clientId: inv.clientId });
  const owing = inv.status === "AWAITING_PAYMENT" && inv.totalCents > inv.amountPaidCents;
  const tips = owing && inv.kind === "STANDARD" && parseSettings(biz.settings).tipsEnabled ? tipOptions(inv.totalCents) : [];
  return {
    tips: tips.map((t) => ({ pct: t.pct, amount: money(t.cents), url: `${env.appUrl}/i/${raw}?tip=${t.pct}#pay` })),
    name: clientName(inv.client), number: inv.number, subject: inv.subject ?? "Services", issued: prettyDate(dateOnly(inv.issuedOn) ?? todayLocal()),
    due: prettyDate(dateOnly(inv.dueOn) ?? todayLocal()),
    lines: inv.lineItems.map((l) => ({ name: (Number(l.quantity) !== 1 ? `${l.name} × ${Number(l.quantity)}` : l.name) + (l.description ? ` (${l.description})` : ""), date: prettyDate(dateOnly(l.serviceDate)), amount: money(l.totalCents) })),
    total: money(inv.totalCents), discount: inv.discountCents ? money(inv.discountCents) : null, message: inv.message, paid: inv.amountPaidCents ? money(inv.amountPaidCents) : null, balance: money(Math.max(0, inv.totalCents - inv.amountPaidCents)),
    taxNote: biz.taxRegistered ? (t.taxIncluded ? `Includes ${biz.taxName} of ${money(inv.taxCents)}` : `${biz.taxName} ${money(inv.taxCents)} included in total`) + (biz.taxNumber ? ` · ${biz.taxName} #${biz.taxNumber}` : "") : null,
    payUrl: `${env.appUrl}/i/${raw}`, etransferEmail: biz.etransferEmail || env.etransferEmail, etransferRef: inv.etransferRef,
    cardEnabled: stripeEnabled(), site: env.siteUrl, phone: env.phone,
    autoPay: inv.status === "AWAITING_PAYMENT" && autoPayPending(inv.autoPayState) && inv.autoPayOn && inv.client.cardLast4
      ? { card: cardLabel(inv.client, " ending ")!, on: prettyDate(dateOnly(inv.autoPayOn)), retry: inv.autoPayState === "RETRYING" } : null,
  };
}

/** Whether an email to `to` may carry the client's hub link: only when it goes to the client's own address. Pure, unit-tested. */
export const hubLinkFor = (to: string, clientEmail: string) => !!clientEmail && to.trim().toLowerCase() === clientEmail.trim().toLowerCase();

const autoPayFailed: Template<{ invoiceId: string; card: string; code: string; retryOn: string | null; needsAction: boolean }> = {
  subject: (p) => (p.needsAction ? "Please approve your etc. payment" : "We couldn't charge your card for your etc. invoice"),
  async render(p, ctx) {
    const d = await invoiceData(p.invoiceId, ctx.businessId);
    const inv = await db.invoice.findUniqueOrThrow({ where: { id: p.invoiceId }, select: { clientId: true, client: { select: { email: true } } } });
    // The hub is the whole account (plan, card, orders): only the client's own address gets it. A billing contact (an
    // accountant, a property manager) gets this invoice's page, which is in the email already.
    const hub = hubLinkFor(ctx.to, inv.client.email) ? `${env.appUrl}/hub/${await mintToken(db, ctx.businessId, "CLIENT_HUB", { clientId: inv.clientId })}` : null;
    return <AutoPayFailed d={d} card={p.card.replace(" •••• ", " ending ")} why={declineText(p.code)} retryOn={p.retryOn ? prettyDate(p.retryOn) : null} needsAction={p.needsAction} hubUrl={hub} />;
  },
};

const invoiceSent: Template<{ invoiceId: string }> = {
  subject: () => "Your invoice from etc.",
  async render(p, ctx) { return <InvoiceSent d={await invoiceData(p.invoiceId, ctx.businessId)} />; },
  attachments: async (p, ctx) => [await invoicePdf(p.invoiceId, ctx.businessId)],
};

const invoiceReminder: Template<{ invoiceId: string; n: 1 | 2 }> = {
  subject: (p) => (p.n === 1 ? "Friendly reminder: your etc. invoice" : "Second reminder: your etc. invoice"),
  async render(p, ctx) { return <InvoiceSent d={await invoiceData(p.invoiceId, ctx.businessId)} reminder={p.n} />; },
  attachments: async (p, ctx) => [await invoicePdf(p.invoiceId, ctx.businessId)],
};

const METHOD: Record<string, string> = { CASH: "cash", ETRANSFER: "e-Transfer", CARD: "card", CHEQUE: "cheque", OTHER: "payment" };
const paymentReceipt: Template<{ paymentId: string }> = {
  subject: () => "Receipt from etc. Thank you!",
  async render(p, ctx) {
    const pay = await db.payment.findUniqueOrThrow({ where: { id: p.paymentId }, include: { invoice: true } });
    // An overpayment's extra sits in account credit; a card tip rides on the payment. The receipt says so.
    const kept = (await db.clientCredit.aggregate({ where: { paymentId: pay.id }, _sum: { amountCents: true } }))._sum.amountCents ?? 0;
    const extra = [pay.tipCents ? `Thank you for the ${money(pay.tipCents)} tip!` : "", kept ? `The extra ${money(kept)} you sent is saved as credit toward your next invoice.` : ""].filter(Boolean).join(" ");
    return (
      <PaymentReceipt d={await invoiceData(pay.invoiceId, ctx.businessId)} amount={money(pay.amountCents)} method={METHOD[pay.method]}
        when={prettyDate(todayLocal(pay.receivedAt))} paidInFull={pay.invoice.amountPaidCents >= pay.invoice.totalCents} extra={extra || undefined} />
    );
  },
  // The invoice goes to the client by itself here, once they've paid: before that only the office sends it (from the job or the invoice).
  attachments: async (p, ctx) => [await invoicePdf((await db.payment.findUniqueOrThrow({ where: { id: p.paymentId }, select: { invoiceId: true } })).invoiceId, ctx.businessId)],
};

const paymentRefund: Template<{ paymentId: string; amountCents: number }> = {
  subject: () => "Your refund from etc.",
  async render(p, ctx) {
    const pay = await db.payment.findUniqueOrThrow({ where: { id: p.paymentId } });
    const how = pay.method === "CARD" ? "to your card (allow 5 to 10 business days for it to show)" : pay.method === "ETRANSFER" ? "by e-Transfer" : pay.method === "CASH" ? "in cash" : "";
    return <RefundReceipt d={await invoiceData(pay.invoiceId, ctx.businessId)} amount={money(p.amountCents)} how={how} when={prettyDate(todayLocal())} />;
  },
};

const clientStatement: Template<{ clientId: string } & StatementRange> = {
  subject: () => "Your statement from etc.",
  async render(p, ctx) {
    const s = await loadStatement(ctx.businessId, p.clientId, p);
    if (!s) throw new Error("statement: client not found");
    return <StatementEmail name={clientName(s.client)} balance={money(s.st.balanceCents)} owing={s.st.balanceCents > 0} period={s.since ? `Since ${prettyDate(dateOnly(s.since))}` : "All history"}
      etransferEmail={s.biz.etransferEmail || env.etransferEmail} site={env.siteUrl} phone={env.phone} />;
  },
  attachments: async (p, ctx) => [await statementPdf(p.clientId, ctx.businessId, p)],
};

const ownerPaymentReceived: Template<{ paymentId: string }> = {
  subject: () => "Payment received",
  async render(p, ctx) {
    const pay = await db.payment.findUniqueOrThrow({ where: { id: p.paymentId }, include: { invoice: true, client: true } });
    const user = await db.user.findFirst({ where: { businessId: ctx.businessId, email: ctx.to.toLowerCase(), active: true } });
    const path = `/invoices/${pay.invoiceId}`;
    const url = user ? `${env.appUrl}/auth/go?t=${await mintToken(db, ctx.businessId, "OWNER_DEEP_LINK", { userId: user.id, redirectPath: path })}` : `${env.appUrl}${path}`;
    return <OwnerPaymentReceived name={clientName(pay.client)} amount={money(pay.amountCents) + (pay.tipCents ? ` + ${money(pay.tipCents)} tip` : "")} number={pay.invoice.number} url={url} />;
  },
};

// A visit was skipped for a reason the client can do something about (Marketing settings: which reasons). The wording is skipNotice().
const visitSkipped: Template<{ visitId: string }> = {
  subject: () => "We couldn't do your etc. visit today",
  async render(p) {
    const v = await db.visit.findUniqueOrThrow({ where: { id: p.visitId }, include: { job: { include: { client: true } }, property: true } });
    const n = skipNotice(v.skipReason)!;
    return <VisitSkipped name={clientName(v.job.client)} address={v.property.formatted} what={n.what} next={n.next} site={env.siteUrl} phone={env.phone} />;
  },
};

// A storm gave the visit a one-time shovel was waiting for to the address's every-snowfall plan (ops/storms.ts supersede). No price.
const bookingReplaced: Template<{ jobId: string }> = {
  subject: () => "Your one-time shovelling is covered by your plan",
  async render(p) {
    const j = await db.job.findUniqueOrThrow({ where: { id: p.jobId }, include: { client: true, property: true } });
    return <BookingReplaced name={clientName(j.client)} address={j.property.formatted.split(",")[0]} site={env.siteUrl} phone={env.phone} />;
  },
};

const visitOnMyWay: Template<{ visitId: string }> = {
  subject: () => "The etc. crew is on the way",
  async render(p) {
    const v = await db.visit.findUniqueOrThrow({ where: { id: p.visitId }, include: { job: { include: { client: true } }, property: true } });
    return <OnMyWay name={clientName(v.job.client)} address={v.property.formatted} site={env.siteUrl} phone={env.phone} />;
  },
};

const stormHeadsUp: Template<{ visitId: string }> = {
  subject: () => "Snow day: you're on our route",
  async render(p) {
    const v = await db.visit.findUniqueOrThrow({ where: { id: p.visitId }, include: { job: { include: { client: true } }, property: true, snowEvent: true } });
    return <StormHeadsUp name={clientName(v.job.client)} address={v.property.formatted} cm={v.snowEvent?.measuredCm ?? null} site={env.siteUrl} phone={env.phone} />;
  },
};

const ownerSnowAlert: Template<{ days: { label: string; cm: number }[]; plans: number }> = {
  subject: (p) => `Snow coming: ${p.plans} plan${p.plans === 1 ? "" : "s"} would trigger`,
  async render(p, ctx) {
    const user = await db.user.findFirst({ where: { businessId: ctx.businessId, email: ctx.to.toLowerCase(), active: true } });
    const url = user ? `${env.appUrl}/auth/go?t=${await mintToken(db, ctx.businessId, "OWNER_DEEP_LINK", { userId: user.id, redirectPath: "/snow" })}` : `${env.appUrl}/snow`;
    return <OwnerSnowAlert days={p.days} plans={p.plans} url={url} />;
  },
};

async function quoteData(quoteId: string, businessId: string): Promise<QuoteEmailData> {
  const q = await db.quote.findUniqueOrThrow({ where: { id: quoteId }, include: { client: true, lineItems: { orderBy: { sortOrder: "asc" } } } });
  const raw = await mintToken(db, businessId, "QUOTE", { quoteId: q.id, clientId: q.clientId });
  // Option sets: until one is chosen, list the common lines and then each option with its full price; after, just what they chose.
  const options = quoteOptions(q.options);
  const chosen = options.find((o) => o.key === q.chosenOption);
  const open = options.length > 0 && !chosen;
  const biz = open ? await db.business.findUniqueOrThrow({ where: { id: q.businessId } }) : null;
  const priced = biz ? options.map((o) => ({ ...o, cents: optionTotals(q.lineItems, q, biz, o.key).totalCents })) : [];
  return {
    name: clientName(q.client), number: q.number, title: q.title ?? "Your quote", message: q.message, validUntil: q.validUntil ? prettyDate(dateOnly(q.validUntil)) : null,
    total: open ? `from ${money(Math.min(...priced.map((o) => o.cents)))}` : money(q.totalCents),
    options: priced.map((o) => ({ name: o.name, total: money(o.cents), recommended: o.recommended })), chosen: chosen?.name,
    lines: (open ? q.lineItems.filter((l) => !l.optionKey) : optionLines(q.lineItems, q.chosenOption)).map((l) => ({ name: Number(l.quantity) !== 1 ? `${l.name} × ${Number(l.quantity)}` : l.name, amount: money(l.totalCents), optional: l.isOptional })),
    url: `${env.appUrl}/q/${raw}`, site: env.siteUrl, phone: env.phone,
  };
}

const quoteSent: Template<{ quoteId: string }> = {
  subject: () => "Your quote from etc.",
  async render(p, ctx) { return <QuoteSent d={await quoteData(p.quoteId, ctx.businessId)} />; },
  attachments: async (p, ctx) => [await quotePdf(p.quoteId, ctx.businessId)],
};
const quoteFollowUp: Template<{ quoteId: string }> = {
  subject: () => "Any questions about your etc. quote?",
  async render(p, ctx) { return <QuoteSent d={await quoteData(p.quoteId, ctx.businessId)} followUp />; },
  attachments: async (p, ctx) => [await quotePdf(p.quoteId, ctx.businessId)],
};
const quoteApproved: Template<{ quoteId: string }> = {
  subject: () => "Quote approved. Thanks from etc.!",
  async render(p, ctx) { return <QuoteApproved d={await quoteData(p.quoteId, ctx.businessId)} />; },
};

const ownerNotice: Template<{ title: string; body: string; path: string }> = {
  subject: (p) => p.title,
  async render(p, ctx) {
    const user = await db.user.findFirst({ where: { businessId: ctx.businessId, email: ctx.to.toLowerCase(), active: true } });
    const url = user ? `${env.appUrl}/auth/go?t=${await mintToken(db, ctx.businessId, "OWNER_DEEP_LINK", { userId: user.id, redirectPath: p.path })}` : `${env.appUrl}${p.path}`;
    return <OwnerNotice title={p.title} body={p.body} url={url} />;
  },
};

// To the person whose day an owner changed (ops/assign-alerts.ts). Built at send time from their day; never prices.
const crewAssignment: Template<{ userId: string; date: string }> = {
  subject: (p) => `Your work for ${prettyDate(p.date)} was updated`,
  async render(p, ctx) {
    const day = await dayLines(ctx.businessId, p.userId, p.date);
    const all = [...day.stops, ...day.tasks];
    const body = all.length ? `On your day now (${dayCount(day)}):\n${all.slice(0, 25).join("\n")}${all.length > 25 ? `\nand ${all.length - 25} more` : ""}` : "Nothing is assigned to you that day now.";
    const url = `${env.appUrl}/auth/go?t=${await mintToken(db, ctx.businessId, "OWNER_DEEP_LINK", { userId: p.userId, redirectPath: `/run?date=${p.date}` })}`;
    return <OwnerNotice title={`Your work for ${prettyDate(p.date)} was updated`} body={body} url={url} />;
  },
};

const priceChange: Template<{ jobId: string }> = {
  subject: () => "Your snow clearing price (please confirm)",
  async render(p, ctx) {
    const job = await db.job.findUniqueOrThrow({ where: { id: p.jobId }, include: { client: true, property: true, lineItems: true } });
    const pend = job.pendingPrice as unknown as Pending;
    const was = currentCharge(job.lineItems), extra = addOns(job, await iceMeltPrice(db, ctx.businessId));
    const raw = await mintToken(db, ctx.businessId, "PRICE_CHANGE", { jobId: job.id, clientId: job.clientId });
    return <PriceChange name={clientName(job.client)} address={job.property.formatted.split(",")[0]} size={SIZES[pend.size].short} was={dollars(was.base + was.walk + extra.cents)} now={dollars(pend.base + pend.walk + extra.cents)} includes={extra.words} plan={job.kind === "SNOW_PLAN"} url={`${env.appUrl}/p/${raw}`} site={env.siteUrl} phone={env.phone} />;
  },
};

const hubLink: Template<{ clientId: string }> = {
  subject: () => "Your etc. page (visits, photos, invoices)",
  async render(p, ctx) {
    const c = await db.client.findUniqueOrThrow({ where: { id: p.clientId } });
    const raw = await mintToken(db, ctx.businessId, "CLIENT_HUB", { clientId: c.id });
    return <HubLink name={clientName(c)} url={`${env.appUrl}/hub/${raw}`} site={env.siteUrl} phone={env.phone} />;
  },
};

async function scheduledEmail(visitId: string, reminder: boolean, ctx: Ctx) {
  const v = await db.visit.findUniqueOrThrow({ where: { id: visitId }, include: { job: { include: { client: true } }, property: true } });
  const confirmUrl = reminder ? `${env.appUrl}/c/${await linkIn(ctx, "VISIT_CONFIRM", { visitId: v.id, clientId: v.job.clientId })}` : undefined;
  return <VisitScheduled name={clientName(v.job.client)} what={v.job.title} date={prettyDate(dateOnly(v.scheduledDate))} address={v.property.formatted} reminder={reminder} when={dayWord(dateOnly(v.scheduledDate) ?? todayLocal())} site={env.siteUrl} phone={env.phone} confirmUrl={confirmUrl} />;
}
const visitScheduled: Template<{ visitId: string }> = { subject: () => "You're booked with etc.", render: (p, ctx) => scheduledEmail(p.visitId, false, ctx) };
const visitReminder: Template<{ visitId: string }> = { subject: () => "Reminder: etc. is coming soon", render: (p, ctx) => scheduledEmail(p.visitId, true, ctx) };

const reviewRequest: Template<{ clientId: string; reviewId?: string; followUp?: boolean }> = {
  subject: (p) => (p.followUp ? "Still happy to hear how we did" : "How did we do?"),
  async render(p, ctx) {
    const [c, biz] = await Promise.all([db.client.findUniqueOrThrow({ where: { id: p.clientId } }), db.business.findUniqueOrThrow({ where: { id: ctx.businessId } })]);
    // New flow: a rating page first (/r/...), which sends happy clients to Google and others to private feedback.
    const url = p.reviewId ? `${env.appUrl}/r/${await mintToken(db, ctx.businessId, "REVIEW", { clientId: c.id, redirectPath: p.reviewId })}` : biz.googleReviewUrl ?? env.siteUrl;
    return <ReviewRequest name={clientName(c)} url={url} site={env.siteUrl} phone={env.phone} followUp={p.followUp} />;
  },
};

const campaignEmail: Template<{ campaignId: string; recipientId: string; clientId: string }> = {
  subject: () => "", // set from the campaign when queued (see enqueue below)
  async render(p, ctx) {
    const [c, biz, client] = await Promise.all([
      db.campaign.findUniqueOrThrow({ where: { id: p.campaignId } }), db.business.findUniqueOrThrow({ where: { id: ctx.businessId } }),
      p.clientId ? db.client.findUnique({ where: { id: p.clientId } }) : null,
    ]);
    const real = p.recipientId !== "test";
    // {renew_link} on a button is the client's own hub page (one-tap plan renewal), minted now so no raw token is stored.
    const raw = c.blocks as Block[];
    const hub = client && raw.some((b) => b.url.includes(RENEW_LINK)) ? `${env.appUrl}/hub/${await mintToken(db, ctx.businessId, "CLIENT_HUB", { clientId: client.id })}` : env.siteUrl;
    const blocks = raw.map((b) => ({ ...b, url: b.url.replace(RENEW_LINK, hub) }));
    return <CampaignEmail title={c.subject ?? ""} name={client?.firstName ?? "there"} blocks={blocks.map((b) => (b.type === "button" && real ? { ...b, url: clickUrl(p.recipientId, b.url) } : b))}
      unsubscribe={client ? unsubscribeUrl(client.id) : `${env.appUrl}/unsubscribe/test`} address={biz.mailingAddress ?? ""} business={biz.name} pixel={real ? openPixelUrl(p.recipientId) : null} />;
  },
};

const ownerDailyDigest: Template<{ day: string }> = {
  subject: (p) => `Today at etc. (${prettyDate(p.day)})`,
  async render(p, ctx) {
    const bid = ctx.businessId;
    const [today, late, unbilled, owing, newRequests, failedEmails] = await Promise.all([
      db.visit.findMany({ where: { businessId: bid, scheduledDate: toDbDate(p.day), state: "SCHEDULED" }, include: { property: true, job: true } }),
      db.visit.count({ where: { businessId: bid, state: "SCHEDULED", scheduledDate: { lt: toDbDate(p.day) }, job: { closedAt: null } } }),
      db.visitCharge.aggregate({ where: { businessId: bid, invoiceLineItemId: null }, _sum: { totalCents: true } }),
      db.invoice.findMany({ where: { businessId: bid, status: "AWAITING_PAYMENT" }, select: { totalCents: true, amountPaidCents: true } }),
      db.request.count({ where: { businessId: bid, status: "NEW" } }),
      db.emailMessage.count({ where: { businessId: bid, status: "FAILED" } }),
    ]);
    const user = await db.user.findFirst({ where: { businessId: bid, email: ctx.to.toLowerCase(), active: true } });
    const url = user ? `${env.appUrl}/auth/go?t=${await mintToken(db, bid, "OWNER_DEEP_LINK", { userId: user.id, redirectPath: "/" })}` : env.appUrl;
    return <DailyDigest d={{
      day: prettyDate(p.day), today: today.map((v) => ({ address: v.property.formatted, what: v.job.title })), late,
      unbilled: money(unbilled._sum.totalCents ?? 0), owing: money(owing.reduce((a, i) => a + i.totalCents - i.amountPaidCents, 0)), newRequests, failedEmails, url,
    }} />;
  },
};

const planRenewal: Template<{ clientId: string; seasonId: string }> = {
  subject: () => "Keep your every-snowfall plan?",
  async render(p, ctx) {
    const [c, season, last] = await Promise.all([
      db.client.findUniqueOrThrow({ where: { id: p.clientId } }), db.season.findUniqueOrThrow({ where: { id: p.seasonId } }),
      renewable(ctx.businessId, p.seasonId, p.clientId).then(async (r) => r[0] ?? db.job.findFirst({ where: { clientId: p.clientId, kind: "SNOW_PLAN" }, orderBy: { createdAt: "desc" } })), // the plan still to renew, when one address already is
    ]);
    const raw = await mintToken(db, ctx.businessId, "CLIENT_HUB", { clientId: c.id });
    return <PlanRenewal name={clientName(c)} season={season.name} price={`${parseTiers(last?.depthTiers).length ? "from " : ""}${money(last?.pricePerPushCents ?? 3000)}`} seasonPrice={last?.snowBillingMode === "SEASONAL" && last.seasonalPriceCents ? money(last.seasonalPriceCents) : undefined} url={`${env.appUrl}/hub/${raw}`} site={env.siteUrl} phone={env.phone} />;
  },
};

// Preview and "Send me a test" (Settings › Messages): the made-up version of a client email. renderMessage puts
// `wording` on it (what is in the editor), or the saved wording when there is none.
const templateTest: Template<{ template: EmailKey; wording?: Wording }> = {
  subject: (p) => `Test: ${(templates[p.template].subject as (x: object) => string)(samples()[p.template].props)}`,
  render: async (p) => samples()[p.template].el,
};

export const templates = {
  "owner.login": ownerLogin,
  "team.app_code": teamAppCode,
  "owner.new_booking": ownerNewBooking,
  "booking.confirmation": bookingConfirmation,
  "owner.photos_uploaded": ownerPhotosUploaded,
  "visit.done": visitDone,
  "photo_upload.request": photoUploadRequest,
  "invoice.sent": invoiceSent,
  "invoice.reminder": invoiceReminder,
  "autopay.failed": autoPayFailed,
  "payment.receipt": paymentReceipt,
  "payment.refund": paymentRefund,
  "client.statement": clientStatement,
  "owner.payment_received": ownerPaymentReceived,
  "visit.on_my_way": visitOnMyWay,
  "visit.skipped": visitSkipped,
  "booking.replaced": bookingReplaced,
  "storm.heads_up": stormHeadsUp,
  "owner.snow_alert": ownerSnowAlert,
  "quote.sent": quoteSent,
  "quote.follow_up": quoteFollowUp,
  "quote.approved": quoteApproved,
  "owner.notice": ownerNotice,
  "crew.assignment": crewAssignment,
  "campaign.email": campaignEmail,
  "hub.link": hubLink,
  "price.change": priceChange,
  "visit.scheduled": visitScheduled,
  "visit.reminder": visitReminder,
  "review.request": reviewRequest,
  "owner.daily_digest": ownerDailyDigest,
  "plan.renewal": planRenewal,
  "owner.template_test": templateTest,
} as const;

export type TemplateName = keyof typeof templates;
export type PropsOf<T extends TemplateName> = Parameters<(typeof templates)[T]["subject"]>[0];
