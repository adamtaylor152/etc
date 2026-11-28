// The phone app's quote screen (owners): GET options, lines and totals; POST send it to the client by email or text.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { quoteDetail } from "@/server/ops/app-owner";
import { sendQuote } from "@/server/ops/quotes";
import { TransitionError } from "@/server/status/visit";

export async function GET(_req: Request, ctx: RouteContext<"/api/app/owner/quotes/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const d = await quoteDetail(user.businessId, (await ctx.params).id);
  if (!d) return Response.json({ error: "Quote not found" }, { status: 404 });
  return Response.json(d, { headers: { "Cache-Control": "no-store" } });
}

const Body = z.object({ action: z.literal("send"), via: z.enum(["EMAIL", "SMS"]).default("EMAIL") });

export async function POST(req: Request, ctx: RouteContext<"/api/app/owner/quotes/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Send it how?" }, { status: 400 });
  const id = (await ctx.params).id;
  if (!(await quoteDetail(user.businessId, id))) return Response.json({ error: "Quote not found" }, { status: 404 });
  try {
    await sendQuote(user, id, b.data.via);
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
  return Response.json(await quoteDetail(user.businessId, id));
}
