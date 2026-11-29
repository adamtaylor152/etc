// The phone app's changes to a recurring job or a snow plan (owners), answering with the job screen (jobDetail).
// Recurring: "schedule" (repeat rule + visit time; the job keeps its people), "pause" between two days, "resume",
// "invoicing" (after each visit / monthly on a day). Snow plan: "plan" (trigger, price, ice melt, extra sidewalk,
// depth tiers, billing — left out once the billing is locked), "planPause" on / off. The same ops as the web job page.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { db } from "@/server/db";
import { InvoicingIn, PlanTermsIn, RepeatIn, TimesIn, keepPeople, toPlanBilling, toRepeat, toTiers } from "@/server/ops/app-plans";
import { jobDetail } from "@/server/ops/app-sales";
import { setPlanPaused, setRecurringInvoicing, setRecurringPause, updatePlan, updateRecurrence } from "@/server/ops/jobs";
import { TransitionError } from "@/server/status/visit";

const day = z.iso.date();
const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("schedule"), repeat: RepeatIn, times: TimesIn }),
  z.object({ action: z.literal("pause"), from: day, until: day }),
  z.object({ action: z.literal("resume") }),
  z.object({ action: z.literal("invoicing"), invoicing: InvoicingIn }),
  PlanTermsIn.extend({ action: z.literal("plan"), extraWalk: z.boolean() }),
  z.object({ action: z.literal("planPause"), paused: z.boolean() }),
]);

export async function POST(req: Request, ctx: RouteContext<"/api/app/owner/plans/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Check the form and try again" }, { status: 400 });
  const id = (await ctx.params).id;
  const job = await db.job.findFirst({ where: { id, businessId: user.businessId }, select: { id: true, kind: true, defaultAssigneeIds: true } });
  if (!job) return Response.json({ error: "Job not found" }, { status: 404 });
  const d = b.data;
  const recurring = ["schedule", "pause", "resume", "invoicing"].includes(d.action);
  if (job.kind !== (recurring ? "RECURRING" : "SNOW_PLAN")) {
    return Response.json({ error: recurring ? "Only a recurring job has a repeat schedule" : "Only a snow plan has plan terms" }, { status: 409 });
  }
  try {
    if (d.action === "schedule") await updateRecurrence(user, id, toRepeat(d.repeat), keepPeople(d.times, job));
    else if (d.action === "pause") await setRecurringPause(user, id, d.from, d.until);
    else if (d.action === "resume") await setRecurringPause(user, id, null, null);
    else if (d.action === "invoicing") await setRecurringInvoicing(user, id, d.invoicing.when, d.invoicing.invoiceDay);
    else if (d.action === "plan") {
      await updatePlan(user, id, {
        triggerCm: d.triggerCm, pricePerPushCents: d.pricePerPushCents, iceMelt: d.iceMelt, extraWalk: d.extraWalk, clearCars: d.clearCars,
        billing: toPlanBilling(d.billing), depthTiers: toTiers(d.depthTiers),
      });
    } else await setPlanPaused(user, id, d.paused);
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
  return Response.json(await jobDetail(user.businessId, id));
}
