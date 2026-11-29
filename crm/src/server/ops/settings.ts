// Business-wide settings writes, shared by the web's Settings page (settings/actions.ts) and the phone app
// (/api/app/owner/settings): the business details, the automation switches, tax and terms, snow seasons,
// reminder timing and arrival windows, the time at a stop, and quick replies.
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { dateOnly, toDbDate } from "../dates";
import { db } from "../db";
import { parsed } from "../refused";
import { SETTING_DAYS, SETTING_LABELS, SettingsSchema, type Settings, type ToggleKey , parseSettings } from "../settings";
import { tiersFromRows } from "../snow/tiers";
import { toE164 } from "../sms";
import { TransitionError } from "../status/visit";

type Owner = { businessId: string };

/** The business details form. A field left out (undefined) keeps its value; a blank one is cleared. */
export type BusinessDetails = {
  name?: string; legalName?: string | null; phone?: string | null; helpEmail?: string | null; etransferEmail?: string | null; website?: string | null;
  googleReviewUrl?: string | null; mailingAddress?: string | null; depotAddress?: string | null; depotLat?: string | null; depotLng?: string | null;
};
const TEXT = ["legalName", "phone", "helpEmail", "etransferEmail", "website", "googleReviewUrl", "mailingAddress", "depotAddress"] as const;

const degrees = (what: string, max: number) => { const m = `${what} is a number from -${max} to ${max}`; return z.coerce.number(m).min(-max, m).max(max, m); };
const Depot = z.object({ depotLat: degrees("Latitude", 90).nullish(), depotLng: degrees("Longitude", 180).nullish() });
const NAME = "Give the business a name, up to 80 characters";

/** Refused (TransitionError, on its field): no name or one too long, a latitude or longitude that isn't one. */
export async function saveBusinessDetails(user: Owner, d: BusinessDetails) {
  const opt = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() || null);
  const data: Prisma.BusinessUpdateInput = Object.fromEntries(TEXT.map((k) => [k, opt(d[k])]));
  if (d.name !== undefined) data.name = parsed(z.object({ name: z.string().trim().min(1, NAME).max(80, NAME) }), d).name;
  Object.assign(data, parsed(Depot, { depotLat: opt(d.depotLat), depotLng: opt(d.depotLng) }));
  const phone = opt(d.phone), link = opt(d.googleReviewUrl);
  const was = phone || link ? await db.business.findUniqueOrThrow({ where: { id: user.businessId } }) : null;
  if (phone && phone !== was!.phone && !toE164(phone)) throw new TransitionError("Enter a 10-digit phone number", "phone"); // one saved before this rule stays
  if (link && link !== was!.googleReviewUrl && !/^https?:\/\/\S+\.\S+$/i.test(link)) throw new TransitionError("The review link starts with https://", "googleReviewUrl");
  await db.business.update({ where: { id: user.businessId }, data });
}

/**
 * The automation switches (only the keys in SETTING_LABELS; one left out keeps its value), the follow-up days beside
 * some of them, the late fee and the auto-pay wait. Other settings keep their values. Out of range: TransitionError.
 */
export async function saveAutomations(user: Owner, input: {
  toggles: Partial<Record<ToggleKey, boolean>>; days?: Partial<Record<(typeof SETTING_DAYS)[keyof typeof SETTING_DAYS], string>>;
  lateFee?: { lateFeeCents?: number; lateFeeBps?: number }; autoPayGraceDays?: number;
}) {
  const toggles = Object.fromEntries(Object.entries(input.toggles).filter(([k, v]) => k in SETTING_LABELS && typeof v === "boolean"));
  try {
    return await patchSettings(user, { ...toggles, ...input.days, ...input.lateFee, ...(input.autoPayGraceDays !== undefined ? { autoPayGraceDays: input.autoPayGraceDays } : {}) });
  } catch (e) {
    if (e instanceof TransitionError) throw new TransitionError("Days must be a whole number from 1 to 60, and the late fee no more than $1,000 plus 25%");
    throw e;
  }
}

export const TERMS = ["DUE_ON_RECEIPT", "NET_7", "NET_15", "NET_30"] as const;
const RATE = "The GST rate is a number from 0 to 30";
export const TaxInput = z.object({
  taxRegistered: z.boolean(), taxNumber: z.string().trim().max(40, "Keep the GST number to 40 characters").nullable(), taxRatePct: z.number(RATE).min(0, RATE).max(30, RATE), pricesIncludeTax: z.boolean(), terms: z.enum(TERMS),
});

/** GST registration, rate (anything outside 0 to 30 is refused) and number, whether prices include it, and the default payment terms. */
export async function saveTax(user: Owner, t: z.infer<typeof TaxInput>) {
  const d = parsed(TaxInput, t, { taxRatePct: "taxRate" });
  await db.business.update({
    where: { id: user.businessId },
    data: { taxRegistered: d.taxRegistered, taxNumber: d.taxNumber || null, taxRateBps: Math.round(d.taxRatePct * 100), pricesIncludeTax: d.pricesIncludeTax, defaultPaymentTerms: d.terms },
  });
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const SeasonInput = z.object({ id: z.string().nullable().optional(), name: z.string().trim().min(1, "Give the season a name").max(60, "Keep the name to 60 characters"), startsOn: day, endsOn: day, defaultTriggerCm: z.number().int("The trigger is a whole number of centimetres").min(0, "The trigger is from 0 to 50 cm").max(50, "The trigger is from 0 to 50 cm") });

/** Adds a snow season, or (with an id of this business's) updates one. Ends before it starts: TransitionError. */
export async function saveSeason(user: Owner, s: z.infer<typeof SeasonInput>) {
  const d = parsed(SeasonInput, s);
  if (d.endsOn < d.startsOn) throw new TransitionError("The season ends before it starts");
  const old = d.id ? await db.season.findFirst({ where: { id: d.id, businessId: user.businessId } }) : null;
  const moved = !old || dateOnly(old.startsOn) !== d.startsOn || dateOnly(old.endsOn) !== d.endsOn; // two that overlapped already can still be edited
  const over = moved && await db.season.findFirst({ where: { businessId: user.businessId, NOT: { id: d.id ?? "" }, startsOn: { lte: toDbDate(d.endsOn) }, endsOn: { gte: toDbDate(d.startsOn) } } });
  if (over) throw new TransitionError(`${over.name} already covers some of those days`, "startsOn");
  const data = { name: d.name, startsOn: toDbDate(d.startsOn), endsOn: toDbDate(d.endsOn), defaultTriggerCm: d.defaultTriggerCm };
  if (d.id) await db.season.updateMany({ where: { id: d.id, businessId: user.businessId }, data });
  else await db.season.create({ data: { ...data, businessId: user.businessId } });
}

/**
 * Merge a patch into the settings JSON; the first thing wrong with it comes back in plain words. The business row is
 * locked from the read to the write, so two saves at once each keep the other's change.
 */
export async function patchSettings(user: Owner, patch: Partial<Record<keyof Settings, unknown>> | ((now: Settings) => Partial<Record<keyof Settings, unknown>>)) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Business" WHERE id = ${user.businessId} FOR NO KEY UPDATE`;
    const biz = await tx.business.findUniqueOrThrow({ where: { id: user.businessId } });
    const next = SettingsSchema.safeParse({ ...(biz.settings as object), ...(typeof patch === "function" ? patch(parseSettings(biz.settings)) : patch) });
    if (!next.success) throw new TransitionError(next.error.issues[0].message);
    await tx.business.update({ where: { id: biz.id }, data: { settings: next.data as Prisma.InputJsonValue } });
    return next.data;
  });
}

/** Reminder timing and the arrival windows. A window with no name is dropped; a new one (no key) gets a key. */
export async function saveSchedule(user: Owner, d: { reminderDaysBefore: string | number; reminderHour: string | number; windows: { key?: string; label: string; from: string; to: string }[] }) {
  d.windows.forEach((w, i) => {
    const label = w.label.trim();
    if (!label) return;
    if (!w.from || !w.to) throw new TransitionError(`${label} needs a start and an end`, `${w.from ? "winTo" : "winFrom"}:${i}`);
    if (w.from >= w.to) throw new TransitionError(`${label} has to end after it starts`, `winTo:${i}`);
  });
  if (!d.windows.some((w) => w.label.trim())) throw new TransitionError("Keep at least one arrival window", "winLabel:0");
  const arrivalWindows = d.windows
    .map((w, i) => ({ key: w.key || `w${i}-${w.label.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 12)}`, label: w.label.trim(), from: w.from, to: w.to }))
    .filter((w) => w.label);
  await patchSettings(user, { reminderDaysBefore: d.reminderDaysBefore, reminderHour: d.reminderHour, arrivalWindows });
}

/** None left = back to the built-in four. */
export const saveQuickReplies = (user: Owner, replies: string[]) => {
  const quickReplies = replies.map((r) => r.trim()).filter(Boolean);
  return patchSettings(user, { quickReplies: quickReplies.length ? quickReplies : undefined });
};

/** What the phone assistant may say. Blank rows are dropped; a half-filled one is refused. An empty list is allowed: it then answers nothing. */
export const saveAssistantFacts = async (user: Owner, qs: string[], as: string[]) => {
  const half = qs.findIndex((q, i) => !!q.trim() !== !!(as[i] ?? "").trim());
  if (half >= 0) throw new TransitionError(qs[half].trim() ? `“${qs[half].trim().slice(0, 80)}” needs an answer` : `The answer “${as[half].trim().slice(0, 60)}…” needs a question`);
  return patchSettings(user, { assistantFacts: qs.map((q, i) => ({ q: q.trim(), a: (as[i] ?? "").trim() })).filter((f) => f.q || f.a) });
};

/** Snow pricing: the depth tiers a new plan starts from (blank rows dropped), and what a billable return visit costs. */
export async function saveSnowPricing(user: Owner, d: { cms: string[]; adds: string[]; returnVisitPct: string | number | undefined }) {
  const pct = z.coerce.number().int().min(0).max(200).safeParse(d.returnVisitPct === "" ? undefined : d.returnVisitPct);
  if (d.returnVisitPct !== undefined && d.returnVisitPct !== "" && !pct.success) throw new TransitionError("The return visit share is a whole number from 0 to 200");
  await patchSettings(user, { depthTiers: tiersFromRows(d.cms, d.adds), returnVisitPct: pct.success ? pct.data : undefined });
}

/** Their own brand colour; etc. blue or null = no colour of their own. A colour too light to read is refused. */
export const saveBrandColor = (user: Owner, color: string | null) => patchSettings(user, { brandColor: color?.trim().toLowerCase().replace(/^#(1a68cc|1d6fd8)$/, "") || null });
