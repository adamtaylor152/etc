"use server";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { redirect } from "next/navigation";
import { requireOwner } from "@/server/auth";
import { forgetVideos, beforeAfter, PHOTOS } from "@/server/before-after";
import { db } from "@/server/db";
import { enqueue, kickOutbox } from "@/server/email/outbox";
import { env } from "@/server/env";
import { logActivity } from "@/server/records";
import { safePath } from "@/server/safe-path";

const back = (f: FormData) => { const p = String(f.get("back") ?? "/"); return safePath(p, "/"); };

/** A photo the client may no longer see: the before & after video made from it goes too. */
async function forgetVideo(businessId: string, id: string) {
  const a = await db.attachment.findFirst({ where: { id, businessId }, select: { visitId: true } });
  if (a?.visitId) await forgetVideos(businessId, a.visitId);
}

export async function photoShare(f: FormData) {
  const user = await requireOwner();
  await db.attachment.updateMany({ where: { id: String(f.get("id")), businessId: user.businessId }, data: { sharedWithClient: f.get("shared") === "1" } });
  if (f.get("shared") !== "1") await forgetVideo(user.businessId, String(f.get("id")));
  else {
    // Shared again: the video comes back (the same photos make the same link, so an email already sent works again).
    const a = await db.attachment.findFirst({ where: { id: String(f.get("id")), businessId: user.businessId }, select: { visitId: true } });
    const v = a?.visitId ? await db.visit.findFirst({ where: { id: a.visitId, state: "COMPLETED" }, include: { attachments: PHOTOS } }) : null;
    if (v) after(() => beforeAfter(v, v.attachments).then(() => {}));
  }
  revalidatePath(back(f));
}

/** Soft delete: the file stays on disk until a cleanup job; the record disappears from every page and email. */
export async function photoDelete(f: FormData) {
  const user = await requireOwner();
  const a = await db.attachment.findFirst({ where: { id: String(f.get("id")), businessId: user.businessId, deletedAt: null } });
  if (a) await db.$transaction(async (tx) => {
    await tx.attachment.update({ where: { id: a.id }, data: { deletedAt: new Date() } });
    const on = a.quoteId ? ["Quote", a.quoteId] as const : a.requestId ? ["Request", a.requestId] as const : a.jobId ? ["Job", a.jobId] as const : null;
    if (on) await logActivity(tx, { businessId: user.businessId, type: "photo.removed", entityType: on[0], entityId: on[1], actorType: "USER", actorUserId: user.id, clientId: a.clientId ?? undefined, jobId: a.jobId ?? undefined });
  });
  await forgetVideo(user.businessId, String(f.get("id")));
  revalidatePath(back(f));
}

/** Email the client a link to send photos for this request. */
export async function requestPhotos(f: FormData) {
  const user = await requireOwner();
  const r = await db.request.findFirstOrThrow({ where: { id: String(f.get("requestId")), businessId: user.businessId }, include: { client: true } });
  if (!r.client.email.trim()) redirect(`${back(f)}?error=${encodeURIComponent(`${r.client.firstName} has no email address. Add one first.`)}`);
  await enqueue(db, {
    businessId: user.businessId, template: "photo_upload.request", to: r.client.email, replyTo: env.helpEmail, priority: 3,
    props: { requestId: r.id, name: r.client.firstName, services: r.services }, clientId: r.clientId, entityType: "Request", entityId: r.id,
  });
  kickOutbox();
  redirect(`${back(f)}?sent=photos`);
}

/** Feature a before/after photo in etccrew.ca's "Our work" (the owner confirms the client said OK). */
export async function photoShowcase(f: FormData) {
  const user = await requireOwner();
  const on = f.get("on") === "1";
  await db.attachment.updateMany({
    where: { id: String(f.get("id")), businessId: user.businessId, kind: { in: ["BEFORE", "AFTER"] } },
    data: on ? { showcase: true, showcaseConsentAt: new Date() } : { showcase: false, showcaseConsentAt: null },
  });
  revalidatePath(back(f));
}
