"use server";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireOwner } from "@/server/auth";
import { change } from "@/server/changes";
import { logActivity } from "@/server/records";
import { db } from "@/server/db";
import { clientIp } from "@/server/http";
import { invoiceSignable, saveSignature } from "@/server/ops/signatures";
import { TransitionError } from "@/server/status/visit";

const str = (f: FormData, k: string) => String(f.get(k) ?? "");

/** In-person signature on the owner's phone (quote, visit or invoice). */
export async function signInPerson(f: FormData) {
  const user = await requireOwner();
  const kind = str(f, "kind"), id = str(f, "id");
  const h = await headers();
  const target = kind === "quote" ? await db.quote.findFirst({ where: { id, businessId: user.businessId } })
    : kind === "invoice" ? await db.invoice.findFirst({ where: { id, businessId: user.businessId } }).then((i) => i && { clientId: i.clientId, closed: !invoiceSignable(i.status) })
    : await db.visit.findFirst({ where: { id, businessId: user.businessId }, include: { job: true } }).then((v) => v && { clientId: v.job.clientId });
  if (!target) redirect("/");
  const back = kind === "quote" ? `/quotes/${id}` : kind === "invoice" ? `/invoices/${id}` : `/visits/${id}`;
  if ("closed" in target && target.closed) redirect(`${back}?error=${encodeURIComponent("This invoice is closed, so it can’t be signed.")}`);
  try {
    await saveSignature({
      businessId: user.businessId, kind: kind === "quote" ? "QUOTE" : kind === "invoice" ? "INVOICE" : "VISIT",
      quoteId: kind === "quote" ? id : undefined, invoiceId: kind === "invoice" ? id : undefined, visitId: kind === "visit" ? id : undefined,
      clientId: target.clientId, dataUrl: str(f, "signature"), signerName: str(f, "name"), ip: clientIp(h), userAgent: h.get("user-agent"), inPerson: true, actorUserId: user.id,
    });
  } catch (e) {
    if (e instanceof TransitionError) redirect(`/sign/${kind}/${id}?error=${encodeURIComponent(e.message)}`);
    throw e;
  }
  revalidatePath(back);
  redirect(back);
}

export async function jobRequireSignature(f: FormData) {
  const user = await requireOwner();
  const job = await db.job.findFirstOrThrow({ where: { id: str(f, "jobId"), businessId: user.businessId } }), on = str(f, "on") === "1";
  await db.$transaction(async (tx) => {
    await tx.job.update({ where: { id: job.id }, data: { requireSignature: on } });
    const changes = change("Signature needed", job.requireSignature, on);
    if (changes.length) await logActivity(tx, { businessId: user.businessId, type: "job.updated", entityType: "Job", entityId: job.id, actorType: "USER", actorUserId: user.id, clientId: job.clientId, jobId: job.id, data: { changes } });
  });
  revalidatePath(`/jobs/${str(f, "jobId")}`);
}
