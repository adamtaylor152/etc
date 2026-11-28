// The phone app moves a visit to another day (owners). A timed visit keeps its time; storm visits stay put.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { moveVisitToDay } from "@/server/ops/app-owner";
import { TransitionError } from "@/server/status/visit";

const Body = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });

export async function POST(req: Request, ctx: RouteContext<"/api/app/owner/visits/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Pick a day" }, { status: 400 });
  try {
    return Response.json(await moveVisitToDay(user, (await ctx.params).id, b.data.date));
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
}
