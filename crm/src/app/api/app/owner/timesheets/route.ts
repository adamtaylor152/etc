// The phone app's time sheets (owners): GET one week of everyone's time (?week=YYYY-MM-DD, any day in it; this week by
// default). POST approves a person's week or everyone's time up to a date, un-approves a person's week, or adds time by
// hand, through ops/costing.ts as the web's /timesheets does; the answer is the week again.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { timesheetWeek } from "@/server/ops/app-team";
import { addTime, approveTime, parseHours, unapproveTime } from "@/server/ops/costing";
import { TransitionError } from "@/server/status/visit";

export async function GET(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  return Response.json(await timesheetWeek(user.businessId, new URL(req.url).searchParams.get("week")), { headers: { "Cache-Control": "no-store" } });
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a date");
const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve"), userId: z.string().min(1).max(64).optional(), from: day.optional(), to: day }),
  z.object({ action: z.literal("unapprove"), userId: z.string().min(1).max(64), from: day, to: day }),
  z.object({ action: z.literal("add"), userId: z.string().min(1).max(64), date: day, hours: z.string().trim().min(1, "Enter the time worked").max(20), note: z.string().max(500).optional() }),
]);

export async function POST(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: b.error.issues[0]?.message ?? "Check the details" }, { status: 400 });
  const a = b.data;
  try {
    let count: number | undefined;
    if (a.action === "approve") count = await approveTime(user, { userId: a.userId, from: a.from, to: a.to });
    else if (a.action === "unapprove") await unapproveTime(user, { userId: a.userId, from: a.from, to: a.to });
    else await addTime(user, { userId: a.userId, date: a.date, minutes: parseHours(a.hours), note: a.note });
    const week = await timesheetWeek(user.businessId, a.action === "add" ? a.date : a.from ?? a.to);
    return Response.json({ ...week, approved: count }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
}
