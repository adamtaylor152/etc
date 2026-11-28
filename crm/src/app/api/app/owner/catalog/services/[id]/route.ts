// One service (owners): GET it with what the form picks from; POST { action: "save", ...fields } edits it through
// ops/services.ts saveService, { action: "archive", active } archives or restores it (setServiceActive), as on the web.
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { checklistOk, serviceDetail } from "@/server/ops/app-catalog";
import { saveService, setServiceActive } from "@/server/ops/services";
import { TransitionError } from "@/server/status/visit";

const Body = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("save"),
    name: z.string(), description: z.string(), category: z.string(), pricingMode: z.string(), price: z.string(), unit: z.string(),
    isAddon: z.boolean(), duration: z.string(), cost: z.string(), taxExempt: z.boolean(), checklistTemplateId: z.string(),
    bookable: z.boolean(), bookingLabel: z.string(), active: z.boolean(),
  }),
  z.object({ action: z.literal("archive"), active: z.boolean() }),
]);

export async function GET(_req: Request, ctx: RouteContext<"/api/app/owner/catalog/services/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const v = await serviceDetail(user.businessId, (await ctx.params).id);
  if (!v) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json(v, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(req: Request, ctx: RouteContext<"/api/app/owner/catalog/services/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Bad request" }, { status: 400 });
  const { id } = await ctx.params;
  if (!(await serviceDetail(user.businessId, id))) return Response.json({ error: "Not found" }, { status: 404 });
  try {
    if (b.data.action === "archive") await setServiceActive(user, id, b.data.active);
    else {
      if (b.data.checklistTemplateId && !(await checklistOk(user.businessId, b.data.checklistTemplateId))) return Response.json({ error: "That checklist is gone" }, { status: 400 });
      await saveService(user, id, b.data); // the form rules ignore "action"
    }
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    if (e instanceof z.ZodError) return Response.json({ error: e.issues[0].message }, { status: 400 });
    throw e;
  }
  revalidatePath("/settings/price-book");
  return Response.json(await serviceDetail(user.businessId, id));
}
