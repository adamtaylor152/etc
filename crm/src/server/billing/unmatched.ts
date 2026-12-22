// Suggesting which invoice(s) an unmatched payment belongs to, and validating how it's split. Pure, unit-tested.
import { cad } from "../money";

export type OpenInvoice = { id: string; number: number; etransferRef: string; balanceCents: number; clientName: string; email: string; issuedOn: string | null };
export type Suggestion = { invoice: OpenInvoice; score: number; reasons: string[] };

const words = (s: string | null | undefined) => (s ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);

// The page scores every payment it shows against the same list, so each invoice's name is split once.
const splitNames = new WeakMap<OpenInvoice, string[]>();
const nameWordsOf = (inv: OpenInvoice) => {
  let w = splitNames.get(inv);
  if (!w) splitNames.set(inv, (w = words(inv.clientName)));
  return w;
};

/**
 * Rank open invoices for a payment. Signals: exact balance, a balance the payment covers in full alongside others,
 * shared name words (last names count most), digits in the message that look like an invoice number, and recency.
 */
export function suggestInvoices(p: { amountCents: number; sender: string | null; message: string | null }, open: OpenInvoice[], limit = 5): Suggestion[] {
  const senderWords = words(p.sender);
  const msgWords = words(p.message);
  const msgNumbers = new Set((p.message ?? "").match(/\d{1,6}/g) ?? []);
  const scored: Suggestion[] = [];
  for (const inv of open) {
    let score = 0;
    const reasons: string[] = [];
    if (inv.balanceCents === p.amountCents) { score += 50; reasons.push("same amount"); }
    else if (inv.balanceCents < p.amountCents) { score += 5; reasons.push("payment covers it"); }
    const nameWords = nameWordsOf(inv);
    const last = nameWords.at(-1);
    const shared = nameWords.filter((w) => senderWords.includes(w) || msgWords.includes(w));
    if (last && shared.includes(last)) { score += 35; reasons.push("same last name"); }
    else if (shared.length) { score += 20; reasons.push("name match"); }
    const emailUser = inv.email.split("@")[0]?.toLowerCase();
    if (emailUser && emailUser.length > 2 && (p.message ?? "").toLowerCase().includes(emailUser)) { score += 20; reasons.push("email in message"); }
    if (msgNumbers.has(String(inv.number))) { score += 30; reasons.push(`mentions #${inv.number}`); }
    if (score > 0) scored.push({ invoice: inv, score, reasons });
  }
  // Dates are YYYY-MM-DD, so plain comparison is date order (and far quicker than localeCompare over thousands of ties).
  const newest = (a: string, b: string) => (a === b ? 0 : a < b ? 1 : -1);
  return scored.sort((a, b) => b.score - a.score || newest(a.invoice.issuedOn ?? "", b.invoice.issuedOn ?? "")).slice(0, limit);
}

export type Allocation = { invoiceId: string; amountCents: number };

/**
 * What a one-click match leaves over that reads as a tip: the extra on top of the whole balance, when it is at most a
 * third of it ($58 for a $50 invoice). ponytail: a fixed ratio; a bigger extra is more likely a second invoice, so it stays to match.
 */
export function likelyTip(remainingCents: number, balanceCents: number): number {
  const extra = remainingCents - balanceCents;
  return extra > 0 && extra * 3 <= balanceCents ? extra : 0;
}

/** Throws a readable message if a split doesn't add up. Returns allocations with zero rows removed. */
export function validateAllocations(remainingCents: number, allocations: Allocation[], balances: Map<string, number>, tipCents = 0): Allocation[] {
  const rows = allocations.filter((a) => a.invoiceId && a.amountCents > 0);
  if (!rows.length) throw new Error("Pick an invoice and an amount");
  if (new Set(rows.map((r) => r.invoiceId)).size !== rows.length) throw new Error("Each invoice can only appear once");
  const total = rows.reduce((a, r) => a + r.amountCents, 0);
  if (!Number.isInteger(tipCents) || tipCents < 0) throw new Error("Check the tip");
  if (total + tipCents > remainingCents) throw new Error(`That's more than the payment (${cad(remainingCents)} left)`);
  for (const r of rows) {
    const bal = balances.get(r.invoiceId);
    if (bal == null) throw new Error("That invoice isn't open any more");
    if (r.amountCents > bal) throw new Error("An amount is more than that invoice's balance");
  }
  return rows;
}
