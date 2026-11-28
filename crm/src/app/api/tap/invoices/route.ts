// Tap to Pay app: open invoices to take payment for (?q= a client's name or an invoice number). Owners only.
import { currentOwner } from "@/server/auth";
import { openInvoices } from "@/server/ops/tap";

export async function GET(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  return Response.json({ invoices: await openInvoices(user.businessId, new URL(req.url).searchParams.get("q") ?? "") });
}
