// The phone app records a payment taken outside the card terminal (owners): cash, e-Transfer, cheque or other. More
// than the balance is refused unless keepExtra says to keep the rest as account credit (same rule as the web form).
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { invoiceDetail } from "@/server/ops/app-billing";
import { recordPaymentKeepingExtra } from "@/server/ops/credits";
import { TransitionError } from "@/server/status/visit";

const Body = z.object({
  method: z.enum(["CASH", "ETRANSFER", "CHEQUE", "OTHER"]), amountCents: z.number().int().positive().max(10_000_000),
  reference: z.string().max(100).default(""), note: z.string().max(300).default(""), keepExtra: z.boolean().default(false),
});

export async function POST(req: Request, ctx: RouteContext<"/api/app/invoices/[id]/payments">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Enter the amount" }, { status: 400 });
  const id = (await ctx.params).id;
  if (!(await invoiceDetail(user.businessId, id))) return Response.json({ error: "Invoice not found" }, { status: 404 });
  try {
    await recordPaymentKeepingExtra(user, { invoiceId: id, ...b.data });
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
  return Response.json(await invoiceDetail(user.businessId, id));
}
