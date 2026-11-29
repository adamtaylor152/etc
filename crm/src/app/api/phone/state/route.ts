// The browser phone's poll: calls going on and who they are, and this browser saying it can ring. Crew see only their own.
import { currentUser } from "@/server/auth";
import { fields } from "@/server/http";
import { phoneState } from "@/server/ops/softphone";

export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return new Response("Sign in", { status: 401 });
  const b = fields(await req.json().catch(() => null));
  return Response.json(await phoneState(user, b), { headers: { "Cache-Control": "no-store" } });
}
