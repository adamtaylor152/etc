// Payment taken at a stop on the route (owners only: crew never handle prices). Online only, never queued: a payment
// replayed from the phone's queue could be counted twice.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { payAtStop } from "@/server/ops/credits";
import { TransitionError } from "@/server/status/visit";

const Pay = z.object({ visitId: z.string().min(1), method: z.enum(["CASH", "ETRANSFER"]), amountCents: z.number().int().min(0).max(10_000_000), tipCents: z.number().int().min(0).max(1_000_000) });

export async function POST(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again as an owner" }, { status: 401 });
  const p = Pay.safeParse(await req.json().catch(() => null));
  if (!p.success || p.data.amountCents + p.data.tipCents <= 0) return Response.json({ error: "Enter an amount" }, { status: 400 });
  try {
    await payAtStop(user, p.data.visitId, p.data);
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
  return Response.json({ ok: true });
}
