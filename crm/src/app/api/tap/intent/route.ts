// Tap to Pay app: the PaymentIntent for an invoice's whole balance (plus the client's tip), which the phone then collects (ops/tap.ts startTap).
// The same invoice and balance always get the same intent back, so this can be asked again safely. Owners only.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { MAX_TIP_CENTS } from "@/server/billing/adjustments";
import { startTap } from "@/server/ops/tap";
import { tapEnabled } from "@/server/stripe";

export async function POST(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  if (!tapEnabled()) return Response.json({ error: "Tap to Pay isn't set up." }, { status: 404 });
  const b = z.object({ invoiceId: z.string().min(1).max(40), tipCents: z.number().int().min(0).max(MAX_TIP_CENTS).default(0) }).safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: b.error.issues[0]?.path[0] === "tipCents" ? "Check the tip (up to $500)." : "Invoice not found" }, { status: b.error.issues[0]?.path[0] === "tipCents" ? 400 : 404 });
  const r = await startTap(user.businessId, b.data.invoiceId, b.data.tipCents);
  if (!r.ok) return Response.json({ error: r.error }, { status: r.status });
  return Response.json(r);
}
