// The phone app reports where it is, for the owners' live crew map (src/server/ops/location.ts). Crew and owners.
// Kept only while the caller is on the clock; otherwise it answers tracking: false, which tells the app to stop.
import { z } from "zod";
import { currentUser } from "@/server/auth";
import { recordLocation } from "@/server/ops/location";

const Fix = z.object({
  lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180),
  accuracy: z.number().min(0).max(100_000).nullish(), at: z.iso.datetime().nullish(),
});

export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const f = Fix.safeParse(await req.json().catch(() => null));
  if (!f.success) return Response.json({ error: "Bad location" }, { status: 400 });
  return Response.json({ tracking: await recordLocation(user.id, f.data) });
}
