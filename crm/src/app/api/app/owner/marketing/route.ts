// The phone app's Marketing campaigns list (owners), read-only: creating and sending stay on the web.
import { currentOwner } from "@/server/auth";
import { campaignList } from "@/server/ops/app-admin";

export async function GET() {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  return Response.json(await campaignList(user.businessId), { headers: { "Cache-Control": "no-store" } });
}
