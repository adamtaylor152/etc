// The Tap to Pay app signs in: it trades the one-time link from Settings › Tap to Pay (a LOGIN token, 20 minutes,
// single use) for a session of its own, sent back as "Authorization: Bearer" from then on. Owners only.
import { z } from "zod";
import { newSession } from "@/server/auth";
import { db } from "@/server/db";
import { clientIp, limited } from "@/server/http";
import { consumeToken } from "@/server/tokens";

export async function POST(req: Request) {
  if (await limited(`tap-pair:${clientIp(req) ?? "?"}`, 10, 900_000)) return Response.json({ error: "Too many tries. Wait a few minutes." }, { status: 429 });
  const t = z.object({ t: z.string().min(20).max(100) }).safeParse(await req.json().catch(() => null));
  const res = t.success ? await consumeToken(db, t.data.t, ["LOGIN"]) : null;
  if (!res?.ok || !res.token.userId) return Response.json({ error: "That link has expired or was used. Make a new one in Settings › Tap to Pay." }, { status: 401 });
  const user = await db.user.findUnique({ where: { id: res.token.userId } });
  if (!user?.active || user.role !== "OWNER" || user.businessId !== res.token.businessId) return Response.json({ error: "Only an owner can take payments." }, { status: 403 });
  return Response.json({ session: await newSession(user.id, user.businessId), name: user.name });
}
