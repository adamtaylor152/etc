// The phone app's requests (bookings), newest first (owners). ?status=open (default) | converted | archived | all.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { requestList } from "@/server/ops/app-owner";

export async function GET(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const status = z.enum(["open", "converted", "archived", "all"]).catch("open").parse(new URL(req.url).searchParams.get("status") ?? "open");
  return Response.json({ requests: await requestList(user.businessId, status) }, { headers: { "Cache-Control": "no-store" } });
}
