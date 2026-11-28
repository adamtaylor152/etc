// The phone app's request screen (owners): GET what they asked for; POST archive it (not going ahead) or unarchive it.
// Converting to a quote or job stays in the CRM (the app opens the request there).
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { requestDetail } from "@/server/ops/app-owner";
import { setRequestArchived } from "@/server/ops/requests";

export async function GET(_req: Request, ctx: RouteContext<"/api/app/owner/requests/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const d = await requestDetail(user.businessId, (await ctx.params).id);
  if (!d) return Response.json({ error: "Request not found" }, { status: 404 });
  return Response.json(d, { headers: { "Cache-Control": "no-store" } });
}

const Body = z.object({ action: z.enum(["archive", "unarchive"]), reason: z.string().max(200).optional() });

export async function POST(req: Request, ctx: RouteContext<"/api/app/owner/requests/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Archive or unarchive?" }, { status: 400 });
  const id = (await ctx.params).id;
  if (!(await requestDetail(user.businessId, id))) return Response.json({ error: "Request not found" }, { status: 404 });
  await setRequestArchived(user, id, b.data.action === "archive", b.data.reason);
  return Response.json(await requestDetail(user.businessId, id));
}
