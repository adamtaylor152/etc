// Business-wide settings writes, shared by the web's Settings page (settings/actions.ts) and the phone app
// (/api/app/owner/settings): the business details, the automation switches, tax and terms, and snow seasons.
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { toDbDate } from "../dates";
import { db } from "../db";
import { SETTING_DAYS, SETTING_LABELS, SettingsSchema, type ToggleKey } from "../settings";
import { TransitionError } from "../status/visit";

type Owner = { businessId: string };

/** The business details form. A field left out (undefined) keeps its value; a blank one is cleared. */
export type BusinessDetails = {
  name?: string; legalName?: string | null; phone?: string | null; helpEmail?: string | null; etransferEmail?: string | null; website?: string | null;
  googleReviewUrl?: string | null; mailingAddress?: string | null; depotAddress?: string | null; depotLat?: string | null; depotLng?: string | null;
};
const TEXT = ["legalName", "phone", "helpEmail", "etransferEmail", "website", "googleReviewUrl", "mailingAddress", "depotAddress"] as const;

export async function saveBusinessDetails(user: Owner, d: BusinessDetails) {
  const opt = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() || null);
  const num = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() ? z.coerce.number().min(-180).max(180).parse(v.trim()) : null);
  const data: Prisma.BusinessUpdateInput = Object.fromEntries(TEXT.map((k) => [k, opt(d[k])]));
  if (d.name !== undefined) data.name = z.string().min(1).max(80).parse(d.name.trim());
  data.depotLat = num(d.depotLat);
  data.depotLng = num(d.depotLng);
  await db.business.update({ where: { id: user.businessId }, data });
}

/**
 * The automation switches (only the keys in SETTING_LABELS; one left out keeps its value), the follow-up days beside
 * some of them, the late fee and the auto-pay wait. Other settings keep their values. Out of range: TransitionError.
 */
export async function saveAutomations(user: Owner, input: {
  toggles: Partial<Record<ToggleKey, boolean>>; days?: Partial<Record<(typeof SETTING_DAYS)[keyof typeof SETTING_DAYS], string>>;
  lateFee?: { lateFeeCents: number; lateFeeBps: number }; autoPayGraceDays?: number;
}) {
  const biz = await db.business.findUniqueOrThrow({ where: { id: user.businessId } });
  const toggles = Object.fromEntries(Object.entries(input.toggles).filter(([k, v]) => k in SETTING_LABELS && typeof v === "boolean"));
  const parsed = SettingsSchema.safeParse({ ...(biz.settings as object), ...toggles, ...input.days, ...input.lateFee, ...(input.autoPayGraceDays !== undefined ? { autoPayGraceDays: input.autoPayGraceDays } : {}) });
  if (!parsed.success) throw new TransitionError("Days must be a whole number from 1 to 60, and the late fee no more than $1,000 plus 25%");
  await db.business.update({ where: { id: biz.id }, data: { settings: parsed.data as Prisma.InputJsonValue } });
  return parsed.data;
}

export const TERMS = ["DUE_ON_RECEIPT", "NET_7", "NET_15", "NET_30"] as const;
export const TaxInput = z.object({
  taxRegistered: z.boolean(), taxNumber: z.string().trim().max(40).nullable(), taxRatePct: z.number().min(0).max(30), pricesIncludeTax: z.boolean(), terms: z.enum(TERMS),
});

/** GST registration, rate and number, whether prices include it, and the default payment terms. */
export async function saveTax(user: Owner, t: z.infer<typeof TaxInput>) {
  const d = TaxInput.parse(t);
  await db.business.update({
    where: { id: user.businessId },
    data: { taxRegistered: d.taxRegistered, taxNumber: d.taxNumber || null, taxRateBps: Math.round(d.taxRatePct * 100), pricesIncludeTax: d.pricesIncludeTax, defaultPaymentTerms: d.terms },
  });
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const SeasonInput = z.object({ id: z.string().nullable().optional(), name: z.string().trim().min(1).max(60), startsOn: day, endsOn: day, defaultTriggerCm: z.number().int().min(0).max(50) });

/** Adds a snow season, or (with an id of this business's) updates one. Ends before it starts: TransitionError. */
export async function saveSeason(user: Owner, s: z.infer<typeof SeasonInput>) {
  const d = SeasonInput.parse(s);
  if (d.endsOn < d.startsOn) throw new TransitionError("The season ends before it starts");
  const data = { name: d.name, startsOn: toDbDate(d.startsOn), endsOn: toDbDate(d.endsOn), defaultTriggerCm: d.defaultTriggerCm };
  if (d.id) await db.season.updateMany({ where: { id: d.id, businessId: user.businessId }, data });
  else await db.season.create({ data: { ...data, businessId: user.businessId } });
}
