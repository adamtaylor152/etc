// The phone app signs out: its session ends here, not just on the phone, and its push token goes, so a phone that
// is handed on stops getting this person's notices.
import { headers } from "next/headers";
import { z } from "zod";
import { currentUser } from "@/server/auth";
import { db } from "@/server/db";
import { sha256 } from "@/server/tokens";

export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const raw = (await headers()).get("authorization")?.match(/^Bearer (\S+)$/)?.[1];
  if (raw) await db.session.deleteMany({ where: { id: sha256(raw), userId: user.id } });
  const b = z.object({ pushToken: z.string().max(200).nullish() }).safeParse(await req.json().catch(() => ({})));
  if (b.success && b.data.pushToken) await db.appPushToken.deleteMany({ where: { token: b.data.pushToken, userId: user.id } });
  return Response.json({ ok: true });
}
