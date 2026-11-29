// The phone app's recurring jobs and snow plans (owners). GET: what the new-plan form starts from (the usual depth
// tiers, this season). POST kind "recurring": a recurring job (lines, repeat rule, visit time, how it's billed), as the
// web's new recurring job form; kind "snow": an every-snowfall plan for a client's property (one per property a season:
// an open one is returned as is), as the web's new plan form.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { InvoicingIn, LinesIn, PlanTermsIn, RepeatIn, TimesIn, planDefaults, toPlanBilling, toRepeat, toTiers } from "@/server/ops/app-plans";
import { createRecurringJob, createSnowPlan } from "@/server/ops/jobs";
import { TransitionError } from "@/server/status/visit";

export async function GET() {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  return Response.json(await planDefaults(user.businessId), { headers: { "Cache-Control": "no-store" } });
}

const Body = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("recurring"), clientId: z.string().min(1).max(40), propertyId: z.string().min(1).max(40),
    title: z.string().trim().min(1).max(120), instructions: z.string().max(2000).default(""), lines: LinesIn, repeat: RepeatIn,
    times: TimesIn.default({ startTime: null, endTime: null }), method: z.enum(["PER_VISIT", "FIXED_PRICE"]), invoicing: InvoicingIn,
  }),
  PlanTermsIn.extend({ kind: z.literal("snow"), clientId: z.string().min(1).max(40), propertyId: z.string().min(1).max(40) }),
]);

export async function POST(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Check the form and try again" }, { status: 400 });
  const d = b.data;
  try {
    const job = d.kind === "recurring"
      ? await createRecurringJob(user, {
        clientId: d.clientId, propertyId: d.propertyId, title: d.title, instructions: d.instructions, lines: d.lines, repeat: toRepeat(d.repeat),
        defaults: { ...d.times, assigneeIds: [] }, billing: { method: d.method, when: d.invoicing.when, invoiceDay: d.invoicing.invoiceDay },
      })
      : await createSnowPlan(user, {
        clientId: d.clientId, propertyId: d.propertyId, triggerCm: d.triggerCm, pricePerPushCents: d.pricePerPushCents, iceMelt: d.iceMelt, clearCars: d.clearCars,
        billing: toPlanBilling(d.billing), depthTiers: toTiers(d.depthTiers),
      });
    return Response.json({ id: job.id });
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    if ((e as { code?: string })?.code === "P2025") return Response.json({ error: "That property isn't this client's" }, { status: 404 });
    throw e;
  }
}
