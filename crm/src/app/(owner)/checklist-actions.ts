"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireOwner } from "@/server/auth";
import { change } from "@/server/changes";
import { logActivity } from "@/server/records";
import { db } from "@/server/db";
import { saveAnswers, saveTemplate } from "@/server/ops/checklists";
import { formAnswers } from "@/server/ops/stop-forms";
import { TransitionError } from "@/server/status/visit";

const str = (f: FormData, k: string) => String(f.get(k) ?? "");

export async function checklistSave(f: FormData) {
  const user = await requireOwner();
  try {
    await saveTemplate(user, { id: str(f, "id") || undefined, name: str(f, "name"), items: JSON.parse(str(f, "items") || "[]"), active: f.get("active") !== "off", serviceIds: f.getAll("serviceId").map(String) });
  } catch (e) {
    if (e instanceof TransitionError || e instanceof z.ZodError) redirect(`/settings/checklists?error=${encodeURIComponent(e instanceof z.ZodError ? "Every item needs a label" : e.message)}`);
    throw e;
  }
  revalidatePath("/settings/checklists");
  redirect("/settings/checklists?saved=1");
}

export async function jobChecklistSet(f: FormData) {
  const user = await requireOwner();
  const jobId = str(f, "jobId"), templateId = str(f, "templateId") || null;
  if (templateId) await db.checklistTemplate.findFirstOrThrow({ where: { id: templateId, businessId: user.businessId } });
  const job = await db.job.findFirstOrThrow({ where: { id: jobId, businessId: user.businessId } });
  const names = new Map((await db.checklistTemplate.findMany({ where: { businessId: user.businessId }, select: { id: true, name: true } })).map((t) => [t.id, t.name]));
  const changes = change("Checklist", job.checklistTemplateId && names.get(job.checklistTemplateId), templateId && names.get(templateId));
  await db.$transaction(async (tx) => {
    await tx.job.update({ where: { id: jobId }, data: { checklistTemplateId: templateId } });
    if (changes.length) await logActivity(tx, { businessId: user.businessId, type: "job.updated", entityType: "Job", entityId: jobId, actorType: "USER", actorUserId: user.id, clientId: job.clientId, jobId, data: { changes } });
  });
  revalidatePath(`/jobs/${jobId}`);
}

/** Field view saves the checklist form's changed answers (inputs named a_<itemId>). */
export async function checklistAnswer(f: FormData) {
  const user = await requireOwner();
  const visitId = str(f, "visitId");
  const answers = formAnswers(f);
  try { await saveAnswers(user, visitId, answers); } catch (e) {
    if (e instanceof TransitionError) redirect(`/visits/${visitId}?error=${encodeURIComponent(e.message)}`);
    throw e;
  }
  revalidatePath(`/visits/${visitId}`);
}
