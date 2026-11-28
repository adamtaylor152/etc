// The phone app changes a payment (owners): refund part or all of it (cards go back through Stripe; cash and
// e-Transfer are recorded as handed back), or remove a cash/e-Transfer one entered by mistake.
import Stripe from "stripe";
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { deletePayment } from "@/server/ops/invoices";
import { refundPayment } from "@/server/ops/refunds";
import { TransitionError } from "@/server/status/visit";

const Body = z.discriminatedUnion("action", [
  // expectRefundedCents: what the app saw as already refunded, so two refunds from two screens can't both go.
  z.object({ action: z.literal("refund"), amountCents: z.number().int().positive().max(10_000_000), expectRefundedCents: z.number().int().min(0), reason: z.string().max(300).default("") }),
  z.object({ action: z.literal("delete") }),
]);

export async function POST(req: Request, ctx: RouteContext<"/api/app/payments/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Enter the amount to refund" }, { status: 400 });
  const paymentId = (await ctx.params).id;
  try {
    if (b.data.action === "refund") await refundPayment(user, { paymentId, amountCents: b.data.amountCents, expectRefundedCents: b.data.expectRefundedCents, reason: b.data.reason || undefined });
    else await deletePayment(user, paymentId);
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    // Stripe said no (an Interac payment, which has to be refunded with the card tapped again; or the card is gone).
    if (e instanceof Stripe.errors.StripeError) return Response.json({ error: e.message }, { status: 409 });
    if ((e as { code?: string })?.code === "P2025") return Response.json({ error: "Payment not found" }, { status: 404 });
    throw e;
  }
  return Response.json({ ok: true });
}
