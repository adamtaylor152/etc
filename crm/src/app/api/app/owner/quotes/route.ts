// The phone app's quotes (owners), newest first. ?status=open (default) | draft | awaiting | approved | closed | all.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { quoteList } from "@/server/ops/app-owner";

export async function GET(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const status = z.enum(["open", "draft", "awaiting", "approved", "closed", "all"]).catch("open").parse(new URL(req.url).searchParams.get("status") ?? "open");
  return Response.json({ quotes: await quoteList(user.businessId, status) }, { headers: { "Cache-Control": "no-store" } });
}
