// The phone app's snow screen (owners): GET the season, open and recent storms, and the forecast; POST "It's snowing"
// starts a storm for today at the depth given (plans whose trigger it meets get visits). With a storm already going it is refused (409) unless `another` is true.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { itsSnowing, snowStatus } from "@/server/ops/app-owner";
import { TransitionError } from "@/server/status/visit";

export async function GET() {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  return Response.json(await snowStatus(user.businessId), { headers: { "Cache-Control": "no-store" } });
}

const Body = z.object({ cm: z.number().int().min(0).max(300), notes: z.string().max(1000).optional(), another: z.boolean().optional() });

export async function POST(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "How much snow (cm)?" }, { status: 400 });
  try {
    return Response.json(await itsSnowing(user, b.data.cm, b.data.notes, b.data.another));
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
}
