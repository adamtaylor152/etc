// The phone app's billing list (owners): invoices by filter (?filter=open|overdue|draft|paid|all, ?q= client or #number),
// or ?ready=1 for clients with charges not invoiced yet. POST makes a draft: from a client's unbilled visit charges
// ({ clientId, unbilled: true }) or from typed lines ({ clientId, subject, lines }).
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { db } from "@/server/db";
import { INVOICE_FILTERS, listInvoices, readyToBill } from "@/server/ops/app-billing";
import { createCustomInvoice, invoiceUnbilled } from "@/server/ops/invoices";
import { TransitionError } from "@/server/status/visit";

export async function GET(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const u = new URL(req.url).searchParams;
  if (u.get("ready") === "1") return Response.json({ ready: await readyToBill(user.businessId) });
  const filter = INVOICE_FILTERS.find((f) => f === u.get("filter")) ?? "open";
  return Response.json({ invoices: await listInvoices(user.businessId, filter, u.get("q") ?? "") }, { headers: { "Cache-Control": "no-store" } });
}

const Line = z.object({ name: z.string().trim().min(1).max(200), quantity: z.number().positive().max(10_000), unitPriceCents: z.number().int().min(0).max(10_000_000) });
const Body = z.union([
  z.object({ clientId: z.string().min(1).max(40), unbilled: z.literal(true) }),
  z.object({ clientId: z.string().min(1).max(40), subject: z.string().max(200).default(""), lines: z.array(Line).min(1).max(50) }),
]);

export async function POST(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Add at least one line with a name and a price" }, { status: 400 });
  try {
    if ("unbilled" in b.data) {
      const client = await db.client.findFirst({ where: { id: b.data.clientId, businessId: user.businessId }, select: { id: true } });
      if (!client) return Response.json({ error: "Client not found" }, { status: 404 });
      const inv = await invoiceUnbilled(user, { clientId: client.id });
      return Response.json({ id: inv.id });
    }
    const inv = await createCustomInvoice(user, { clientId: b.data.clientId, subject: b.data.subject, lines: b.data.lines });
    return Response.json({ id: inv.id });
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
}
