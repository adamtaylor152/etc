// The phone app's quote editor with options (good / better / best), optional lines and a discount, as the web's quote
// editor has them. Writes go through createQuote / updateQuote (ops/quotes.ts), so the same rules hold: 2-4 options that
// have lines, a line with no option is common to every option, at most one recommended. This file only parses and shapes.
import { z } from "zod";
import { db } from "@/server/db";
import { OPTION_KEYS, quoteOptions } from "@/server/status/quote";
import { TransitionError } from "@/server/status/visit";
import { quoteDetail } from "./app-owner";
import { appCanEditQuote, QuoteLine } from "./app-sales";
import type { DiscountInput, QuoteLineInput } from "./quotes";

const OptionKey = z.enum(OPTION_KEYS as [string, ...string[]]);

/** A line as the app sends it: no optionKey (or null) is common to every option. photoId: sent back as read, so a line keeps its photo. */
export const QuoteLine2 = QuoteLine.extend({ optionKey: OptionKey.nullish(), photoId: z.string().max(40).nullish() });
/** One named option; options no line uses are dropped by the op. */
export const QuoteOptionIn = z.object({ key: OptionKey, name: z.string().trim().max(60).default(""), recommended: z.boolean().default(false) });
/** Dollars off (value in cents) or a percent (value = percent x100, so 12.5% is 1250), as the web stores it. */
export const DiscountIn = z.object({ type: z.enum(["FIXED", "PERCENT"]), value: z.number().int().min(0) })
  .refine((d) => d.value <= (d.type === "PERCENT" ? 10_000 : 10_000_000), "Discount out of range");

export const QuoteOptionsIn = z.array(QuoteOptionIn).max(4)
  .refine((os) => new Set(os.map((o) => o.key)).size === os.length, "Each option once")
  .refine((os) => os.filter((o) => o.recommended).length <= 1, "Recommend one option at most");

export type AppQuoteInput = { lines: z.infer<typeof QuoteLine2>[]; options?: z.infer<typeof QuoteOptionsIn>; discount?: DiscountInput };

/** The op's line input: an option key only when the app sent options (a single-option save never carries one). */
export const appQuoteLines = (i: AppQuoteInput): QuoteLineInput[] => i.lines.map((l) => ({ ...l, optionKey: i.options?.length ? l.optionKey ?? null : null }));

/**
 * A save without `options` on a quote that has them would drop them (and every line's option): refused, so an older app
 * (or a slip) can't flatten a good / better / best quote. `options: []` is the deliberate way back to one option.
 */
export function assertKeepsOptions(current: unknown, sent: AppQuoteInput["options"]) {
  if (sent === undefined && quoteOptions(current).length) throw new TransitionError("This quote has options: update the app to edit it, or edit it on the web");
}

/** The quote screen: the read model, whether the app may edit it, and the discount as entered (dollars or percent). */
export async function appQuoteView(businessId: string, id: string) {
  const d = await quoteDetail(businessId, id);
  if (!d) return null;
  const q = await db.quote.findUniqueOrThrow({ where: { id }, select: { status: true, discountType: true, discountValue: true, lineItems: { select: { id: true, photoId: true } } } });
  const photo = new Map(q.lineItems.map((l) => [l.id, l.photoId]));
  return { ...d, lines: d.lines.map((l) => ({ ...l, photoId: photo.get(l.id) ?? null })), appCanEdit: appCanEditQuote(q), discount: { type: q.discountType === "PERCENT" ? "PERCENT" as const : "FIXED" as const, value: q.discountValue } };
}

/** The quote templates a new quote can start from, with what they fill in. */
export async function appQuoteTemplates(businessId: string) {
  const rows = await db.quoteTemplate.findMany({ where: { businessId }, orderBy: { name: "asc" } });
  return rows.map((t) => ({
    id: t.id, name: t.name, title: t.title ?? "", message: t.message ?? "", options: quoteOptions(t.options),
    lines: z.array(z.object({
      name: z.string(), description: z.string().nullish(), quantity: z.coerce.number(), unitPriceCents: z.number(), isOptional: z.boolean().default(false), isSelected: z.boolean().default(true), optionKey: z.string().nullish(),
    })).catch([]).parse(t.lines),
    discount: { type: t.discountType === "PERCENT" ? "PERCENT" as const : "FIXED" as const, value: t.discountValue },
  }));
}
