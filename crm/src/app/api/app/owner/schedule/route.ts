// The phone app's schedule (owners): every visit, task and assessment for everyone, by day. ?from=YYYY-MM-DD (today) &days=1..14 (7).
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { addDays, todayLocal } from "@/server/dates";
import { agenda } from "@/server/ops/app-owner";

export async function GET(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const sp = new URL(req.url).searchParams;
  const from = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).catch(todayLocal()).parse(sp.get("from") ?? todayLocal());
  const days = z.coerce.number().int().min(1).max(14).catch(7).parse(sp.get("days") ?? 7);
  const to = addDays(from, days - 1);
  return Response.json({ from, to, days: await agenda(user.businessId, from, to) }, { headers: { "Cache-Control": "no-store" } });
}
