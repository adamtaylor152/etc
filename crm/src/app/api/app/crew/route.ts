// The owners' live crew map in the phone app (src/server/ops/location.ts). Owners only.
import { currentOwner } from "@/server/auth";
import { crewOnMap } from "@/server/ops/location";

export async function GET() {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  return Response.json({ crew: await crewOnMap(user.businessId), at: new Date().toISOString() }, { headers: { "Cache-Control": "no-store" } });
}
