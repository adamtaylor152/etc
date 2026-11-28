// The phone app's stop screen (src/server/ops/app-crew.ts): GET the notes, checklist and signature; POST checklist
// answers or the client's signature. Crew and owners; only a visit on the caller's own route, never a price.
import { z } from "zod";
import { currentUser } from "@/server/auth";
import { clientIp } from "@/server/http";
import { stopChecklist, stopDetail, stopSignature } from "@/server/ops/app-crew";
import { TransitionError } from "@/server/status/visit";

export async function GET(_req: Request, ctx: RouteContext<"/api/app/stop/[id]">) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const d = await stopDetail(user, (await ctx.params).id);
  if (!d) return Response.json({ error: "Visit not found" }, { status: 404 });
  return Response.json(d, { headers: { "Cache-Control": "no-store" } });
}

const Answer = z.union([z.string().max(1000), z.boolean(), z.number(), z.null()]);
const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("checklist"), answers: z.record(z.string().max(40), Answer) }),
  z.object({ action: z.literal("signature"), name: z.string().max(100), dataUrl: z.string().max(450_000) }),
]);

export async function POST(req: Request, ctx: RouteContext<"/api/app/stop/[id]">) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Bad request" }, { status: 400 });
  const id = (await ctx.params).id;
  try {
    if (b.data.action === "checklist") await stopChecklist(user, id, b.data.answers);
    else await stopSignature(user, id, { name: b.data.name, dataUrl: b.data.dataUrl, ip: clientIp(req), userAgent: req.headers.get("user-agent") });
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
  return Response.json(await stopDetail(user, id));
}
