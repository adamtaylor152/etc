// One expense (owners): DELETE removes it (ops/costing.ts deleteExpense), as the web's /expenses does.
import { currentOwner } from "@/server/auth";
import { deleteExpense } from "@/server/ops/costing";
import { TransitionError } from "@/server/status/visit";

export async function DELETE(_req: Request, ctx: RouteContext<"/api/app/owner/expenses/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  try {
    await deleteExpense(user, (await ctx.params).id);
    return Response.json({ ok: true });
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
}
