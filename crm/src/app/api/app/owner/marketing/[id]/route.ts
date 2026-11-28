// One campaign for the phone app (owners), read-only: its content and, once sent, its numbers.
import { currentOwner } from "@/server/auth";
import { campaignDetail } from "@/server/ops/app-admin";

export async function GET(_req: Request, ctx: RouteContext<"/api/app/owner/marketing/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const d = await campaignDetail(user.businessId, (await ctx.params).id);
  if (!d) return Response.json({ error: "Campaign not found" }, { status: 404 });
  return Response.json(d, { headers: { "Cache-Control": "no-store" } });
}
