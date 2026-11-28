// The phone app, step 2 of signing in: trade the emailed code for a session of the app's own, sent back as
// "Authorization: Bearer" from then on. A code is single use, 10 minutes, and only good for the address it went to.
// Five tries per address (thirty per IP) in 15 minutes, then further tries are refused.
import { z } from "zod";
import { newSession } from "@/server/auth";
import { businessId, db } from "@/server/db";
import { clientIp, limited } from "@/server/http";
import { appCodeRaw, consumeToken } from "@/server/tokens";

export async function POST(req: Request) {
  const b = z.object({ email: z.email().max(200), code: z.string().regex(/^\d{6}$/) }).safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Enter the 6-digit code from the email" }, { status: 400 });
  const email = b.data.email.trim().toLowerCase();
  if (await limited(`app-verify-ip:${clientIp(req) ?? "?"}`, 30, 900_000) || await limited(`app-verify-email:${email}`, 5, 900_000)
    || await limited(`app-verify-day:${email}`, 20, 86_400_000)) { // guessing a 6-digit code stays hopeless; the emailed web link still signs them in
    return Response.json({ error: "Too many tries. Wait 15 minutes, then ask for a new code." }, { status: 429 });
  }
  const user = await db.user.findFirst({ where: { businessId: await businessId(), email, active: true } });
  const res = user ? await consumeToken(db, appCodeRaw(user.id, b.data.code), ["APP_CODE"]) : null;
  if (!user || !res?.ok || res.token.userId !== user.id) return Response.json({ error: "That code is wrong or has expired." }, { status: 401 });
  return Response.json({ session: await newSession(user.id, user.businessId), user: { id: user.id, name: user.name, email: user.email, role: user.role } });
}
