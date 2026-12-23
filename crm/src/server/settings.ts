// Business.settings JSON, typed with defaults. Every automation switch lives here (Settings).
import { MAX_A, MAX_FACTS, MAX_Q, STARTING_FACTS } from "./assistant-facts";
import { z } from "zod";
import { brandColorError } from "./brand";
import type { Db } from "./db";
import { WINDOWS } from "./windows";

/** The texting screen's one-tap replies until the owner writes their own (Settings › Messages). */
export const QUICK_REPLIES = ["On our way!", "All done, thanks! Photos are on your invoice email.", "Thanks! Can you text us a photo of the area?", "Got it, we’ll send you a quote shortly."];

/** What the assistant says after "Hi Jane." or "Hi, thanks for calling etc.", and any snow news. */
export const GREET_KNOWN = "We're on the line with other callers, but I can help you while you wait. Are you calling to book a new service, reschedule a job, make a payment, or something else? You can also ask things like when we'll arrive, pricing, or general questions. So, how can I help?";
export const GREET_NEW = "We're on the line with other callers, but I can help you while you wait. Are you a new or an existing client?";
/** Things the assistant can be told not to do. */
export const AI_CAN = ["book", "move", "redo", "link", "photos", "change"] as const;

export const SettingsSchema = z.object({
  visitDoneEmail: z.boolean().default(true),        // "all done" email with before/after photos
  autoSendVisitInvoices: z.boolean().default(true), // per-visit jobs: invoice issued on Done, pay link in the email
  onMyWayEmail: z.boolean().default(false),         // email the client when the crew taps "On my way"
  stormHeadsUp: z.boolean().default(false),         // email plan clients "you're on our route" when a storm starts
  snowAlert: z.boolean().default(true),             // email owners when the forecast meets a plan trigger
  stormDays: z.boolean().default(true),             // storms past 24 hours: add another plan visit each day there is enough new snow
  reviewRequests: z.boolean().default(false),
  allowPartialPayments: z.boolean().default(false),
  tipsEnabled: z.boolean().default(true),           // optional tip (15/25/35% rounded, or custom) when a client pays an invoice
  reviewDelayHours: z.coerce.number().int().min(1).max(240).default(24), // after a visit is done
  referralRewardCents: z.coerce.number().int().min(0).max(50_000).default(1000), // credit for the referrer
  referralDiscountCents: z.coerce.number().int().min(0).max(50_000).default(0), // credit for the new client // new invoices let clients pay part online       // ask for a Google review after the first job of the season
  autoInsert: z.boolean().default(true),            // work booked for now goes onto the route by itself (ops/auto-insert.ts)
  serviceMinutes: z.coerce.number().int().min(1).max(240).default(12), // time at a stop, for route ETAs (12 = a snow stop)
  // Team goals (Settings › Team goals, ops/pace.ts). null = no goal set: a stop then falls back to serviceMinutes.
  goalSnowStandardMin: z.coerce.number().int().min(1).max(240).nullable().default(null),  // minutes per snow stop, by driveway size
  goalSnowLargeMin: z.coerce.number().int().min(1).max(240).nullable().default(null),
  goalSnowOversizedMin: z.coerce.number().int().min(1).max(240).nullable().default(null),
  goalOtherMin: z.coerce.number().int().min(1).max(240).nullable().default(null),         // minutes per stop of any other work
  goalWithinUsualPct: z.coerce.number().int().min(1).max(100).nullable().default(null),   // share of stops finished within the property's usual time
  // Snow pricing (snow/tiers.ts). depthTiers: what a new plan starts from; each plan then keeps its own copy.
  depthTiers: z.array(z.object({ overCm: z.number().int().min(1).max(300), addCents: z.number().int().min(0).max(100_000) })).max(4).default([]),
  returnVisitPct: z.coerce.number().int().min(0).max(200).default(50), // a billable return visit = this % of the plan's clearing price
  dailyDigest: z.boolean().default(false),          // 6am summary email to owners
  quoteFollowUp: z.boolean().default(true),         // first nudge for unanswered quotes
  quoteFollowUpDays: z.coerce.number().int().min(1).max(60).default(3), // days after sending
  quoteFollowUp2: z.boolean().default(false),       // second nudge
  quoteFollowUp2Days: z.coerce.number().int().min(1).max(60).default(7),
  visitReminders: z.boolean().default(true),        // day-before reminder for scheduled (non-snow) visits
  callAlerts: z.boolean().default(true),            // push the owners' devices when the business number rings
  assignmentAlerts: z.boolean().default(true),      // tell the assigned person when an owner assigns or moves their work
  reminderDaysBefore: z.coerce.number().int().min(1).max(7).default(1), // first visit reminder: this many days ahead...
  reminderHour: z.coerce.number().int().min(6).max(21).default(17),     // ...at this hour (Calgary time)
  clientReschedule: z.boolean().default(true),      // clients can move their own visit to an open window from the reminder link
  clientRedo: z.boolean().default(true),            // clients can book a free redo themselves, up to 24 hours after a visit
  reminderMorningOf: z.boolean().default(false),    // second reminder at 7am on the day
  arrivalWindows: z.array(z.object({
    key: z.string().regex(/^[a-z0-9_-]{1,20}$/), label: z.string().trim().min(1).max(20),
    from: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), to: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  }).refine((w) => w.from < w.to, "A window has to end after it starts")).min(1).max(6).default(WINDOWS),
  lateFee: z.boolean().default(false),              // add a one-time late fee to invoices this many days past due
  lateFeeDays: z.coerce.number().int().min(1).max(60).default(14),
  lateFeeCents: z.coerce.number().int().min(0).max(100_000).default(1000), // flat part
  lateFeeBps: z.coerce.number().int().min(0).max(2500).default(0),          // plus this share of the balance (100 = 1%)
  smsUpdates: z.boolean().default(true),            // texts (on my way, all done, storm day) to clients who opted in; needs Telnyx keys
  reviewTrigger: z.enum(["first", "every"]).default("first"),           // ask after the first job of the season, or after every job (capped)
  reviewCapMonths: z.coerce.number().int().min(1).max(36).default(6),   // "every": at most one ask per client in this many months
  reviewRatedMonths: z.coerce.number().int().min(1).max(60).default(12), // never ask someone who rated us this recently
  reviewFollowUp: z.boolean().default(false),       // one reminder if they haven't rated
  reviewFollowUpDays: z.coerce.number().int().min(1).max(30).default(5),
  missedCallText: z.boolean().default(false),       // text back a caller nobody answered, and make a call-back task
  missedCallFromHour: z.coerce.number().int().min(0).max(23).default(8),  // text-backs only go out from this hour...
  missedCallToHour: z.coerce.number().int().min(1).max(24).default(20),   // ...until this one (Calgary time)
  droppedBookingText: z.boolean().default(true),    // text a booking link to a caller whose booking with the phone assistant was cut off
  textAssistant: z.boolean().default(false),        // the phone assistant answers texts too
  skipNotice: z.boolean().default(false),           // tell the client when their visit was skipped for a reason they can fix
  skipNoticeReasons: z.array(z.enum(["BLOCKED_BY_CAR", "NO_ACCESS", "WEATHER"])).default(["BLOCKED_BY_CAR", "NO_ACCESS"]),
  autoPay: z.boolean().default(false),              // clients may save a card and opt in to automatic charges; needs Stripe keys
  autoPayGraceDays: z.coerce.number().int().min(0).max(14).default(2), // days between the invoice email and the charge (0 = same day)
  // Branding (Settings › Messages): null = etc. blue and the "etc." wordmark, on emails, client pages and PDFs.
  brandColor: z.string().superRefine((c, ctx) => { const e = brandColorError(c); if (e) ctx.addIssue({ code: "custom", message: e }); }).nullable().default(null),
  // Calls (Settings › Calls, ops/call-settings.ts). On/off as words, so they don't join the automation switches.
  callBrowsers: z.enum(["on", "off"]).default("on"),             // ring the phones people have on in the CRM
  callUserIds: z.array(z.string().max(40)).max(20).default([]),   // team members whose own phones ring
  callNumbers: z.array(z.object({ name: z.string().trim().min(1, "Every number needs a name").max(40), number: z.string().regex(/^\+1[2-9]\d{2}[2-9]\d{6}$/, "Enter a 10-digit Canadian or US number") })).max(5).default([]), // and other phones
  callRingSeconds: z.coerce.number().int().min(10, "Ring for at least 10 seconds").max(45, "Ring for 45 seconds at most").default(20),
  callFromHour: z.coerce.number().int().min(0).max(23).default(0), // people's own phones ring from this hour...
  callToHour: z.coerce.number().int().min(1).max(24).default(24),  // ...until this one (Calgary time); later than `from` or past midnight
  callNoAnswer: z.enum(["assistant", "message"]).default("assistant"), // nobody answers: the assistant, or callMessage and hang up
  callMessage: z.string().trim().min(1, "Write what callers should hear").max(300).default("Sorry, we can't get to the phone right now. We'll call you back as soon as we can."),
  callOffice: z.enum(["ring", "message"]).default("ring"),        // the assistant is asked for the office: ring the phones, or take a message
  aiAnswers: z.enum(["on", "off"]).default("on"),
  aiGreetKnown: z.string().trim().min(1, "Write a greeting").max(600).default(GREET_KNOWN),
  aiGreetNew: z.string().trim().min(1, "Write a greeting").max(600).default(GREET_NEW),
  aiSnow: z.enum(["on", "off"]).default("on"),                    // the greeting mentions snow on the way
  aiExtra: z.string().trim().max(2000, "Keep the extra instructions under 2,000 characters").default(""),
  aiOff: z.array(z.enum(AI_CAN)).default([]),                     // things the assistant may not do
  holdMusicId: z.string().max(40).nullable().default(null), // Attachment id (see saveHoldMusic)
  logoId: z.string().max(40).nullable().default(null), // Attachment id (see saveLogo)
  assistantFacts: z.array(z.object({ q: z.string().trim().min(1, "Every answer needs a question").max(MAX_Q), a: z.string().trim().min(1, "Every question needs an answer").max(MAX_A) })).max(MAX_FACTS, `Up to ${MAX_FACTS} answers`).default(STARTING_FACTS),
  quickReplies: z.array(z.string().trim().min(1).max(300)).max(8).default(QUICK_REPLIES),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const parseSettings = (raw: unknown): Settings => SettingsSchema.parse(raw && typeof raw === "object" ? raw : {});

export async function getSettings(db: Db, businessId: string): Promise<Settings> {
  const b = await db.business.findUniqueOrThrow({ where: { id: businessId }, select: { settings: true } });
  return parseSettings(b.settings);
}

/** The on/off settings (switches on the settings pages). */
export type ToggleKey = { [K in keyof Settings]: Settings[K] extends boolean ? K : never }[keyof Settings];
/** Toggles that come with a "days after sending" number (shown beside the switch). */
export const SETTING_DAYS = { quoteFollowUp: "quoteFollowUpDays", quoteFollowUp2: "quoteFollowUp2Days", lateFee: "lateFeeDays" } as const satisfies Partial<Record<ToggleKey, keyof Settings>>;
export const SETTING_LABELS: Record<ToggleKey, [string, string]> = {
  visitDoneEmail: ["“All done” email", "The before & after video, what the visit came to and a pay button, to the client after each visit (right away when the after photos are in, else 5 min after Done). Sent in place of the invoice email."],
  autoSendVisitInvoices: ["Invoice jobs on Done", "Per-visit jobs get their invoice right away, and one-off fixed-price jobs when their last visit is done; the “all done” email shows the charges and a pay button. The invoice itself is emailed with the receipt once it’s paid, or when you send it from the job."],
  onMyWayEmail: ["“On my way” email", "Emails the client when you tap On my way."],
  stormHeadsUp: ["Storm heads-up", "Emails every plan client “you’re on our route” when a storm starts."],
  stormDays: ["Extra days in long storms", "When a storm goes past 24 hours, adds another visit each day for every-snowfall plans with their trigger depth of new snow since they were last cleared. Each one is billed as its own snowfall, except on plans billed once per storm or season. A plan set to one visit per storm is left out. You get a notice."],
  autoInsert: ["Add new bookings to the route", "Snow work booked while a storm is going, and any visit booked for today while the team is out, goes onto the route by itself: to the person, and the place in their stops, that adds the least driving. A client’s booking at an address the crew has already passed isn’t gone back for: it is booked for tomorrow, and the client is told. A job you date for today stays today, at the end of the route. They get a notice, it’s in the activity, and you can still move it on the Route page. Off: it waits for you to assign."],
  snowAlert: ["Snow alert to owners", "Emails you when the forecast meets a plan trigger in the next 36 hours."],
  allowPartialPayments: ["Partial payments", "New invoices let clients pay part of the balance online (you can change it per invoice)."],
  tipsEnabled: ["Tips", "Clients can add a tip (15%, 25% or 35%, rounded to the dollar, or their own amount) on the invoice page, from the emails and when tapping a card. Split between the crew assigned to the job; kept apart from the invoice and from GST."],
  reviewRequests: ["Google review requests", "Asks clients how the job went, then sends happy ones to Google (needs your review link). How often: Settings, Reviews & referrals."],
  dailyDigest: ["6 a.m. daily digest", "Today’s visits, late work, unbilled charges and failed emails."],
  quoteFollowUp: ["Quote follow-up", "A reminder if the client hasn’t answered, by email or text (however the quote was last sent)."],
  quoteFollowUp2: ["Second quote follow-up", "One more reminder later on. Both stop once the client answers or the quote expires."],
  visitReminders: ["Visit reminders", "Reminder before scheduled visits (not snow), by email and text. Clients can confirm with a tap or by replying YES."],
  clientReschedule: ["Clients can reschedule themselves", "The “confirm or change” link in reminders lets a client pick another open day and arrival window (when the people on the visit are free). You get a notice. Off: they can only ask."],
  clientRedo: ["Clients can book a free redo", "Someone who isn’t happy can pick a time for us to come back, from their visit page or with the assistant, up to 24 hours after the visit. Never charged. You get a notice. Staff can book one any time."],
  reminderMorningOf: ["Morning-of reminder", "A second reminder at 7 a.m. on the day of the visit."],
  callAlerts: ["Call notices", "Owners’ devices with notifications on get one when the business number rings, with who it is. Works once the number runs through the CRM."],
  assignmentAlerts: ["Assignment alerts to the team", "Emails the person you assign or move work for (and texts them, if their team record has a phone): what, where, when and a link to their route. Never prices."],
  reviewFollowUp: ["Review request reminder", "One reminder a few days later if they haven’t rated (days and who gets asked: Settings, Reviews & referrals)."],
  missedCallText: ["Missed-call text-back", "Texts a caller nobody answered (“Sorry we missed you”), once per number per day, and adds a call-back task. Hours: Settings, Calls. Needs Telnyx keys."],
  droppedBookingText: ["Finish-your-booking text", "Texts a booking link to a caller whose booking with the phone assistant was cut off, once per number per day. Needs Telnyx keys."],
  textAssistant: ["Assistant answers texts", "The phone assistant answers client texts with the same tools, signed “etc. assistant”. It stays out for 4 hours after someone on the team replies. You still get every text. Needs Telnyx keys."],
  skipNotice: ["“We couldn’t do your visit” notice", "Tells the client, by text and email, when a visit is skipped for a reason they can fix (car in the way, couldn’t get in). Reasons: Settings, Client updates."],
  lateFee: ["Late fee", "Adds one late fee to an invoice that is still unpaid well past its due date. Once per invoice; never on deposits, refunded invoices, or while a saved card is still being tried. You get a notice each time."],
  smsUpdates: ["Text updates", "Texts “on the way”, “all done” (with photos link) and storm days to clients who said yes to texts. Needs Telnyx keys."],
  autoPay: ["Saved cards & auto-pay", "Clients can save a card on their page and choose to have invoices charged to it automatically. A failed charge emails them and is retried after 3 and 7 days. Needs Stripe keys."],
};

// The automation switches, grouped by what they affect (the phone app’s Settings; the web has a page per area).
const AUTOMATION_GROUPS: { title: string; keys: ToggleKey[] }[] = [
  { title: "Visits", keys: ["visitReminders", "reminderMorningOf", "clientReschedule", "clientRedo", "onMyWayEmail", "visitDoneEmail", "smsUpdates", "skipNotice", "stormHeadsUp", "stormDays", "autoInsert"] },
  { title: "Quotes", keys: ["quoteFollowUp", "quoteFollowUp2"] },
  { title: "Invoices & payments", keys: ["autoSendVisitInvoices", "allowPartialPayments", "tipsEnabled", "autoPay", "lateFee"] },
  { title: "Reviews & marketing", keys: ["reviewRequests", "reviewFollowUp", "missedCallText"] },
  { title: "Phone assistant", keys: ["droppedBookingText", "textAssistant"] },
  { title: "You and the team", keys: ["snowAlert", "dailyDigest", "assignmentAlerts"] },
];
/** The groups to show. A switch that isn't in a group still shows, under "Other". */
export function automationGroups(): { title: string; keys: ToggleKey[] }[] {
  const grouped = new Set(AUTOMATION_GROUPS.flatMap((g) => g.keys));
  const rest = (Object.keys(SETTING_LABELS) as ToggleKey[]).filter((k) => !grouped.has(k));
  return [...AUTOMATION_GROUPS.map((g) => ({ ...g, keys: g.keys.filter((k) => k in SETTING_LABELS) })), ...(rest.length ? [{ title: "Other", keys: rest }] : [])];
}
/**
 * A switch's description as shown. The stored descriptions end by naming what a switch depends on; that becomes a
 * plain note, and only while it is actually missing.
 */
export function settingDescription(text: string, set: { texting: boolean; cards: boolean }) {
  const needsTexting = text.includes("Needs Telnyx keys."), needsCards = text.includes("Needs Stripe keys.");
  const plain = text.replace(/\s*Needs (Telnyx|Stripe) keys\./g, "");
  return `${plain}${needsTexting && !set.texting ? " Texting isn’t set up." : ""}${needsCards && !set.cards ? " Card payments aren’t set up." : ""}`;
}
