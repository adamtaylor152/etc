// Refund, overpayment and tip rules. Pure, unit-tested. Integer cents throughout.
import type { PaymentMethod, PaymentStatus } from "@/generated/prisma/client";
import { cad } from "../money";

type Paid = { amountCents: number; refundedCents: number };

/** How much of a payment can still be refunded. A tip is not part of it (refund a tip in Stripe). */
export const refundableCents = (p: Paid) => Math.max(0, p.amountCents - p.refundedCents);

/** Why this refund can't go ahead, or null. */
export function refundProblem(p: Paid, cents: number): string | null {
  if (!Number.isInteger(cents) || cents <= 0) return "Enter an amount to refund";
  const left = refundableCents(p);
  if (left === 0) return "This payment is already fully refunded";
  if (cents > left) return `Only ${cad(left)} of this payment is left to refund`;
  return null;
}

export const paymentStatusAfterRefund = (p: Paid): PaymentStatus =>
  p.refundedCents <= 0 ? "SUCCEEDED" : p.refundedCents >= p.amountCents ? "REFUNDED" : "PARTIALLY_REFUNDED";

/**
 * Where a refund goes. Card payments taken through Stripe are refunded by Stripe: the stored id is "<pi>" or
 * "<pi>:<invoiceId>" (several invoices in one checkout), or a Checkout Session id when the session had no intent.
 * Everything else (cash, e-Transfer, cheque) is only recorded: the owner sends the money back.
 */
export type RefundRoute = { via: "stripe"; paymentIntent: string } | { via: "stripe"; checkoutSession: string } | { via: "manual" } | { via: "none"; why: string };
export function refundRoute(p: { method: PaymentMethod; stripePaymentIntentId: string | null; stripeCheckoutSessionId: string | null }): RefundRoute {
  if (p.method !== "CARD") return { via: "manual" };
  const id = p.stripePaymentIntentId?.split(":")[0];
  if (id?.startsWith("pi_")) return { via: "stripe", paymentIntent: id };
  const cs = [id, p.stripeCheckoutSessionId].find((x) => x?.startsWith("cs_"));
  if (cs) return { via: "stripe", checkoutSession: cs };
  return { via: "none", why: "This card payment has no Stripe charge on record. Refund it in Stripe; it will show here." };
}

/** Same payment, same starting point, same amount -> same key, so a double submit can't refund twice. */
export const refundIdempotencyKey = (paymentId: string, refundedBeforeCents: number, cents: number) => `refund:${paymentId}:${refundedBeforeCents}:${cents}`;

/** A payment bigger than the balance: the invoice takes what it is owed, the rest becomes account credit. */
export function splitOverpayment(balanceCents: number, amountCents: number) {
  const appliedCents = Math.max(0, Math.min(balanceCents, amountCents));
  return { appliedCents, creditCents: amountCents - appliedCents };
}

/** Tip carried in a Checkout Session's metadata (never the whole session): the webhook takes it off the invoice payment. */
export function sessionTip(metadata: Record<string, string> | null | undefined, amountTotalCents: number) {
  const raw = metadata?.tipCents ?? "";
  const t = /^\d{1,7}$/.test(raw) ? Number(raw) : 0;
  return t < amountTotalCents ? t : 0;
}

export const TIP_PERCENTS = [15, 25, 35] as const;
export const MAX_TIP_CENTS = 50_000;
/** The tips to suggest on an invoice: each percent of its total, rounded to the whole dollar (at least $1). Two that round to the same amount show once. */
export function tipOptions(invoiceTotalCents: number): { pct: number; cents: number }[] {
  if (invoiceTotalCents <= 0) return [];
  const all = TIP_PERCENTS.map((pct) => ({ pct, cents: Math.min(MAX_TIP_CENTS, Math.max(100, Math.round((invoiceTotalCents * pct) / 10_000) * 100)) }));
  return all.filter((o, i) => i === 0 || o.cents > all[i - 1].cents);
}
/** Tip for a choice: "15" | "25" | "35" (percent of the invoice total, rounded) or "custom" (dollars typed). Anything else is no tip. */
export function tipCents(invoiceTotalCents: number, choice: string, customDollars?: string | number | null): number {
  if (choice === "custom") {
    const c = Math.round(Number(customDollars) * 100);
    return Number.isFinite(c) && c > 0 ? Math.min(c, MAX_TIP_CENTS) : 0;
  }
  return TIP_PERCENTS.some((p) => String(p) === choice) ? tipOptions(invoiceTotalCents).findLast((o) => o.pct <= Number(choice))?.cents ?? 0 : 0;
}

/** The extra on an e-Transfer that is a tip rather than an overpayment: the tip the client picked, or one we suggested. */
export const etransferTips = (inv: { totalCents: number; tipChosenCents: number | null; kind: string }, tipsEnabled: boolean) =>
  tipsEnabled && inv.kind === "STANDARD" ? [...(inv.tipChosenCents ? [inv.tipChosenCents] : []), ...tipOptions(inv.totalCents).map((o) => o.cents)] : [];

/** Share `cents` by weight, to the cent: everyone gets their whole cents, leftover cents go to the largest remainders (then list order). */
export function splitCents(cents: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0) return weights.map(() => 0);
  const raw = weights.map((w) => (cents * w) / sum);
  const out = raw.map(Math.floor);
  const order = raw.map((r, i) => ({ i, rest: r - out[i] })).sort((a, b) => b.rest - a.rest || a.i - b.i);
  for (let left = cents - out.reduce((a, b) => a + b, 0), k = 0; left > 0; left--, k++) out[order[k].i]++;
  return out;
}
