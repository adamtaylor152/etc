// The phone app's day clock: clock in or out, with the same rules as the /time page (src/server/status/clock.ts).
// Crew and owners, the caller's own time only. Clocking out also clears where their phone last was (ops/costing.ts).
import { z } from "zod";
import { currentUser } from "@/server/auth";
import { db } from "@/server/db";
import { clockIn, clockOut } from "@/server/ops/costing";
import { TransitionError } from "@/server/status/visit";

const status = async (userId: string) => {
  const open = await db.timeEntry.findFirst({ where: { userId, endedAt: null }, orderBy: { startedAt: "desc" } });
  return { clockedIn: !!open, since: open?.startedAt ?? null, onVisit: !!open?.visitId };
};

export async function GET() {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  return Response.json(await status(user.id));
}

export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = z.object({ action: z.enum(["in", "out"]) }).safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Clock in or out?" }, { status: 400 });
  try {
    await (b.data.action === "in" ? clockIn(user) : clockOut(user));
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
  return Response.json(await status(user.id));
}
