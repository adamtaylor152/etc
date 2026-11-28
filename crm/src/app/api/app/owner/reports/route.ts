// The phone app's Reports summary (owners): ?period=month|last-month|year|12m (the web's presets; default this month).
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { REPORT_PERIODS, reportSummary } from "@/server/ops/app-comms";

const Period = z.enum(REPORT_PERIODS as [string, ...string[]]).catch("month");

export async function GET(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const period = Period.parse(new URL(req.url).searchParams.get("period") ?? "month");
  return Response.json(await reportSummary(user.businessId, period), { headers: { "Cache-Control": "no-store" } });
}
