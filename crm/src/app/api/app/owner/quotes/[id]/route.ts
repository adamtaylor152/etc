// The phone app's quote screen (owners): GET options, lines and totals. POST: send it (email or text), edit a
// single-option draft, mark it approved (the client said yes in person), convert it to a job, archive or reopen it.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { db } from "@/server/db";
import { quoteDetail } from "@/server/ops/app-owner";
import { appCanEditQuote, QuoteLine } from "@/server/ops/app-sales";
import { archiveQuote, convertQuote, markQuoteApproved, reopenQuote, sendQuote, updateQuote } from "@/server/ops/quotes";
import { TransitionError } from "@/server/status/visit";

export async function GET(_req: Request, ctx: RouteContext<"/api/app/owner/quotes/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const id = (await ctx.params).id;
  const d = await quoteDetail(user.businessId, id);
  if (!d) return Response.json({ error: "Quote not found" }, { status: 404 });
  const q = await db.quote.findUniqueOrThrow({ where: { id }, select: { status: true, options: true } });
  return Response.json({ ...d, appCanEdit: appCanEditQuote(q) }, { headers: { "Cache-Control": "no-store" } });
}

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("send"), via: z.enum(["EMAIL", "SMS"]).default("EMAIL") }),
  z.object({ action: z.literal("update"), title: z.string().trim().min(1).max(200), message: z.string().max(2000).default(""), discountCents: z.number().int().min(0).max(10_000_000).default(0), lines: z.array(QuoteLine).min(1).max(50) }),
  z.object({ action: z.literal("markApproved") }),
  z.object({ action: z.literal("convert"), date: z.iso.date().nullable(), billingType: z.enum(["PER_VISIT", "FIXED_PRICE"]) }),
  z.object({ action: z.literal("archive") }),
  z.object({ action: z.literal("reopen") }),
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
    if (a.action === "send") await sendQuote(user, id, a.via);
    else if (a.action === "update") {
      if (!appCanEditQuote(q)) throw new TransitionError("Edit this quote on the web: it has options, or it's no longer a draft");
      await updateQuote(user, id, {
        title: a.title, message: a.message, validUntil: q.validUntil ? q.validUntil.toISOString().slice(0, 10) : null,
        discount: { type: "FIXED", value: a.discountCents }, lines: a.lines.map((l) => ({ ...l, optionKey: null })),
      });
    } else if (a.action === "markApproved") await markQuoteApproved(user, id);
    else if (a.action === "convert") jobId = (await convertQuote(user, id, { date: a.date, billingType: a.billingType })).id;
    else if (a.action === "archive") await archiveQuote(user, id);
    else await reopenQuote(user, id);
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
  const d = await quoteDetail(user.businessId, id);
  const after = await db.quote.findUniqueOrThrow({ where: { id }, select: { status: true, options: true } });
  return Response.json({ ...d, appCanEdit: appCanEditQuote(after), jobId });
}
