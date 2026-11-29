"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireOwner } from "@/server/auth";
import { deleteQuoteTemplate, renameQuoteTemplate } from "@/server/ops/quotes";
import * as routes from "@/server/ops/routes";
import * as settingsOps from "@/server/ops/settings";
import { SETTING_DAYS, SETTING_LABELS } from "@/server/settings";
import { safePath } from "@/server/safe-path";
import { TransitionError } from "@/server/status/visit";

const s = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const opt = (v: string) => v || null;
type Result = { error: string } | void;

/** A refused save comes back as a message, with everything typed still on screen (KeepForm); a good one reloads the page it was on. */
async function save(page: string, fn: () => Promise<unknown>): Promise<Result> {
  try { await fn(); } catch (e) {
    if (e instanceof TransitionError) return { error: e.message };
    if (e instanceof z.ZodError) return { error: `Check ${LABEL[String(e.issues[0].path[0])] ?? "the numbers"} and try again` };
    throw e;
  }
  revalidatePath("/", "layout");
  redirect(`${page}?saved=1`);
}
const LABEL: Record<string, string> = { depotLat: "the latitude", depotLng: "the longitude", taxRatePct: "the GST rate", name: "the name", helpEmail: "the help email", etransferEmail: "the e-Transfer email", startsOn: "the start date", endsOn: "the end date", defaultTriggerCm: "the trigger" };
const num = (f: FormData, k: string, or: string, name: string) => { const n = Number(s(f, k) || or); if (!Number.isFinite(n)) throw new TransitionError(`Check ${name} and try again`); return n; };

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
    taxRegistered: f.get("taxRegistered") === "on", taxNumber: opt(s(f, "taxNumber")), taxRatePct: num(f, "taxRate", "5", "the GST rate"),
    pricesIncludeTax: f.get("pricesIncludeTax") === "on", terms: z.enum(settingsOps.TERMS).parse(s(f, "terms")),
  }));
}

/** The on/off settings one page shows (`keys`), and the numbers beside them. Everything else keeps its value. */
export async function saveAutomations(f: FormData): Promise<Result> {
  const user = await requireOwner();
  const toggles = Object.fromEntries(f.getAll("keys").map(String).filter((k) => k in SETTING_LABELS).map((k) => [k, f.get(k) === "on"]));
  const days = Object.fromEntries(Object.values(SETTING_DAYS).filter((k) => s(f, k)).map((k) => [k, s(f, k)]));
  const grace = z.coerce.number().int().min(0).max(14).safeParse(s(f, "autoPayGraceDays") || undefined);
  const lateFee = f.has("lateFeeDollars") ? { lateFeeCents: Math.round(Number(s(f, "lateFeeDollars") || 0) * 100), lateFeeBps: Math.round(Number(s(f, "lateFeePercent") || 0) * 100) } : undefined;
  return save(safePath(s(f, "back"), "/settings"), () => settingsOps.saveAutomations(user, { toggles, days, lateFee, autoPayGraceDays: grace.success ? grace.data : undefined }));
}

const n = (f: FormData, k: string) => s(f, k) || undefined; // blank number = keep the default

/** Review requests and referral rewards. */
export async function saveReviews(f: FormData): Promise<Result> {
  const user = await requireOwner();
  const on = (k: string) => f.get(k) === "on";
  return save("/settings/reviews", () => settingsOps.patchSettings(user, {
    reviewRequests: on("reviewRequests"), reviewDelayHours: Number(f.get("reviewDelayHours") || 24),
    referralRewardCents: Math.round(Number(f.get("referralReward") || 0) * 100), referralDiscountCents: Math.round(Number(f.get("referralDiscount") || 0) * 100),
    reviewTrigger: f.get("reviewTrigger") === "every" ? "every" : "first", reviewCapMonths: n(f, "reviewCapMonths"), reviewRatedMonths: n(f, "reviewRatedMonths"),
    reviewFollowUp: on("reviewFollowUp"), reviewFollowUpDays: n(f, "reviewFollowUpDays"),
  }).catch((e) => { throw e instanceof TransitionError ? new TransitionError("Check the numbers: one of them is out of range") : e; }));
}

export async function saveSkipNotice(f: FormData): Promise<Result> {
  const user = await requireOwner();
  return save("/settings/updates", () => settingsOps.patchSettings(user, { skipNotice: f.get("skipNotice") === "on", skipNoticeReasons: f.getAll("skipNoticeReasons").map(String) }));
}

/** The text to a caller nobody answered, and the hours it may go out. */
export async function saveMissedCalls(f: FormData): Promise<Result> {
  const user = await requireOwner();
  return save("/settings/calls", () => {
    if (Number(n(f, "missedCallFromHour") ?? 8) >= Number(n(f, "missedCallToHour") ?? 20)) throw new TransitionError("Missed-call texts: the start hour has to be before the end hour");
    return settingsOps.patchSettings(user, { missedCallText: f.get("missedCallText") === "on", missedCallFromHour: n(f, "missedCallFromHour"), missedCallToHour: n(f, "missedCallToHour") });
  });
}

/** Route settings that aren't on/off switches (Settings › Route). */
export async function saveRouteSettings(f: FormData) {
  const user = await requireOwner();
  let error = "";
  try { await settingsOps.patchSettings(user, { serviceMinutes: s(f, "serviceMinutes") || undefined }); } catch (e) { if (!(e instanceof TransitionError)) throw e; error = e.message; }
  if (error) redirect(`/settings/route?error=${encodeURIComponent(error)}`);
  revalidatePath("/", "layout");
  redirect("/settings/route?saved=1");
}

/** Snow pricing (the Snow page): the depth tiers a new plan starts from, and what a billable return visit costs. */
export async function saveSnowPricing(f: FormData) {
  const user = await requireOwner();
  let error = "";
  try {
    await settingsOps.saveSnowPricing(user, { cms: f.getAll("tierCm").map(String), adds: f.getAll("tierAdd").map(String), returnVisitPct: s(f, "returnVisitPct") });
  } catch (e) { if (!(e instanceof TransitionError)) throw e; error = e.message; }
  if (error) redirect(`/snow?error=${encodeURIComponent(error)}`);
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

/** Reminder timing and the arrival windows (label + start + end, up to 6; blank rows are dropped). */
export async function saveSchedule(f: FormData): Promise<Result> {
  const user = await requireOwner();
  const labels = f.getAll("winLabel").map(String), froms = f.getAll("winFrom").map(String), tos = f.getAll("winTo").map(String), keys = f.getAll("winKey").map(String);
  return save("/settings/schedule", () => settingsOps.saveSchedule(user, { reminderDaysBefore: s(f, "reminderDaysBefore"), reminderHour: s(f, "reminderHour"), windows: labels.map((label, i) => ({ key: keys[i], label, from: froms[i], to: tos[i] })) }));
}

export async function saveSeason(f: FormData): Promise<Result> {
  const user = await requireOwner();
  return save("/settings/snow", async () => settingsOps.saveSeason(user, { id: opt(s(f, "id")), name: s(f, "name"), startsOn: s(f, "startsOn"), endsOn: s(f, "endsOn"), defaultTriggerCm: num(f, "defaultTriggerCm", "2", "the trigger") }));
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
