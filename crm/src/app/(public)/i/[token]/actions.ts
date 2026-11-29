"use server";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { invoiceSignable, saveSignature } from "@/server/ops/signatures";
import { TransitionError } from "@/server/status/visit";
import { MAX_TIP_CENTS, tipCents } from "@/server/billing/adjustments";
import { db } from "@/server/db";
import { clientIp, limited } from "@/server/http";
import { getSettings } from "@/server/settings";
import { cardsOffered, customerFor } from "@/server/ops/autopay";
import { checkoutForInvoice, stripeEnabled } from "@/server/stripe";
import { peekToken } from "@/server/tokens";

/** Creates a Checkout Session for the current balance only when the client clicks Pay. */
export async function payByCard(f: FormData) {
  const token = String(f.get("t") ?? "");
  const t = await peekToken(db, token, ["INVOICE"]);
  if (!t.ok || !t.token.invoiceId || !stripeEnabled()) redirect(`/i/${encodeURIComponent(token)}`);
  const inv = await db.invoice.findUniqueOrThrow({ where: { id: t.token.invoiceId }, include: { client: true } });
  const owed = inv.totalCents - inv.amountPaidCents;
  // Partial payments (when allowed): any amount from $0.50 up to the balance.
  const asked = inv.allowPartial && f.get("amount") ? Math.round(Number(f.get("amount")) * 100) : owed;
  const balance = Number.isFinite(asked) ? Math.min(owed, Math.max(50, asked)) : owed;
  if (inv.status !== "AWAITING_PAYMENT" || balance < 50) redirect(`/i/${token}`); // Stripe's minimum is $0.50
  // The tip showing on the page when they pressed Pay (any amount is theirs to give, up to the cap).
  const picked = Number(f.get("tipCents") ?? 0);
  const tip = await tipsOn(inv) && Number.isInteger(picked) && picked > 0 ? Math.min(picked, MAX_TIP_CENTS) : 0;
  // A deposit paid from its quote's page (right after approving) comes back to that page.
  const qt = String(f.get("q") ?? "");
  const q = qt ? await peekToken(db, qt, ["QUOTE"]) : null;
  const back = q?.ok && inv.quoteId && q.token.quoteId === inv.quoteId ? `/q/${qt}` : `/i/${token}`;
  let url: string | null = null;
  try {
    // "Save this card" / "charge it automatically" (the client's own tick boxes): Checkout keeps the card on their Stripe Customer.
    const autoPay = f.get("autopay") === "on";
    const keep = (autoPay || f.get("save") === "on") && !inv.client.cardPaymentMethodId && (await cardsOffered(inv.businessId));
    const save = keep ? { customerId: await customerFor(inv.client), clientId: inv.clientId, autoPay } : undefined;
    const s = await checkoutForInvoice({ id: inv.id, businessId: inv.businessId, number: inv.number, balanceCents: balance, email: inv.client.email, tipCents: tip }, back, save);
    await db.invoice.update({ where: { id: inv.id }, data: { stripeCheckoutSessionId: s.id } });
    url = s.url;
  } catch (e) {
    console.error("stripe checkout failed", e);
  }
  redirect(url ?? `${back}?error=${encodeURIComponent("Card payments aren’t working right now. Please try e-Transfer or cash.")}`);
}

const tipsOn = async (inv: { businessId: string; kind: string }) => inv.kind === "STANDARD" && (await getSettings(db, inv.businessId)).tipsEnabled;

/** Pick (or clear) a tip. Kept on the invoice so an e-Transfer for the balance plus this is read as a tip. */
export async function chooseTip(f: FormData) {
  const token = String(f.get("t") ?? "");
  const t = await peekToken(db, token, ["INVOICE"]);
  if (!t.ok || !t.token.invoiceId) redirect(`/i/${encodeURIComponent(token)}`);
  const inv = await db.invoice.findUniqueOrThrow({ where: { id: t.token.invoiceId } });
  if (inv.status === "AWAITING_PAYMENT" && await tipsOn(inv)) {
    await db.invoice.update({ where: { id: inv.id }, data: { tipChosenCents: tipCents(inv.totalCents, String(f.get("tip") ?? ""), String(f.get("tipCustom") ?? "")) || null } });
  }
  redirect(`/i/${encodeURIComponent(token)}?tip=picked#pay`);
}

/** Optional "sign to confirm" on the invoice page. */
export async function clientSignInvoice(f: FormData) {
  const token = String(f.get("t") ?? "");
  const t = await peekToken(db, token, ["INVOICE"]);
  if (!t.ok || !t.token.invoiceId) redirect(`/i/${encodeURIComponent(token)}`);
  const inv = await db.invoice.findUniqueOrThrow({ where: { id: t.token.invoiceId } });
  if (inv.status === "BAD_DEBT") redirect(`/i/${encodeURIComponent(token)}?error=${encodeURIComponent("This invoice is closed, so there’s nothing to sign.")}`);
  // Nothing to confirm on an invoice that was never sent or was cancelled; and each signature stores an image.
  if (inv.status === "DRAFT" || !invoiceSignable(inv.status) || await limited(`invoice-sign:${inv.id}`, 5, 3_600_000)) redirect(`/i/${encodeURIComponent(token)}`);
  const h = await headers();
  try {
    await saveSignature({ businessId: inv.businessId, kind: "INVOICE", invoiceId: inv.id, clientId: inv.clientId, dataUrl: String(f.get("signature") ?? ""), signerName: String(f.get("name") ?? ""), ip: clientIp(h), userAgent: h.get("user-agent"), inPerson: false });
  } catch (e) {
    if (e instanceof TransitionError) redirect(`/i/${encodeURIComponent(token)}?error=${encodeURIComponent(e.message)}`);
    throw e;
  }
  redirect(`/i/${encodeURIComponent(token)}?signed=1`);
}
