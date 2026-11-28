// One time entry (owners): POST { action: "stop" } stops a forgotten running clock (ops/costing.ts stopEntry);
// DELETE removes an entry that isn't approved (deleteTime), as the web's /timesheets does.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { deleteTime, stopEntry } from "@/server/ops/costing";
import { TransitionError } from "@/server/status/visit";

const Body = z.object({ action: z.literal("stop") });

export async function POST(req: Request, ctx: RouteContext<"/api/app/owner/timesheets/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Unknown action" }, { status: 400 });
  try {
    await stopEntry(user, (await ctx.params).id);
    return Response.json({ ok: true });
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
}

export async function DELETE(_req: Request, ctx: RouteContext<"/api/app/owner/timesheets/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  try {
    await deleteTime(user, (await ctx.params).id);
    return Response.json({ ok: true });
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
}
