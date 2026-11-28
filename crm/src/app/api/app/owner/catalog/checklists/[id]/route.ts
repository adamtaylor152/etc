// One checklist template (owners): GET it; POST saves its name, items, active and services through
// ops/checklists.ts saveTemplate, as the web's Settings → Checklists does.
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { checklistDetail } from "@/server/ops/app-catalog";
import { saveTemplate } from "@/server/ops/checklists";
import { TransitionError } from "@/server/status/visit";

const Body = z.object({ name: z.string().max(200), items: z.array(z.unknown()).max(100), active: z.boolean(), serviceIds: z.array(z.string()).max(200) });

export async function GET(_req: Request, ctx: RouteContext<"/api/app/owner/catalog/checklists/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const v = await checklistDetail(user.businessId, (await ctx.params).id);
  if (!v) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json(v, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(req: Request, ctx: RouteContext<"/api/app/owner/catalog/checklists/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Bad request" }, { status: 400 });
  const { id } = await ctx.params;
  if (!(await checklistDetail(user.businessId, id))) return Response.json({ error: "Not found" }, { status: 404 });
  try {
    await saveTemplate(user, { id, ...b.data });
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    if (e instanceof z.ZodError) return Response.json({ error: "Every item needs a label" }, { status: 400 });
    throw e;
  }
  revalidatePath("/settings/checklists");
  return Response.json(await checklistDetail(user.businessId, id));
}
