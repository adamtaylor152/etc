// The phone app: who is signed in, what they may use, and whether they are on the clock. Crew and owners.
import { currentUser } from "@/server/auth";
import { db } from "@/server/db";
import { tapEnabled } from "@/server/stripe";

export async function GET() {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const clockedIn = !!(await db.timeEntry.findFirst({ where: { userId: user.id, endedAt: null }, select: { id: true } }));
  return Response.json({
    user: { id: user.id, name: user.name, email: user.email, role: user.role },
    clockedIn, tapToPay: user.role === "OWNER" && tapEnabled(),
  });
}
