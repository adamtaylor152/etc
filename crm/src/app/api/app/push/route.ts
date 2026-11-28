// The phone app turns notifications on (its Expo push token) or off. Crew and owners. A token only ever belongs to the
// caller, and a phone moves to whoever signs in on it last.
import { z } from "zod";
import { currentUser } from "@/server/auth";
import { db } from "@/server/db";
import { expoTokenOk } from "@/server/push";

const Token = z.object({ token: z.string().max(200).refine(expoTokenOk), platform: z.enum(["ios", "android"]).default("ios") });

export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Token.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "That isn't a push token" }, { status: 400 });
  const data = { businessId: user.businessId, userId: user.id, platform: b.data.platform };
  await db.appPushToken.upsert({ where: { token: b.data.token }, create: { token: b.data.token, ...data }, update: data });
  return Response.json({ ok: true });
}

export async function DELETE(req: Request) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = z.object({ token: z.string().max(200) }).safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Missing token" }, { status: 400 });
  await db.appPushToken.deleteMany({ where: { token: b.data.token, userId: user.id } });
  return Response.json({ ok: true });
}
