// The phone app's Messages (owners): every conversation with clients (and unknown numbers), unread first, then newest.
import { currentOwner } from "@/server/auth";
import { conversations } from "@/server/ops/app-comms";

export async function GET() {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  return Response.json(await conversations(user.businessId), { headers: { "Cache-Control": "no-store" } });
}
