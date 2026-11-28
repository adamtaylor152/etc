// Tap to Pay: the invoices the phone app can take payment for, and recording a payment it took.
// The app reports back (settle) and so does the webhook (payment_intent.succeeded): whichever comes first records it,
// the other finds it already there (recordPayment is idempotent on the PaymentIntent id).
import type Stripe from "stripe";
import { db } from "@/server/db";
import { enqueue, kickOutbox } from "@/server/email/outbox";
import { env } from "@/server/env";
import { recordPayment } from "@/server/ops/invoices";
import { clientName } from "@/server/queries";
import { TransitionError } from "@/server/status/visit";
import { tapPi } from "@/server/stripe";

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
