// Notifications on or off for the browser that calls (usePush in src/components/sw-register.tsx). Anyone signed in,
// crew included: a row only ever belongs to the caller, and a device moves to whoever turns them on there last.
import { z } from "zod";
import { currentUser } from "@/server/auth";
import { db } from "@/server/db";
import { pushEndpointOk, pushPublicKey } from "@/server/push";

const Endpoint = z.string().max(1000).refine(pushEndpointOk);
const Sub = z.object({ endpoint: Endpoint, keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }) });

export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  if (!pushPublicKey()) return Response.json({ error: "Notifications are not set up" }, { status: 404 });
  const s = Sub.safeParse(await req.json().catch(() => null));
  if (!s.success) return Response.json({ error: "That device can't take notifications" }, { status: 400 });
  const data = { businessId: user.businessId, userId: user.id, p256dh: s.data.keys.p256dh, auth: s.data.keys.auth, userAgent: req.headers.get("user-agent")?.slice(0, 300) };
  await db.pushSubscription.upsert({ where: { endpoint: s.data.endpoint }, create: { endpoint: s.data.endpoint, ...data }, update: data });
  return Response.json({ ok: true });
}

export async function DELETE(req: Request) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const s = z.object({ endpoint: z.string().max(1000) }).safeParse(await req.json().catch(() => null));
  if (!s.success) return Response.json({ error: "Missing device" }, { status: 400 });
  await db.pushSubscription.deleteMany({ where: { endpoint: s.data.endpoint, userId: user.id } });
  return Response.json({ ok: true });
}
