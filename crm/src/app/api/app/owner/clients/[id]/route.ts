// The phone app's client screen (owners): contact info, properties, open work, money owed, the card on file and recent
// activity. POST removes the saved card or turns auto-pay off, the two card changes an owner may make (same as the web).
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { db } from "@/server/db";
import { clientDetail } from "@/server/ops/app-owner";
import { removeCard, setAutoPay } from "@/server/ops/autopay";

export async function GET(_req: Request, ctx: RouteContext<"/api/app/owner/clients/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const d = await clientDetail(user.businessId, (await ctx.params).id);
  if (!d) return Response.json({ error: "Client not found" }, { status: 404 });
  return Response.json(d, { headers: { "Cache-Control": "no-store" } });
}

const Body = z.object({ action: z.enum(["removeCard", "autoPayOff"]) });

export async function POST(req: Request, ctx: RouteContext<"/api/app/owner/clients/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Bad request" }, { status: 400 });
  const client = await db.client.findFirst({ where: { id: (await ctx.params).id, businessId: user.businessId }, select: { id: true } });
  if (!client) return Response.json({ error: "Client not found" }, { status: 404 });
  const who = { actorType: "USER" as const, actorUserId: user.id };
  if (b.data.action === "removeCard") await removeCard(client.id, who);
  else await setAutoPay(client.id, false, who);
  return Response.json(await clientDetail(user.businessId, client.id));
}
