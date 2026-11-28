// The phone app's Price book (owners): GET every service with what the form picks from; POST adds one through
// ops/services.ts saveService, as the web's Settings → Price book does. A bad form is a 400 with the web's message.
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { checklistOk, serviceList } from "@/server/ops/app-catalog";
import { saveService } from "@/server/ops/services";
import { TransitionError } from "@/server/status/visit";

const Fields = z.object({
  name: z.string(), description: z.string(), category: z.string(), pricingMode: z.string(), price: z.string(), unit: z.string(),
  isAddon: z.boolean(), duration: z.string(), cost: z.string(), taxExempt: z.boolean(), checklistTemplateId: z.string(),
  bookable: z.boolean(), bookingLabel: z.string(), active: z.boolean(),
});

export async function GET() {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  return Response.json(await serviceList(user.businessId), { headers: { "Cache-Control": "no-store" } });
}

export async function POST(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Fields.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Bad request" }, { status: 400 });
  if (b.data.checklistTemplateId && !(await checklistOk(user.businessId, b.data.checklistTemplateId))) return Response.json({ error: "That checklist is gone" }, { status: 400 });
  try {
    const id = await saveService(user, null, b.data);
    revalidatePath("/settings/price-book");
    return Response.json({ id });
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    if (e instanceof z.ZodError) return Response.json({ error: e.issues[0].message }, { status: 400 });
    throw e;
  }
}
