// Tap to Pay: the invoices the phone app can take payment for, and recording a payment it took.
// The app reports back (settle) and so does the webhook (payment_intent.succeeded): whichever comes first records it,
// the other finds it already there (recordPayment is idempotent on the PaymentIntent id).
import type Stripe from "stripe";
import { sessionTip, tipOptions } from "@/server/billing/adjustments";
import { db } from "@/server/db";
import { enqueue, kickOutbox } from "@/server/email/outbox";
import { env } from "@/server/env";
import { recordPayment } from "@/server/ops/invoices";
import { clientName } from "@/server/queries";
import { getSettings } from "@/server/settings";
import { TransitionError } from "@/server/status/visit";
import { tapCancel, tapIntent, tapPi } from "@/server/stripe";

/**
 * The Stripe idempotency key for a new Tap to Pay intent: the invoice, what it owes, and the intent it replaces. Two
 * creates for the same situation can only ever make one intent, and a replacement always gets a new one. Pure, unit-tested.
 */
export const tapIntentKey = (inv: { id: string; totalCents: number; amountPaidCents: number }, replacing: string | null, tipCents = 0) =>
  `tap:${inv.id}:${inv.totalCents}:${inv.amountPaidCents}:${replacing ?? "first"}${tipCents ? `:tip${tipCents}` : ""}`;

export type TapStart =
  | { ok: true; id: string; clientSecret: string; amountCents: number; tipCents: number }
  | { ok: true; paid: true; number: number; amountCents: number; recorded: boolean }
  | { ok: false; status: number; error: string };

const REUSABLE = ["requires_payment_method", "requires_confirmation", "requires_action"];

/**
 * The intent to collect for an invoice's whole balance, plus the tip the client chose on the phone (0 = none). Each invoice keeps its intent (Invoice.tapPaymentIntentId), so
 * every phone, restart and retry gets that same one, and its status is always Stripe's current one (never a cached
 * creation response). One that went through but wasn't recorded is recorded now ("paid"), never charged again; one
 * for an amount that's no longer owed (or another tip) is cancelled and replaced. The invoice row is locked meanwhile, so two asks at
 * once take turns.
 */
export async function startTap(businessId: string, invoiceId: string, tip = 0): Promise<TapStart> {
  type Settle = { settle: string; number: number; amountCents: number };
  const step = await db.$transaction(async (tx): Promise<TapStart | Settle> => {
    await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${invoiceId} FOR UPDATE`;
    const inv = await tx.invoice.findFirst({ where: { id: invoiceId, businessId } });
    if (!inv) return { ok: false as const, status: 404, error: "Invoice not found" };
    const balanceCents = inv.totalCents - inv.amountPaidCents;
    // No tips on a deposit (no work has been done yet), or when the owners turned tips off.
    const tipCents = tip > 0 && inv.kind === "STANDARD" && (await getSettings(tx, businessId)).tipsEnabled ? tip : 0;
    // Only an open invoice that owes something may be charged: a void (or paid) one gets no new tap and no reused one.
    const payable = ["DRAFT", "AWAITING_PAYMENT"].includes(inv.status) && balanceCents > 0;
    const nothing = { ok: false as const, status: 409, error: inv.status === "VOID" ? `Invoice #${inv.number} is void.` : `Invoice #${inv.number} has nothing owing.` };
    let id = inv.tapPaymentIntentId;
    // An intent already recorded as a payment is finished with, whatever is owed now.
    if (id && (await tx.payment.findFirst({ where: { stripePaymentIntentId: id }, select: { id: true } }))) id = null;
    if (!id && !payable) return nothing;
    for (let tries = 0; tries < 2; tries++) {
      if (!id) {
        id = (await tapIntent({ id: inv.id, businessId, number: inv.number, balanceCents, tipCents }, tapIntentKey(inv, inv.tapPaymentIntentId, tipCents))).id;
        await tx.invoice.update({ where: { id: inv.id }, data: { tapPaymentIntentId: id } });
      }
      const pi = await tapPi(id);
      // Went through: always recorded, even if the invoice was voided since (settleTap then asks the owners to refund it).
      if (pi.status === "succeeded") return { settle: pi.id, number: inv.number, amountCents: pi.amount_received };
      if (pi.status === "processing") return { ok: false as const, status: 409, error: "The last tap for this invoice is still going through. Wait a moment, then try again." };
      if (REUSABLE.includes(pi.status) && payable && pi.amount === balanceCents + tipCents && sessionTip(pi.metadata, pi.amount) === tipCents) return { ok: true as const, id: pi.id, clientSecret: pi.client_secret!, amountCents: pi.amount, tipCents };
      if (REUSABLE.includes(pi.status)) await tapCancel(pi.id); // voided, paid, or the amount changed: this one can't be used
      inv.tapPaymentIntentId = pi.id; // the next one replaces it (and gets its own idempotency key)
      id = null;
      if (!payable) return nothing;
    }
    return { ok: false as const, status: 409, error: "That payment couldn't be started. Try again." };
  }, { maxWait: 10_000, timeout: 30_000 });
  if (!("settle" in step)) return step;
  // Recorded after the lock is let go (recordPayment takes the same lock).
  const done = await settleTap(step.settle);
  return { ok: true, paid: true, number: step.number, amountCents: step.amountCents, recorded: done?.recorded ?? true };
}

export type TapInvoice = { id: string; number: number; clientName: string; balanceCents: number; draft: boolean; tips: { pct: number; cents: number }[] | null /* null: no tips here */ };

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
  const { tipsEnabled } = await getSettings(db, businessId);
  return rows.map((i) => ({ id: i.id, number: i.number, clientName: clientName(i.client), balanceCents: i.totalCents - i.amountPaidCents, draft: i.status === "DRAFT", tips: tipsEnabled && i.kind === "STANDARD" ? tipOptions(i.totalCents) : null }))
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
  const tip = sessionTip(pi.metadata, pi.amount_received); // kept off the invoice
  try {
    await recordPayment({ id: null, businessId: inv.businessId }, {
      invoiceId: inv.id, method: "CARD", amountCents: pi.amount_received - tip, tipCents: tip, stripePaymentIntentId: pi.id,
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
