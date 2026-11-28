// Tap to Pay app: "the tap went through", so the invoice is marked paid and the receipt goes out now rather than when
// the webhook arrives. Stripe is asked, the app is not believed: only a succeeded PaymentIntent of ours is recorded.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { settleTap } from "@/server/ops/tap";

export async function POST(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = z.object({ paymentIntentId: z.string().regex(/^pi_\w+$/).max(80) }).safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Missing payment" }, { status: 400 });
  const done = await settleTap(b.data.paymentIntentId);
  if (!done) return Response.json({ error: "Stripe doesn't show that payment as paid yet. It will be recorded when it is." }, { status: 409 });
  return Response.json(done);
}
