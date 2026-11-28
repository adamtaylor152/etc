// The phone app's "My time": the caller's own week (?week=YYYY-MM-DD, any day in it). Crew and owners; no costs.
import { currentUser } from "@/server/auth";
import { myWeek } from "@/server/ops/app-crew";

export async function GET(req: Request) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  return Response.json(await myWeek(user, new URL(req.url).searchParams.get("week")), { headers: { "Cache-Control": "no-store" } });
}
