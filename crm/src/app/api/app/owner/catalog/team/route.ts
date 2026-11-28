// The phone app's Team (owners): GET everyone who can sign in; POST adds someone through ops/team.ts saveTeamMember,
// as the web's Settings → Team does (no email is sent: they sign in with an email link from the sign-in page).
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { teamList } from "@/server/ops/app-catalog";
import { saveTeamMember } from "@/server/ops/team";
import { TransitionError } from "@/server/status/visit";

const Body = z.object({
  name: z.string(), email: z.string(), phone: z.string().optional(), color: z.string().optional(), cost: z.number().optional(), role: z.enum(["OWNER", "CREW"]).optional(),
});

export async function GET() {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  return Response.json(await teamList(user.businessId, user.id), { headers: { "Cache-Control": "no-store" } });
}

export async function POST(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Bad request" }, { status: 400 });
  const { phone, color, cost, ...rest } = b.data;
  try {
    // Blanks as the web's form sends them: an empty phone or colour is left out, an empty cost is 0.
    const id = await saveTeamMember(user, null, { ...rest, phone: phone || undefined, color: color || undefined, cost: cost ?? 0, active: true });
    revalidatePath("/", "layout");
    return Response.json({ id });
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
}
