// The phone app's Checklists (owners): GET every template with the services that add it to jobs (the first look seeds
// the two starters, as the web does); POST adds one through ops/checklists.ts saveTemplate.
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { checklistList } from "@/server/ops/app-catalog";
import { saveTemplate } from "@/server/ops/checklists";
import { TransitionError } from "@/server/status/visit";

const Body = z.object({ name: z.string().max(200), items: z.array(z.unknown()).max(100), active: z.boolean().default(true), serviceIds: z.array(z.string()).max(200) });

export async function GET() {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  return Response.json(await checklistList(user.businessId), { headers: { "Cache-Control": "no-store" } });
}

export async function POST(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Bad request" }, { status: 400 });
  try {
    const t = await saveTemplate(user, b.data);
    revalidatePath("/settings/checklists");
    return Response.json({ id: t.id });
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    if (e instanceof z.ZodError) return Response.json({ error: "Every item needs a label" }, { status: 400 });
    throw e;
  }
}
