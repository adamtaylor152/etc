// Tap to Pay app: a PaymentIntent for an invoice's whole balance, which the phone then collects. Owners only.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { db } from "@/server/db";
import { tapEnabled, tapIntent } from "@/server/stripe";

export async function POST(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  if (!tapEnabled()) return Response.json({ error: "Tap to Pay isn't set up." }, { status: 404 });
  const b = z.object({ invoiceId: z.string().min(1).max(40) }).safeParse(await req.json().catch(() => null));
  const inv = b.success ? await db.invoice.findFirst({ where: { id: b.data.invoiceId, businessId: user.businessId } }) : null;
  if (!inv) return Response.json({ error: "Invoice not found" }, { status: 404 });
  const balanceCents = inv.totalCents - inv.amountPaidCents;
  if (!["DRAFT", "AWAITING_PAYMENT"].includes(inv.status) || balanceCents <= 0) return Response.json({ error: `Invoice #${inv.number} has nothing owing.` }, { status: 409 });
  const pi = await tapIntent({ id: inv.id, businessId: inv.businessId, number: inv.number, balanceCents });
  return Response.json({ id: pi.id, clientSecret: pi.client_secret, amountCents: balanceCents });
}
