// The phone app's client screen (owners): contact info, properties, open work, money owed and recent activity.
import { currentOwner } from "@/server/auth";
import { clientDetail } from "@/server/ops/app-owner";

export async function GET(_req: Request, ctx: RouteContext<"/api/app/owner/clients/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const d = await clientDetail(user.businessId, (await ctx.params).id);
  if (!d) return Response.json({ error: "Client not found" }, { status: 404 });
  return Response.json(d, { headers: { "Cache-Control": "no-store" } });
}
