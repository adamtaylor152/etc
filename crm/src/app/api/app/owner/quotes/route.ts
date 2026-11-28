// The phone app's quotes (owners), newest first. ?status=open (default) | draft | awaiting | approved | closed | all.
// POST writes a new quote as a draft (from a request when requestId is given): one option, or 2-4 named options with
// lines per option plus lines common to all, optional lines, and a discount.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { quoteList } from "@/server/ops/app-owner";
import { appQuoteLines, DiscountIn, QuoteLine2, QuoteOptionsIn } from "@/server/ops/app-quotes2";
import { createQuote } from "@/server/ops/quotes";
import { TransitionError } from "@/server/status/visit";

export async function GET(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const status = z.enum(["open", "draft", "awaiting", "approved", "closed", "all"]).catch("open").parse(new URL(req.url).searchParams.get("status") ?? "open");
  return Response.json({ quotes: await quoteList(user.businessId, status) }, { headers: { "Cache-Control": "no-store" } });
}

const Body = z.object({
  clientId: z.string().min(1).max(40), propertyId: z.string().max(40).nullish(), requestId: z.string().max(40).nullish(),
  title: z.string().trim().min(1).max(200), message: z.string().max(2000).default(""), lines: z.array(QuoteLine2).min(1).max(50),
  options: QuoteOptionsIn.optional(), discount: DiscountIn.optional(),
});

export async function POST(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Give it a title and at least one line with a price" }, { status: 400 });
  try {
    const q = await createQuote(user, { ...b.data, lines: appQuoteLines(b.data) });
    return Response.json({ id: q.id });
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    if ((e as { code?: string })?.code === "P2025") return Response.json({ error: "Client not found" }, { status: 404 });
    throw e;
  }
}
