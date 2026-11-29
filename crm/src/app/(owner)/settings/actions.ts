"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireOwner } from "@/server/auth";
import { deleteQuoteTemplate, renameQuoteTemplate } from "@/server/ops/quotes";
import * as routes from "@/server/ops/routes";
import * as settingsOps from "@/server/ops/settings";
import { SETTING_DAYS, SETTING_LABELS } from "@/server/settings";
import { refused, type Refusal } from "@/server/refused";
import { safePath } from "@/server/safe-path";
import { TransitionError } from "@/server/status/visit";

const s = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const opt = (v: string) => v || null;
type Result = Refusal | void;

/** A refused save comes back as a message, with everything typed still on screen (KeepForm); a good one reloads the page it was on. */
async function save(page: string, fn: () => Promise<unknown>): Promise<Result> {
  const no = await refused(fn);
  if (no) return no;
  revalidatePath("/", "layout");
  redirect(`${page}?saved=1`);
}
/** A number the form shows. A blank or wrong one is refused on its box: it never goes back quietly to what it was. */
const num = (f: FormData, k: string, what: string, min: number, max: number) => {
  const v = s(f, k), n = Number(v);
  if (!v || !(n >= min && n <= max)) throw new TransitionError(`${what}: enter a number from ${min} to ${max}`, k);
  return n;
};

export async function saveBusiness(f: FormData): Promise<Result> {
  const user = await requireOwner();
  return save("/settings/business", () => settingsOps.saveBusinessDetails(user, {
    name: s(f, "name"), legalName: s(f, "legalName"), phone: s(f, "phone"), helpEmail: s(f, "helpEmail"), etransferEmail: s(f, "etransferEmail"), website: s(f, "website"),
    googleReviewUrl: s(f, "googleReviewUrl"), mailingAddress: s(f, "mailingAddress"), depotAddress: s(f, "depotAddress"), depotLat: s(f, "depotLat"), depotLng: s(f, "depotLng"),
  }));
}

export async function saveTax(f: FormData): Promise<Result> {
  const user = await requireOwner();
  return save("/settings/payments", async () => settingsOps.saveTax(user, {
    taxRegistered: f.get("taxRegistered") === "on", taxNumber: opt(s(f, "taxNumber")), taxRatePct: num(f, "taxRate", "The GST rate", 0, 30),
    pricesIncludeTax: f.get("pricesIncludeTax") === "on", terms: z.enum(settingsOps.TERMS).parse(s(f, "terms")),
  }));
}

/** The on/off settings one page shows (`keys`), and the numbers beside them. Everything else keeps its value. */
export async function saveAutomations(f: FormData): Promise<Result> {
  const user = await requireOwner();
  const toggles = Object.fromEntries(f.getAll("keys").map(String).filter((k) => k in SETTING_LABELS).map((k) => [k, f.get(k) === "on"]));
  const grace = s(f, "autoPayGraceDays"), fee = s(f, "lateFeeDollars"), pct = s(f, "lateFeePercent");
  const lateFee = { ...(fee ? { lateFeeCents: Math.round(Number(fee) * 100) } : {}), ...(pct ? { lateFeeBps: Math.round(Number(pct) * 100) } : {}) }; // blank = keep it
  return save(safePath(s(f, "back"), "/settings"), async () => {
    const days = Object.fromEntries(Object.values(SETTING_DAYS).filter((k) => f.has(k)).map((k) => [k, String(num(f, k, "Days", 1, 60))]));
    if (f.has("lateFeeDollars") && (!fee || !pct)) throw new TransitionError("Enter the late fee in dollars and percent (0 for none)", fee ? "lateFeePercent" : "lateFeeDollars");
    if (f.has("autoPayGraceDays") && !/^([0-9]|1[0-4])$/.test(grace)) throw new TransitionError("The auto-pay wait is a whole number of days from 0 to 14", "autoPayGraceDays");
    return settingsOps.saveAutomations(user, { toggles, days, lateFee, autoPayGraceDays: grace ? Number(grace) : undefined });
  });
}

/** Review requests and referral rewards. */
export async function saveReviews(f: FormData): Promise<Result> {
  const user = await requireOwner();
  const on = (k: string) => f.get(k) === "on";
  return save("/settings/reviews", async () => settingsOps.patchSettings(user, {
    reviewRequests: on("reviewRequests"), reviewDelayHours: num(f, "reviewDelayHours", "Hours after a visit", 1, 240),
    referralRewardCents: Math.round(num(f, "referralReward", "The referrer’s credit", 0, 500) * 100), referralDiscountCents: Math.round(num(f, "referralDiscount", "The new client’s credit", 0, 500) * 100),
    reviewTrigger: f.get("reviewTrigger") === "every" ? "every" : "first", reviewCapMonths: num(f, "reviewCapMonths", "Months between asks", 1, 36), reviewRatedMonths: num(f, "reviewRatedMonths", "Months since a rating", 1, 60),
    reviewFollowUp: on("reviewFollowUp"), reviewFollowUpDays: num(f, "reviewFollowUpDays", "Days before the reminder", 1, 30),
  }));
}

export async function saveSkipNotice(f: FormData): Promise<Result> {
  const user = await requireOwner();
  return save("/settings/updates", () => settingsOps.patchSettings(user, { skipNotice: f.get("skipNotice") === "on", skipNoticeReasons: f.getAll("skipNoticeReasons").map(String) }));
}

/** The text to a caller nobody answered, and the hours it may go out. */
export async function saveMissedCalls(f: FormData): Promise<Result> {
  const user = await requireOwner();
  return save("/settings/calls", async () => {
    const from = num(f, "missedCallFromHour", "The start hour", 0, 23), to = num(f, "missedCallToHour", "The end hour", 1, 24);
    if (from >= to) throw new TransitionError("Missed-call texts: the start hour has to be before the end hour", "missedCallToHour");
    return settingsOps.patchSettings(user, { missedCallText: f.get("missedCallText") === "on", missedCallFromHour: from, missedCallToHour: to });
  });
}

/** Route settings that aren't on/off switches (Settings › Route). */
export async function saveRouteSettings(f: FormData): Promise<Result> {
  const user = await requireOwner();
  return save("/settings/route", async () => settingsOps.patchSettings(user, { serviceMinutes: num(f, "serviceMinutes", "Minutes at a stop", 1, 240) }));
}

/** Team goals (Settings › Team goals): minutes per stop and the share within the usual time. A blank box = no goal. */
export async function saveGoals(f: FormData): Promise<Result> {
  const user = await requireOwner();
  const goal = (k: string, what: string, max: number) => {
    const v = s(f, k), n = Number(v);
    if (!v) return null;
    if (!Number.isInteger(n) || n < 1 || n > max) throw new TransitionError(`${what}: enter a whole number from 1 to ${max}, or leave it blank for no goal`, k);
    return n;
  };
  return save("/settings/goals", async () => settingsOps.patchSettings(user, {
    goalSnowStandardMin: goal("goalSnowStandardMin", "Standard driveway", 240), goalSnowLargeMin: goal("goalSnowLargeMin", "Large driveway", 240), goalSnowOversizedMin: goal("goalSnowOversizedMin", "Oversized driveway", 240),
    goalOtherMin: goal("goalOtherMin", "Other work", 240), goalWithinUsualPct: goal("goalWithinUsualPct", "The share of stops", 100),
  }));
}

/** Snow pricing (the Snow page): the depth tiers a new plan starts from, and what a billable return visit costs. */
export async function saveSnowPricing(f: FormData): Promise<Result> {
  const user = await requireOwner();
  const no = await refused(async () => settingsOps.saveSnowPricing(user, { cms: f.getAll("tierCm").map(String), adds: f.getAll("tierAdd").map(String), returnVisitPct: num(f, "returnVisitPct", "The return visit share", 0, 200) }));
  if (no) return no;
  revalidatePath("/", "layout");
  redirect("/snow?saved=pricing");
}

/** The order routes visit communities in: `ids` is the community codes, first to last. */
export async function saveCommunityOrder(f: FormData) {
  const user = await requireOwner();
  await routes.saveCommunityOrder(user, z.array(z.string().min(1).max(10)).max(500).parse(s(f, "ids").split(",").filter(Boolean)));
  revalidatePath("/", "layout");
  redirect("/settings/route?saved=1");
}

/** Work out the community order from drive times instead of dragging it. */
export async function autoOrderCommunities() {
  const user = await requireOwner();
  await routes.autoOrderCommunities(user);
  revalidatePath("/", "layout");
  redirect("/settings/route?saved=1");
}

/** Reminder timing and the arrival windows (label + start + end, up to 6; blank rows are dropped). */
export async function saveSchedule(f: FormData): Promise<Result> {
  const user = await requireOwner();
  const labels = f.getAll("winLabel").map(String), froms = f.getAll("winFrom").map(String), tos = f.getAll("winTo").map(String), keys = f.getAll("winKey").map(String);
  return save("/settings/schedule", async () => settingsOps.saveSchedule(user, { reminderDaysBefore: num(f, "reminderDaysBefore", "Days before the visit", 1, 7), reminderHour: num(f, "reminderHour", "The hour", 6, 21), windows: labels.map((label, i) => ({ key: keys[i], label, from: froms[i], to: tos[i] })) }));
}

export async function saveSeason(f: FormData): Promise<Result> {
  const user = await requireOwner();
  return save("/settings/snow", async () => settingsOps.saveSeason(user, { id: opt(s(f, "id")), name: s(f, "name"), startsOn: s(f, "startsOn"), endsOn: s(f, "endsOn"), defaultTriggerCm: num(f, "defaultTriggerCm", "The trigger", 0, 50) }));
}

export async function quoteTemplateRename(f: FormData) {
  const user = await requireOwner();
  const name = s(f, "name").slice(0, 80);
  if (!name) redirect(`/settings/quotes?error=${encodeURIComponent("Give the template a name")}`);
  try {
    await renameQuoteTemplate(user, s(f, "id"), name);
  } catch (e) {
    if (e instanceof TransitionError) redirect(`/settings/quotes?error=${encodeURIComponent(e.message)}`);
    throw e;
  }
  redirect("/settings/quotes?saved=1");
}

export async function quoteTemplateDelete(f: FormData) {
  const user = await requireOwner();
  await deleteQuoteTemplate(user, s(f, "id"));
  redirect("/settings/quotes?saved=1");
}
