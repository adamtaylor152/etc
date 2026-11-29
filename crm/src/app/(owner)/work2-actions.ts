"use server";
// Manual requests, jobs (with times, people and extra visits), custom invoices, and collecting payment across invoices.
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import type { PaymentMethod } from "@/generated/prisma/client";
import { requireOwner } from "@/server/auth";
import { fromLocalInput } from "@/server/dates";
import { change } from "@/server/changes";
import { logActivity } from "@/server/records";
import { db } from "@/server/db";
import { createCustomInvoice, recordPayment } from "@/server/ops/invoices";
import { createOneOffJob, updateJob } from "@/server/ops/jobs";
import { createRequest } from "@/server/ops/requests";
import { linesFrom } from "@/server/line-rows";
import { parsedField, refused, type Refusal } from "@/server/refused";
import { TransitionError } from "@/server/status/visit";

const str = (f: FormData, k: string) => String(f.get(k) ?? "");
const cents = (v: string) => Math.round(Number(v || 0) * 100);
const day = /^\d{4}-\d{2}-\d{2}$/;
const title = z.string().min(1, "Give the job a title").max(120, "Keep the title to 120 characters");
// Every form here is a KeepForm: a refused save comes back as a message on its field, with everything typed still there.

export async function requestCreate(f: FormData): Promise<Refusal | void> {
  const user = await requireOwner();
  let id = "";
  const no = await refused(async () => {
    const date = str(f, "assessDate"), time = str(f, "assessTime");
    const at = f.get("assessment") === "on" && day.test(date) ? fromLocalInput(`${date}T${time || "09:00"}`) : null;
    id = (await createRequest(user, {
      clientId: str(f, "clientId"), propertyId: str(f, "propertyId") || null, title: str(f, "title"), details: str(f, "details"),
      services: f.getAll("service").map(String), assessmentAt: at, assigneeIds: f.getAll("userId").map(String),
    })).id;
  });
  if (no) return no;
  revalidatePath("/", "layout");
  redirect(`/requests/${id}`);
}

export async function jobCreateFull(f: FormData): Promise<Refusal | void> {
  const user = await requireOwner();
  let id = "";
  const no = await refused(async () => {
    if (!str(f, "propertyId")) throw new TransitionError("Add a property for this client first");
    const date = str(f, "date");
    if (date && !day.test(date)) throw new TransitionError("Check the date", "date");
    const st = str(f, "startTime"), et = str(f, "endTime");
    const lines = linesFrom(f);
    if (!lines.length) throw new TransitionError("Add at least one line item", "lineName:0");
    id = (await createOneOffJob(user, {
      clientId: str(f, "clientId"), propertyId: str(f, "propertyId"), title: parsedField(f, "title", title),
      instructions: str(f, "instructions").slice(0, 2000), lines, date: f.get("later") === "on" ? null : date || null,
      billingType: str(f, "billingType") === "FIXED_PRICE" ? "FIXED_PRICE" : "PER_VISIT",
      startAt: date && st && f.get("later") !== "on" ? fromLocalInput(`${date}T${st}`) : null, endAt: date && et && f.get("later") !== "on" ? fromLocalInput(`${date}T${et}`) : null,
      moreDates: f.getAll("moreDate").map(String).filter((d) => day.test(d)), assigneeIds: f.getAll("userId").map(String), requestId: str(f, "requestId") || null,
      checklistTemplateId: str(f, "checklistTemplateId") === "none" ? null : str(f, "checklistTemplateId") || undefined,
    })).id;
  });
  if (no) return no;
  revalidatePath("/", "layout");
  redirect(`/jobs/${id}`);
}

/** Edit form on /jobs/[id]/edit. Locked sections are not in the form, so they are simply not sent. */
export async function jobUpdate(f: FormData): Promise<Refusal | void> {
  const user = await requireOwner();
  const id = str(f, "id");
  const no = await refused(async () => updateJob(user, id, {
    title: parsedField(f, "title", title), instructions: str(f, "instructions").trim().slice(0, 2000),
    propertyId: str(f, "propertyId") || undefined, lines: f.has("lineName") ? linesFrom(f) : undefined,
    billingType: f.has("billingType") ? z.enum(["PER_VISIT", "FIXED_PRICE"]).parse(str(f, "billingType")) : undefined,
  }));
  if (no) return no;
  revalidatePath("/", "layout");
  redirect(`/jobs/${id}`);
}

export async function invoiceCustom(f: FormData): Promise<Refusal | void> {
  const user = await requireOwner();
  let id = "";
  const no = await refused(async () => {
    id = (await createCustomInvoice(user, { clientId: str(f, "clientId"), propertyId: str(f, "propertyId") || null, jobId: str(f, "jobId") || null, subject: str(f, "subject"), lines: linesFrom(f) })).id;
  });
  if (no) return no;
  revalidatePath("/", "layout");
  redirect(`/invoices/${id}`);
}

const METHODS: PaymentMethod[] = ["CASH", "ETRANSFER", "CHEQUE", "OTHER"]; // card payments come from Stripe, which is what lets them be refunded

/** Collect payment: one amount per open invoice (Jobber's collect-payment table). */
export async function collectPayments(f: FormData): Promise<Refusal | void> {
  const user = await requireOwner();
  const clientId = str(f, "clientId");
  const method = METHODS.find((m) => m === str(f, "method")) ?? "CASH";
  const when = str(f, "date");
  const ids = f.getAll("invoiceId").map(String);
  const rows = ids.map((id) => ({ id, cents: cents(str(f, `amount_${id}`)) })).filter((r) => r.cents > 0);
  const no = await refused(async () => {
    if (!rows.length) throw new TransitionError("Enter an amount for at least one invoice.", ids[0] && `amount_${ids[0]}`);
    const open = await db.invoice.findMany({ where: { id: { in: rows.map((r) => r.id) }, businessId: user.businessId, clientId } });
    for (const r of rows) {
      const inv = open.find((i) => i.id === r.id);
      if (!inv) throw new TransitionError("An invoice changed. Refresh and try again.");
      if (r.cents > inv.totalCents - inv.amountPaidCents) throw new TransitionError(`That’s more than invoice #${inv.number} owes.`, `amount_${r.id}`);
    }
    for (const r of rows) {
      await recordPayment(user, { invoiceId: r.id, method, amountCents: r.cents, reference: str(f, "reference") || undefined, note: str(f, "note") || undefined, receivedAt: day.test(when) ? fromLocalInput(`${when}T12:00`) ?? undefined : undefined });
    }
  });
  if (no) return no;
  revalidatePath("/", "layout");
  redirect(`/clients/${clientId}?paid=1`);
}

export async function invoiceAllowPartial(f: FormData) {
  const user = await requireOwner();
  const inv = await db.invoice.findFirstOrThrow({ where: { id: str(f, "id"), businessId: user.businessId } }), on = str(f, "on") === "1";
  await db.$transaction(async (tx) => {
    await tx.invoice.update({ where: { id: inv.id }, data: { allowPartial: on } });
    const changes = change("Part payments allowed", inv.allowPartial, on);
    if (changes.length) await logActivity(tx, { businessId: user.businessId, type: "invoice.edited", entityType: "Invoice", entityId: inv.id, actorType: "USER", actorUserId: user.id, clientId: inv.clientId, jobId: inv.jobId ?? undefined, data: { changes } });
  });
  revalidatePath(`/invoices/${str(f, "id")}`);
}
