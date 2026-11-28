// The phone app's invoice screen (owners): GET the invoice; POST send it by email, mark it handed over, or void it.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { invoiceDetail } from "@/server/ops/app-billing";
import { markSent, sendInvoice, voidInvoice } from "@/server/ops/invoices";
import { TransitionError } from "@/server/status/visit";

export async function GET(_req: Request, ctx: RouteContext<"/api/app/invoices/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const d = await invoiceDetail(user.businessId, (await ctx.params).id);
  if (!d) return Response.json({ error: "Invoice not found" }, { status: 404 });
  return Response.json(d, { headers: { "Cache-Control": "no-store" } });
}

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("send") }),
  z.object({ action: z.literal("markSent") }),
  z.object({ action: z.literal("void"), reason: z.string().trim().min(1).max(300) }),
]);

export async function POST(req: Request, ctx: RouteContext<"/api/app/invoices/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Say why it's void" }, { status: 400 });
  const id = (await ctx.params).id;
  if (!(await invoiceDetail(user.businessId, id))) return Response.json({ error: "Invoice not found" }, { status: 404 });
  try {
    if (b.data.action === "send") await sendInvoice(user, id);
    else if (b.data.action === "markSent") await markSent(user, id);
    else await voidInvoice(user, id, b.data.reason);
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
  return Response.json(await invoiceDetail(user.businessId, id));
}
