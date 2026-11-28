// One conversation (owners). id is a client id, or "n" + the digits of a number nobody is linked to (as the web's
// /messages/[key]). GET reads it and marks its incoming texts read (as the web does); POST { body } sends a text.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { sendInThread, thread } from "@/server/ops/app-comms";
import { TransitionError } from "@/server/status/visit";

export async function GET(_req: Request, ctx: RouteContext<"/api/app/owner/messages/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const t = await thread(user.businessId, (await ctx.params).id);
  if (!t) return Response.json({ error: "Conversation not found" }, { status: 404 });
  return Response.json(t, { headers: { "Cache-Control": "no-store" } });
}

const Body = z.object({ body: z.string().trim().min(1).max(1000) });

export async function POST(req: Request, ctx: RouteContext<"/api/app/owner/messages/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Type a message" }, { status: 400 });
  const key = (await ctx.params).id;
  if (!(await thread(user.businessId, key, { markRead: false }))) return Response.json({ error: "Conversation not found" }, { status: 404 });
  try {
    const id = await sendInThread(user, key, b.data.body);
    return Response.json({ id, thread: await thread(user.businessId, key) }, { status: 201 });
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
}
