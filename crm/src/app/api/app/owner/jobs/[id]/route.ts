// The phone app's job screen (owners): GET the job; POST invoice it (its fixed price, or its unbilled visit charges),
// or close / reopen it. Closing cancels its planned visits, as on the web.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { jobDetail } from "@/server/ops/app-sales";
import { invoiceFixedJob, invoiceUnbilled } from "@/server/ops/invoices";
import { setJobClosed } from "@/server/ops/jobs";
import { TransitionError } from "@/server/status/visit";

export async function GET(_req: Request, ctx: RouteContext<"/api/app/owner/jobs/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const d = await jobDetail(user.businessId, (await ctx.params).id);
  if (!d) return Response.json({ error: "Job not found" }, { status: 404 });
  return Response.json(d, { headers: { "Cache-Control": "no-store" } });
}

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("invoice") }),
  z.object({ action: z.literal("close"), reason: z.string().max(300).default("") }),
  z.object({ action: z.literal("reopen") }),
]);

export async function POST(req: Request, ctx: RouteContext<"/api/app/owner/jobs/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Bad request" }, { status: 400 });
  const id = (await ctx.params).id;
  const job = await jobDetail(user.businessId, id);
  if (!job) return Response.json({ error: "Job not found" }, { status: 404 });
  let invoiceId: string | null = null, drafts = 0; // drafts: instalment invoices a reopened season plan made, for the owner to send
  try {
    if (b.data.action === "invoice") {
      if (job.canInvoiceFixed) invoiceId = (await invoiceFixedJob(user, id)).id;
      else if (job.unbilledCharges) invoiceId = (await invoiceUnbilled(user, { clientId: job.client.id, jobId: id })).id;
      else throw new TransitionError("Nothing on this job to invoice yet");
    } else ({ drafts } = await setJobClosed(user, id, b.data.action === "close", b.data.action === "close" ? b.data.reason : undefined));
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
  return Response.json({ ...(await jobDetail(user.businessId, id)), invoiceId, drafts });
}
