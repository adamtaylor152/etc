// The phone app's quote screen (owners): GET options, lines, totals and the discount as entered. POST: send it (email or
// text), edit it while it's a draft or the client asked for changes (one option, or 2-4 named options; a quote that has
// options must be saved with them), mark it approved (the client said yes in person), convert it to a job, archive or reopen it,
// or save it as a template.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { db } from "@/server/db";
import { appQuoteLines, appQuoteView, assertKeepsOptions, DiscountIn, QuoteLine2, QuoteOptionsIn } from "@/server/ops/app-quotes2";
import { appCanEditQuote } from "@/server/ops/app-sales";
import { archiveQuote, convertQuote, markQuoteApproved, reopenQuote, saveQuoteTemplate, sendQuote, updateQuote } from "@/server/ops/quotes";
import { TransitionError } from "@/server/status/visit";

export async function GET(_req: Request, ctx: RouteContext<"/api/app/owner/quotes/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const d = await appQuoteView(user.businessId, (await ctx.params).id);
  if (!d) return Response.json({ error: "Quote not found" }, { status: 404 });
  return Response.json(d, { headers: { "Cache-Control": "no-store" } });
}

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("send"), via: z.enum(["EMAIL", "SMS"]).default("EMAIL"), confirmed: z.boolean().optional() }) /* confirmed: send it even with an unpriced line or a $0 total */,
  z.object({
    action: z.literal("update"), title: z.string().trim().min(1).max(200), message: z.string().max(2000).default(""),
    discountCents: z.number().int().min(0).max(10_000_000).default(0), discount: DiscountIn.optional(), // discount wins when sent
    lines: z.array(QuoteLine2).min(1).max(40), options: QuoteOptionsIn.optional(),
  }),
  z.object({ action: z.literal("markApproved") }),
  z.object({ action: z.literal("convert"), date: z.iso.date().nullable(), billingType: z.enum(["PER_VISIT", "FIXED_PRICE"]) }),
  z.object({ action: z.literal("archive") }),
  z.object({ action: z.literal("reopen") }),
  z.object({ action: z.literal("saveTemplate"), name: z.string().trim().min(1).max(80) }),
]);

export async function POST(req: Request, ctx: RouteContext<"/api/app/owner/quotes/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Bad request" }, { status: 400 });
  const id = (await ctx.params).id;
  const q = await db.quote.findFirst({ where: { id, businessId: user.businessId }, select: { status: true, options: true, validUntil: true } });
  if (!q) return Response.json({ error: "Quote not found" }, { status: 404 });
  let jobId: string | null = null;
  try {
    const a = b.data;
    if (a.action === "send") await sendQuote(user, id, a.via, a.confirmed);
    else if (a.action === "update") {
      if (!appCanEditQuote(q)) throw new TransitionError("Only draft quotes (or ones the client asked to change) can be edited");
      assertKeepsOptions(q.options, a.options);
      await updateQuote(user, id, {
        title: a.title, message: a.message, validUntil: q.validUntil ? q.validUntil.toISOString().slice(0, 10) : null,
        discount: a.discount ?? { type: "FIXED", value: a.discountCents }, lines: appQuoteLines(a), options: a.options ?? [],
      });
    } else if (a.action === "markApproved") await markQuoteApproved(user, id);
    else if (a.action === "convert") jobId = (await convertQuote(user, id, { date: a.date, billingType: a.billingType })).id;
    else if (a.action === "archive") await archiveQuote(user, id);
    else if (a.action === "saveTemplate") await saveQuoteTemplate(user, id, a.name);
    else await reopenQuote(user, id);
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
  return Response.json({ ...(await appQuoteView(user.businessId, id)), jobId });
}
