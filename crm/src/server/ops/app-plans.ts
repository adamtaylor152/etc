// The phone app's recurring jobs and snow plans (owners): what the app sends to set one up or change it, and how a
// job's schedule / plan terms are shown on its screen. Every write goes through ops/jobs.ts (createRecurringJob,
// updateRecurrence, setRecurringPause, setRecurringInvoicing, createSnowPlan, updatePlan, setPlanPaused): this file
// only validates the app's input into the same shapes the web forms build (recurring-actions.ts, work-actions.ts).
import { carsOn, MAX_CARS } from "../billing/charges";
import { z } from "zod";
import { db } from "@/server/db";
import { dateOnly, toDbDate, todayLocal } from "@/server/dates";
import { describeRule, fromRRule, type Repeat } from "@/server/recurrence";
import { planBillingLocked } from "@/server/billing/instalments";
import { getSettings } from "@/server/settings";
import { parseTiers, tiersFromRows, type DepthTier } from "@/server/snow/tiers";
import { currentCharge } from "./drive-size";
import { planBillingUse, type PlanBilling, type VisitDefaults } from "./jobs";

const day = z.iso.date();
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Times are HH:MM");
const cents = z.number().int().min(0).max(10_000_000);
const cm = z.number().int().min(0).max(300);

/** The repeat rule as <RepeatFields> posts it. null = as needed (no automatic visits). */
export const RepeatIn = z.object({
  freq: z.enum(["WEEKLY", "MONTHLY"]), interval: z.number().int().min(1).max(52).default(1),
  byDay: z.array(z.number().int().min(0).max(6)).max(7).default([]), // weekly: the weekdays (0 = Mon); monthly "nth": the one weekday
  monthDay: z.union([z.literal(-1), z.number().int().min(1).max(28)]).nullable().default(null), // monthly "on day"
  nth: z.union([z.literal(-1), z.number().int().min(1).max(4)]).nullable().default(null), // monthly "on the first/…/last <weekday>"
  startsOn: day, endsOn: day.nullable().default(null), count: z.number().int().min(1).max(500).nullable().default(null),
}).nullable();

/** Same shape repeatFrom (recurring-actions.ts) builds: monthly is a day of the month or the nth weekday, an end is a date or a count. */
export function toRepeat(r: z.infer<typeof RepeatIn>): Repeat | null {
  if (!r) return null;
  const monthly = r.freq === "MONTHLY", nth = monthly && r.nth != null;
  return {
    freq: r.freq, interval: r.interval,
    byDay: nth ? [r.byDay[0] ?? 0] : monthly ? [] : r.byDay,
    monthDay: monthly && !nth ? r.monthDay : null, nth: nth ? r.nth : null,
    startsOn: r.startsOn, endsOn: r.count ? null : r.endsOn, count: r.count,
  };
}

/** Time every generated visit gets ("HH:MM"); no start = any time that day. */
export const TimesIn = z.object({ startTime: hhmm.nullable().default(null), endTime: hhmm.nullable().default(null) });

export const InvoicingIn = z.object({ when: z.enum(["AFTER_EACH_VISIT", "MONTHLY"]), invoiceDay: z.number().int().min(1).max(28).nullable().default(null) });

export const LinesIn = z.array(z.object({
  name: z.string().trim().min(1).max(200), description: z.string().max(500).optional(), quantity: z.number().positive().max(10_000), unitPriceCents: cents,
})).min(1).max(40);

export const PlanBillingIn = z.object({
  mode: z.enum(["PER_PUSH", "PER_EVENT", "SEASONAL"]), seasonalPriceCents: cents.nullable().default(null),
  instalments: z.number().int().min(1).max(12).default(1), firstDueOn: day.nullable().default(null), addonsIncluded: z.boolean().default(false),
});
export const TiersIn = z.array(z.object({ overCm: z.number(), addCents: z.number() })).max(8);

/** Billing as planBilling (work-actions.ts) reads it: only seasonal carries a price and instalments. */
export const toPlanBilling = (b: z.infer<typeof PlanBillingIn> | undefined): PlanBilling | undefined =>
  !b ? undefined : b.mode !== "SEASONAL" ? { mode: b.mode } : { mode: b.mode, seasonalPriceCents: b.seasonalPriceCents, instalments: b.instalments, firstDueOn: b.firstDueOn, addonsIncluded: b.addonsIncluded };

/** Depth tiers through the web form's own check (tiersFromRows): a clean rising list, or a TransitionError. */
export const toTiers = (t: z.infer<typeof TiersIn> | undefined): DepthTier[] | undefined =>
  t === undefined ? undefined : tiersFromRows(t.map((x) => String(x.overCm)), t.map((x) => String(x.addCents / 100)));

export const PlanTermsIn = z.object({
  triggerCm: cm.nullable(), pricePerPushCents: cents, iceMelt: z.boolean(), clearCars: z.number().int().min(0).max(MAX_CARS).optional(), billing: PlanBillingIn.optional(), depthTiers: TiersIn.optional(),
});

/** Visit time for a schedule change. The app doesn't pick people, so the job keeps the ones it has (the web form re-sends them). */
export const keepPeople = (times: z.infer<typeof TimesIn>, job: { defaultAssigneeIds: string[] }): VisitDefaults => ({ ...times, assigneeIds: job.defaultAssigneeIds });

const hm = (min: number | null | undefined) => (min == null ? null : `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`);

type JobRow = {
  id: string; businessId: string; kind: string; billingType: string; invoiceSchedule: string; invoiceDay: number | null; totalCents: number | null;
  rrule: string | null; asNeeded: boolean; anytime: boolean; defaultStartMinute: number | null; defaultDurationMin: number | null;
  recurrenceStartsOn: Date | null; pausedFrom: Date | null; pausedUntil: Date | null;
  seasonId: string | null; triggerCm: number | null; pricePerPushCents: number | null; iceMelt: boolean; depthTiers: unknown; planPausedAt: Date | null;
  snowBillingMode: string | null; seasonalPriceCents: number | null; seasonalInstalments: number | null; seasonalFirstDueOn: Date | null; addonsIncluded: boolean;
  lineItems: { name: string; quantity: unknown; unitPriceCents: number }[];
};

/** A job's set-up as its screen shows it: the repeat rule and invoicing (recurring), or the plan's terms (snow plan). */
export async function jobSetup(j: JobRow, today = todayLocal()) {
  if (j.kind === "RECURRING") {
    const rule = j.rrule ? fromRRule(j.rrule) : null;
    const start = j.anytime ? null : j.defaultStartMinute;
    const pausedUntil = dateOnly(j.pausedUntil);
    return {
      recurring: {
        describe: describeRule(j.asNeeded ? null : j.rrule), asNeeded: j.asNeeded,
        rule: rule && !j.asNeeded ? { ...rule, startsOn: rule.startsOn || dateOnly(j.recurrenceStartsOn) || today } : null,
        startTime: hm(start), endTime: start != null && j.defaultDurationMin ? hm(start + j.defaultDurationMin) : null,
        pausedFrom: dateOnly(j.pausedFrom), pausedUntil, pausedNow: !!pausedUntil && pausedUntil >= today,
        invoiceWhen: j.invoiceSchedule === "AFTER_EACH_VISIT" ? "AFTER_EACH_VISIT" as const : "MONTHLY" as const, invoiceDay: j.invoiceDay,
        // A fixed monthly price can only be invoiced monthly (recurringBillingError).
        fixedMonthly: j.billingType === "FIXED_PRICE", monthlyPriceCents: j.billingType === "FIXED_PRICE" ? j.totalCents : null,
      },
      plan: null,
    };
  }
  if (j.kind === "SNOW_PLAN") {
    const season = j.seasonId ? await db.season.findUnique({ where: { id: j.seasonId } }) : null;
    return {
      recurring: null,
      plan: {
        season: season?.name ?? null, seasonTriggerCm: season?.defaultTriggerCm ?? null, paused: !!j.planPausedAt,
        triggerCm: j.triggerCm, pricePerPushCents: j.pricePerPushCents ?? 3000, iceMelt: j.iceMelt, extraWalk: currentCharge(j.lineItems).walk > 0, clearCars: carsOn(j.lineItems),
        depthTiers: parseTiers(j.depthTiers),
        billing: {
          mode: (j.snowBillingMode ?? "PER_PUSH") as PlanBilling["mode"], seasonalPriceCents: j.seasonalPriceCents, instalments: j.seasonalInstalments,
          firstDueOn: dateOnly(j.seasonalFirstDueOn), addonsIncluded: j.addonsIncluded,
        },
        // Same lock as updatePlan: once charged or instalment-invoiced, the billing can't change (the app then leaves it out).
        billingLocked: planBillingLocked(await planBillingUse(j.id)),
      },
    };
  }
  return { recurring: null, plan: null };
}

/** What the new-plan form starts from: the business's usual depth tiers and the season a plan made today lands in. */
export async function planDefaults(businessId: string, today = todayLocal()) {
  const season = await db.season.findFirst({ where: { businessId, startsOn: { lte: toDbDate(today) }, endsOn: { gte: toDbDate(today) } }, orderBy: { startsOn: "desc" } });
  return {
    today, depthTiers: (await getSettings(db, businessId)).depthTiers,
    season: season ? { name: season.name, defaultTriggerCm: season.defaultTriggerCm, endsOn: dateOnly(season.endsOn) } : null,
  };
}
