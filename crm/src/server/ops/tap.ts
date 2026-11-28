// Tap to Pay: the invoices the phone app can take payment for, and recording a payment it took.
// The app reports back (settle) and so does the webhook (payment_intent.succeeded): whichever comes first records it,
// the other finds it already there (recordPayment is idempotent on the PaymentIntent id).
import Stripe from "stripe";
import { db } from "@/server/db";
import { enqueue, kickOutbox } from "@/server/email/outbox";
import { env } from "@/server/env";
import { recordPayment } from "@/server/ops/invoices";
import { clientName } from "@/server/queries";
import { TransitionError } from "@/server/status/visit";
import { tapIntent, tapPi } from "@/server/stripe";

/**
 * One PaymentIntent per invoice balance. Stripe returns the same intent for the same key (for 24 hours), so another
 * phone, an app restart, a second invoice in between, or two taps on Charge at once can't start a second charge while
 * the first may have gone through. Once a payment is recorded the balance changes, and so does the key. Pure, unit-tested.
 */
export const tapIntentKey = (inv: { id: string; totalCents: number; amountPaidCents: number }) => `tap:${inv.id}:${inv.totalCents}:${inv.amountPaidCents}`;

export type TapStart =
  | { ok: true; id: string; clientSecret: string; amountCents: number }
  | { ok: true; paid: true; number: number; amountCents: number; recorded: boolean }
  | { ok: false; status: number; error: string };

/** The intent to collect for an invoice's whole balance, or "already paid" when this invoice's intent went through. */
export async function startTap(businessId: string, invoiceId: string): Promise<TapStart> {
  const inv = await db.invoice.findFirst({ where: { id: invoiceId, businessId } });
  if (!inv) return { ok: false, status: 404, error: "Invoice not found" };
  const balanceCents = inv.totalCents - inv.amountPaidCents;
  if (!["DRAFT", "AWAITING_PAYMENT"].includes(inv.status) || balanceCents <= 0) return { ok: false, status: 409, error: `Invoice #${inv.number} has nothing owing.` };
  let pi: Stripe.PaymentIntent;
  try {
    pi = await tapIntent({ id: inv.id, businessId, number: inv.number, balanceCents }, tapIntentKey(inv));
  } catch (e) {
    // Two asks at once: Stripe answers the second with "key in use" while the first is being made.
    if (e instanceof Stripe.errors.StripeIdempotencyError || (e as { statusCode?: number })?.statusCode === 409) return { ok: false, status: 409, error: "That payment is still starting. Try again in a moment." };
    throw e;
  }
  if (pi.status === "succeeded") {
    const done = await settleTap(pi.id); // it went through and wasn't recorded yet: record it, never charge again
    return { ok: true, paid: true, number: inv.number, amountCents: pi.amount_received, recorded: done?.recorded ?? true };
  }
  if (pi.status === "processing") return { ok: false, status: 409, error: "The last tap for this invoice is still going through. Wait a moment, then check again." };
  if (pi.status === "canceled") return { ok: false, status: 409, error: "This invoice's payment was cancelled in Stripe. Change the invoice or try again tomorrow." };
  return { ok: true, id: pi.id, clientSecret: pi.client_secret!, amountCents: pi.amount };
}

export type TapInvoice = { id: string; number: number; clientName: string; balanceCents: number; draft: boolean };

/** Open invoices with something owing, newest first. Drafts too: the job may have just been finished in the driveway. */
export async function openInvoices(businessId: string, q = ""): Promise<TapInvoice[]> {
  const text = q.trim().slice(0, 80);
  const n = /^#?\d+$/.test(text) ? Number(text.replace("#", "")) : null;
  if (n != null && n > 2_147_483_647) return []; // past an Int column: no such invoice, and the query would throw
  // Every word must match a name field, so "Alice Smith" finds first name Alice, last name Smith.
  const words = text.split(/\s+/).filter(Boolean).slice(0, 5);
  const word = (w: string) => ({ OR: ["firstName", "lastName", "companyName"].map((f) => ({ [f]: { contains: w, mode: "insensitive" as const } })) });
  const rows = await db.invoice.findMany({
    where: {
      businessId, status: { in: ["DRAFT", "AWAITING_PAYMENT"] },
      ...(n != null ? { number: n } : words.length ? { client: { AND: words.map(word) } } : {}),
    },
    include: { client: true }, orderBy: { createdAt: "desc" }, take: 100,
  });
  return rows.map((i) => ({ id: i.id, number: i.number, clientName: clientName(i.client), balanceCents: i.totalCents - i.amountPaidCents, draft: i.status === "DRAFT" }))
    .filter((i) => i.balanceCents > 0).slice(0, 50);
}

/** The payment's reference: "Interac" for a debit tap, else the card brand. Pure, unit-tested. */
export function tapLabel(pmd: Pick<Stripe.Charge.PaymentMethodDetails, "type"> & { card_present?: { brand: string | null } | null } | null | undefined) {
  if (pmd?.type === "interac_present") return "Tap to Pay (Interac)";
  const brand = pmd?.card_present?.brand;
  return brand ? `Tap to Pay (${brand[0].toUpperCase()}${brand.slice(1)})` : "Tap to Pay";
}

/**
 * Record a Tap to Pay PaymentIntent on its invoice, once. Null if it isn't one of ours or isn't paid yet.
 * An invoice voided meanwhile can't take it: the owners are emailed to refund it.
 */
export async function settleTap(piId: string): Promise<{ invoiceId: string; number: number; recorded: boolean } | null> {
  const pi = await tapPi(piId);
  const invoiceId = pi.metadata?.invoiceId;
  if (pi.metadata?.tap !== "1" || !invoiceId || pi.status !== "succeeded") return null;
  const inv = await db.invoice.findUnique({ where: { id: invoiceId } });
  if (!inv || inv.businessId !== pi.metadata.businessId) return null;
  const charge = pi.latest_charge as Stripe.Charge | null;
  const fee = (charge?.balance_transaction as Stripe.BalanceTransaction | null)?.fee;
  try {
    await recordPayment({ id: null, businessId: inv.businessId }, {
      invoiceId: inv.id, method: "CARD", amountCents: pi.amount_received, stripePaymentIntentId: pi.id,
      reference: tapLabel(charge?.payment_method_details), feeCents: fee ?? undefined,
    });
    return { invoiceId: inv.id, number: inv.number, recorded: true };
  } catch (e) {
    if (!(e instanceof TransitionError)) throw e;
    for (const to of env.ownerEmails) await enqueue(db, { businessId: inv.businessId, template: "owner.notice", to, priority: 2, dedupeKey: `stripe:${pi.id}:${inv.id}:unrecorded:${to}`, props: { title: `Refund needed: Tap to Pay for void invoice #${inv.number}`, body: `$${(pi.amount_received / 100).toFixed(2)} was tapped for invoice #${inv.number}, which is void, so it was not recorded. Refund it in Stripe (payment ${pi.id}). An Interac refund needs the client's card tapped again.`, path: `/invoices/${inv.id}` } });
    kickOutbox();
    return { invoiceId: inv.id, number: inv.number, recorded: false };
  }
}
