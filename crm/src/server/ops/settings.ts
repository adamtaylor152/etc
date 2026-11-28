// Business-wide settings writes, shared by the web's Settings page (settings/actions.ts) and the phone app
// (/api/app/owner/settings): the business details and the automation switches.
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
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
