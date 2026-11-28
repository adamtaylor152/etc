// The phone app's jobs (owners): ?filter=open (default) | closed | all. POST makes a one-off job (a date, or none to
// schedule later), billed per visit or at a fixed price, the same as the web's new-job form.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { JOB_FILTERS, jobList } from "@/server/ops/app-sales";
import { createOneOffJob } from "@/server/ops/jobs";
import { TransitionError } from "@/server/status/visit";

export async function GET(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const filter = JOB_FILTERS.find((f) => f === new URL(req.url).searchParams.get("filter")) ?? "open";
  return Response.json({ jobs: await jobList(user.businessId, filter) }, { headers: { "Cache-Control": "no-store" } });
}

const Body = z.object({
  clientId: z.string().min(1).max(40), propertyId: z.string().min(1).max(40), title: z.string().trim().min(1).max(200), instructions: z.string().max(2000).default(""),
  date: z.iso.date().nullable(), billingType: z.enum(["PER_VISIT", "FIXED_PRICE"]),
  lines: z.array(z.object({ name: z.string().trim().min(1).max(200), quantity: z.number().positive().max(10_000), unitPriceCents: z.number().int().min(0).max(10_000_000) })).min(1).max(50),
});

export async function POST(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Give it a title, a property and at least one line" }, { status: 400 });
  try {
    const job = await createOneOffJob(user, b.data);
    return Response.json({ id: job.id });
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    if ((e as { code?: string })?.code === "P2025") return Response.json({ error: "That property isn't this client's" }, { status: 404 });
    throw e;
  }
}
