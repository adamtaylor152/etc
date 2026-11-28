// Invoice money + status rules. Pure, unit-tested. Integer cents throughout.
import type { InvoiceStatus, PaymentTerms } from "@/generated/prisma/client";
import { addDays } from "../dates";

export type TaxSettings = { taxRegistered: boolean; taxRateBps: number; pricesIncludeTax: boolean };

/**
 * Not GST-registered (etc. today): no tax at all. Registered + tax-included prices: total unchanged, and
 * taxCents is the GST portion inside it (shown as "includes GST"). Registered + tax-extra: GST added on top.
 */
export function invoiceTotals(lineTotals: number[], discountCents: number, tax: TaxSettings, priorNetCents = 0) {
  const subtotalCents = lineTotals.reduce((a, b) => a + b, 0);
  const net = Math.max(0, subtotalCents - discountCents);
  if (!tax.taxRegistered) return { subtotalCents, discountCents, taxCents: 0, totalCents: net, taxIncluded: false };
  // priorNetCents: earlier pieces of one price billed in parts (seasonal instalments). A piece's tax is what the running
  // total's tax grew by, so the pieces' tax adds up to exactly the tax on the whole price (no cent drift from rounding each).
  const taxOn = tax.pricesIncludeTax ? (n: number) => Math.round(n - n / (1 + tax.taxRateBps / 10_000)) : (n: number) => Math.round((n * tax.taxRateBps) / 10_000);
  const taxCents = taxOn(priorNetCents + net) - taxOn(priorNetCents);
  return { subtotalCents, discountCents, taxCents, totalCents: tax.pricesIncludeTax ? net : net + taxCents, taxIncluded: tax.pricesIncludeTax };
}

/** Credit lines (negative: "Less deposit", account credits) stand for a deposit or credit used once, so the draft editor leaves them alone. */
export const isCreditLine = (l: { totalCents: number }) => l.totalCents < 0;

/** What an invoice's tax was worked out on: its work lines (not credit lines) less its discount. Pure, unit-tested. */
export const workNetCents = (lines: { totalCents: number }[], discountCents: number) =>
  Math.max(0, lines.filter((l) => !isCreditLine(l)).reduce((n, l) => n + l.totalCents, 0) - discountCents);

/**
 * Why an edited draft can't be saved, or null. `lineTotals` are the editable lines, `creditCents` what the fixed credit
 * lines take off: the lines must still cover the credits (or that money would vanish), then the discount, then what's been paid.
 */
export function draftEditProblem(lineTotals: number[], creditCents: number, discountCents: number, paidCents: number, tax: TaxSettings): string | null {
  if (!lineTotals.length) return "Add at least one line";
  if (lineTotals.some((c) => !Number.isInteger(c) || c < 0) || !Number.isInteger(discountCents) || discountCents < 0) return "Check the amounts";
  // Credits are tax-included money, so they are compared with what the work comes to with tax.
  if (invoiceTotals(lineTotals, 0, tax).totalCents < creditCents) return "The lines can't total less than the deposit or credit already applied to this invoice";
  if (discountCents > lineTotals.reduce((a, b) => a + b, 0) || invoiceTotals(lineTotals, discountCents, tax).totalCents < creditCents) return "The discount is more than the invoice";
  if (invoiceTotalsWithCredits(lineTotals, creditCents, discountCents, tax).totalCents < paidCents) return "The total can't be less than what's already been paid";
  return null;
}

/**
 * Totals for an invoice that also takes off money already paid (a deposit, account credit). Tax is worked out on the
 * work itself (lines less discount); the credits are tax-included money and come off the total afterwards, so GST is
 * neither under-charged nor under-reported. `lineTotals` are the work lines only (no negative credit lines).
 * subtotalCents stays "every line added up", credits included, as it is stored and shown.
 */
export function invoiceTotalsWithCredits(lineTotals: number[], creditCents: number, discountCents: number, tax: TaxSettings, priorNetCents = 0) {
  const t = invoiceTotals(lineTotals, discountCents, tax, priorNetCents);
  return { ...t, subtotalCents: t.subtotalCents - creditCents, totalCents: Math.max(0, t.totalCents - creditCents) };
}

export const TERMS_LABEL: Record<PaymentTerms, string> = { DUE_ON_RECEIPT: "On receipt", NET_7: "7 days", NET_15: "15 days", NET_30: "30 days" };
export const TERMS_DAYS:Record<PaymentTerms, number> = { DUE_ON_RECEIPT: 0, NET_7: 7, NET_15: 15, NET_30: 30 };
export const dueDate = (issuedOn: string, terms: PaymentTerms) => addDays(issuedOn, TERMS_DAYS[terms]);

/**
 * Status after payments change. Draft/void are only changed by explicit actions, except a draft paid in full. A written-off
 * invoice that gets paid in full after all is paid (part-paid, it stays written off). A sent invoice with nothing left to
 * pay (its total brought down to what was paid) is paid; a $0 draft stays a draft until it is issued.
 */
export function statusAfterPayments(current: InvoiceStatus, totalCents: number, paidCents: number): InvoiceStatus {
  if (current === "VOID") return current;
  if (paidCents >= totalCents && (totalCents > 0 || (current !== "DRAFT" && current !== "BAD_DEBT"))) return "PAID";
  if (current === "BAD_DEBT") return current;
  if (current === "PAID") return "AWAITING_PAYMENT"; // a payment was removed/refunded
  return current;
}

export type InvoiceView = "DRAFT" | "AWAITING_PAYMENT" | "PARTIAL" | "PAST_DUE" | "PAID" | "BAD_DEBT" | "VOID";
/** What to show: adds computed PAST_DUE and PARTIAL to the stored status. */
export function invoiceView(i: { status: InvoiceStatus; dueOn: string | null; totalCents: number; amountPaidCents: number }, today: string): InvoiceView {
  if (i.status !== "AWAITING_PAYMENT") return i.status;
  if (i.dueOn && i.dueOn < today) return "PAST_DUE";
  if (i.amountPaidCents > 0 && i.amountPaidCents < i.totalCents) return "PARTIAL";
  return "AWAITING_PAYMENT";
}

/** Which reminder (1 or 2) is due today, if any: 3 and 10 days past due, never more than two. */
export function reminderDue(i: { status: InvoiceStatus; dueOn: string | null; remindersSent: number }, today: string): 1 | 2 | null {
  if (i.status !== "AWAITING_PAYMENT" || !i.dueOn) return null;
  if (i.remindersSent === 0 && today >= addDays(i.dueOn, 3)) return 1;
  if (i.remindersSent === 1 && today >= addDays(i.dueOn, 10)) return 2;
  return null;
}

/** Where money emails go: the client's billing contact if one has an email, otherwise the client. Pure, unit-tested. */
export const billingEmail = (clientEmail: string, contacts: { isBilling: boolean; email: string | null }[]) =>
  contacts.find((c) => c.isBilling && c.email)?.email ?? clientEmail;

/**
 * The one-time late fee an invoice should get today, in cents (0 = none). Flat amount plus a share of what is still owing.
 * Pure, unit-tested.
 */
export function lateFeeDue(
  inv: { status: InvoiceStatus; kind: string; dueOn: string | null; totalCents: number; amountPaidCents: number; lateFeeAppliedAt: Date | null },
  today: string, s: { lateFee: boolean; lateFeeDays: number; lateFeeCents: number; lateFeeBps: number },
) {
  const owing = inv.totalCents - inv.amountPaidCents;
  if (!s.lateFee || inv.status !== "AWAITING_PAYMENT" || inv.kind !== "STANDARD" || inv.lateFeeAppliedAt || !inv.dueOn || owing <= 0) return 0;
  if (today < addDays(inv.dueOn, s.lateFeeDays)) return 0;
  if (today > addDays(inv.dueOn, s.lateFeeDays + 7)) return 0; // long overdue before the rule existed (or was switched on): leave it to the owner
  return s.lateFeeCents + Math.round((owing * s.lateFeeBps) / 10_000);
}

export const etransferRef = (number: number) => `ETC-${number}`;

/** Why a deposit setting can't be saved, or null. A percent is a whole number: it is stored, shown and printed as one. */
export function depositSettingProblem(type: string, value: number): string | null {
  if (type === "PERCENT" && (!Number.isInteger(value) || value < 0 || value > 100)) return "Use a whole percent from 0 to 100 for the deposit, or a $ amount";
  return null;
}

/**
 * A deposit is part of the job's price paid ahead, so it may only be asked for while the job's invoices plus the deposit
 * stay within that price: the job's invoices so far (work lines, before discount) plus the deposit pass the job's price
 * (its lines less its discount) and the deposit must close. A visit or a few dollars of materials leave it payable; one
 * invoice for nearly the whole job does not (the client would pay ~150%). Pure, unit-tested.
 */
export const depositPastPrice = (billedWorkCents: number, depositTotalCents: number, jobPriceCents: number) => billedWorkCents + depositTotalCents > jobPriceCents;
/**
 * How a deposit still asking for money closes once it must (depositPastPrice). Unpaid: voided. Part-paid: brought down
 * to what was paid, which is then credited on that invoice. Paid in full or void: nothing to close. Not past the price:
 * left open, and its money stays on it until it closes (only a closed deposit is credited). Pure, unit-tested.
 */
export function depositOnJobInvoice(d: { status: InvoiceStatus; totalCents: number; amountPaidCents: number; appliedToInvoiceId: string | null }, billedInFull: boolean): "void" | "shrink" | null {
  if (d.status !== "AWAITING_PAYMENT" || !billedInFull) return null;
  if (d.amountPaidCents <= 0) return d.appliedToInvoiceId ? null : "void";
  return d.amountPaidCents < d.totalCents ? "shrink" : null;
}

/**
 * Money refunded from a deposit that was already taken off a job invoice. It comes back first out of the deposit's unused
 * remainder (account credit), then out of the "Less deposit" line on that invoice (which then asks for it again). What
 * neither covers was already spent on another invoice: `unplaced`, which the refund form refuses. Pure, unit-tested.
 */
export function depositRefundSplit(refundCents: number, restCreditCents: number, lineCreditCents: number) {
  const fromRest = Math.min(refundCents, Math.max(0, restCreditCents));
  const fromLine = Math.min(refundCents - fromRest, Math.max(0, lineCreditCents));
  return { fromRest, fromLine, unplaced: refundCents - fromRest - fromLine };
}

/** The line a refund the client keeps leaves on a sent invoice (refundSettleCents): it lowers what the invoice asks for. */
export const REFUND_KEPT_LINE = "Refunded, not owed";

/**
 * A refund on a paid invoice re-opens it for the refunded amount. When the client doesn't owe that back (goodwill, a
 * price correction), this is how much to take off the invoice so it is paid again: refunds not already settled this way,
 * never more than the balance. Pure, unit-tested.
 */
export function refundSettleCents(i: { status: InvoiceStatus; totalCents: number; amountPaidCents: number; refundedCents: number; settledCents: number }) {
  if (i.status !== "AWAITING_PAYMENT") return 0;
  return Math.max(0, Math.min(i.totalCents - i.amountPaidCents, i.refundedCents - i.settledCents));
}

/**
 * A job's revenue from its invoices, one rule for the job page, the jobs report and the snow plan report: the lines that
 * are this job's work (the line's job, or its visit's job), less its share of each invoice's discount. Credit lines ("Less
 * deposit", account credit) carry no job: they are money already paid, not revenue. Callers leave out deposit invoices
 * (the work is billed in full on the job's own invoice), void and written-off invoices. An invoice for several jobs counts
 * for each only its own lines. Pure, unit-tested.
 */
export function jobRevenueCents(jobId: string, invoices: { discountCents: number; lines: { totalCents: number; jobId: string | null }[] }[]) {
  let cents = 0;
  for (const inv of invoices) {
    const work = inv.lines.filter((l) => l.jobId), mine = work.filter((l) => l.jobId === jobId).reduce((n, l) => n + l.totalCents, 0);
    const all = work.reduce((n, l) => n + l.totalCents, 0);
    cents += mine - (all > 0 ? Math.round((inv.discountCents * mine) / all) : 0);
  }
  return cents;
}

/** Deposit amount for a quote total. Pure, unit-tested. */
export function depositCents(totalCents: number, type: string, value: number) {
  if (type === "PERCENT") return Math.round((totalCents * Math.min(100, Math.max(0, value))) / 100);
  if (type === "FIXED") return Math.min(totalCents, Math.max(0, value));
  return 0;
}

/** How much paid deposit to credit on a new invoice: never more than the invoice itself. Pure, unit-tested. */
export function depositCredit(invoiceCents: number, deposits: { id: string; paidCents: number }[]) {
  let left = invoiceCents;
  const use: { id: string; cents: number }[] = [];
  for (const d of deposits) {
    const c = Math.min(d.paidCents, left);
    if (c <= 0) break;
    use.push({ id: d.id, cents: c });
    left -= c;
  }
  return use;
}
