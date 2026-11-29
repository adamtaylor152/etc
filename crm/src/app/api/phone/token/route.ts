// A Telnyx login for this browser, so calls can ring in it. It can only receive: the server places calls.
import { currentUser } from "@/server/auth";
import { fields } from "@/server/http";
import { softphoneToken } from "@/server/ops/softphone";
import { TransitionError } from "@/server/status/visit";

export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in" }, { status: 401 });
  const b = fields(await req.json().catch(() => null));
  try {
    return Response.json(await softphoneToken(user, b.device), { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 400 });
    throw e;
  }
}
