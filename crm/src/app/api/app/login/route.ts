// The phone app, step 1 of signing in: email a 6-digit code to a team member (crew or owner). The same answer whether
// or not the email is on the team, so this never reveals who is. Step 2 is /api/app/verify.
import { z } from "zod";
import { businessId, db } from "@/server/db";
import { enqueue, kickOutbox } from "@/server/email/outbox";
import { clientIp, limited } from "@/server/http";

export async function POST(req: Request) {
  const b = z.object({ email: z.email().max(200) }).safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Enter your email" }, { status: 400 });
  const email = b.data.email.trim().toLowerCase();
  // The IP limit first: once it trips, this caller stops using up the allowance of the address they typed.
  if (!(await limited(`app-login-ip:${clientIp(req) ?? "?"}`, 20, 900_000)) && !(await limited(`app-login-email:${email}`, 5, 900_000))
    && !(await limited(`app-login-day:${email}`, 20, 86_400_000))) { // a day's worth: nobody can fill an owner's inbox or the day's email allowance
    const bid = await businessId();
    const user = await db.user.findFirst({ where: { businessId: bid, email, active: true } });
    if (user) {
      await enqueue(db, { businessId: bid, template: "team.app_code", to: user.email, priority: 1, props: { userId: user.id } });
      kickOutbox();
    }
  }
  return Response.json({ ok: true });
}
