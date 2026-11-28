// One person on the team (owners): GET them; POST { action: "save", ... } edits their details, access and whether they
// are active (ops/team.ts saveTeamMember: you can't turn off or demote yourself, so an active owner always remains);
// { action: "hours", days } saves their working hours (saveWorkHours), as the web's Settings → Team does.
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { teamMember } from "@/server/ops/app-catalog";
import { saveTeamMember, saveWorkHours } from "@/server/ops/team";
import { TransitionError } from "@/server/status/visit";

const Body = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("save"),
    name: z.string(), email: z.string(), phone: z.string().optional(), color: z.string().optional(), cost: z.number().optional(), role: z.enum(["OWNER", "CREW"]).optional(),
    active: z.boolean(),
  }),
  z.object({ action: z.literal("hours"), days: z.array(z.object({ on: z.boolean(), start: z.string().max(5), end: z.string().max(5) })).length(7) }),
]);

export async function GET(_req: Request, ctx: RouteContext<"/api/app/owner/catalog/team/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const v = await teamMember(user.businessId, user.id, (await ctx.params).id);
  if (!v) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json(v, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(req: Request, ctx: RouteContext<"/api/app/owner/catalog/team/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Bad request" }, { status: 400 });
  const { id } = await ctx.params;
  if (!(await teamMember(user.businessId, user.id, id))) return Response.json({ error: "Not found" }, { status: 404 });
  try {
    if (b.data.action === "hours") {
      await saveWorkHours(user, id, b.data.days);
      revalidatePath("/settings/team");
    } else {
      // The route start / end aren't edited on the phone: left out, they keep their addresses and pins.
      const { phone, color, cost } = b.data;
      await saveTeamMember(user, id, { ...b.data, phone: phone || undefined, color: color || undefined, cost: cost ?? 0 });
      revalidatePath("/", "layout");
    }
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
  return Response.json(await teamMember(user.businessId, user.id, id));
}
