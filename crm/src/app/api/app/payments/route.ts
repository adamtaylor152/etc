// The phone app's payments list (owners): the latest payments of every kind.
import { currentOwner } from "@/server/auth";
import { recentPayments } from "@/server/ops/app-billing";

export async function GET() {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  return Response.json({ payments: await recentPayments(user.businessId) }, { headers: { "Cache-Control": "no-store" } });
}
