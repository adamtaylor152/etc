// The phone app's clients (owners): GET search (?q= name, email, phone or address; ?archived=1); POST a new client.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { createClient, searchClients } from "@/server/ops/app-owner";
import { TransitionError } from "@/server/status/visit";

export async function GET(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const sp = new URL(req.url).searchParams;
  const clients = await searchClients(user.businessId, sp.get("q")?.slice(0, 200) ?? "", { archived: sp.get("archived") === "1" });
  return Response.json({ clients }, { headers: { "Cache-Control": "no-store" } });
}

const Body = z.object({
  firstName: z.string().trim().min(1).max(80), lastName: z.string().trim().max(80).optional(), companyName: z.string().trim().max(120).optional(),
  email: z.string().trim().max(200).optional(), phone: z.string().trim().max(40).optional(), address: z.string().trim().max(300).optional(),
});

export async function POST(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Add a first name" }, { status: 400 });
  if (b.data.address && b.data.address.length < 3) return Response.json({ error: "Check the address" }, { status: 400 });
  try {
    return Response.json({ id: await createClient(user, b.data) });
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    if (e instanceof z.ZodError) return Response.json({ error: e.issues[0]?.message ?? "Check the details" }, { status: 400 });
    throw e;
  }
}
