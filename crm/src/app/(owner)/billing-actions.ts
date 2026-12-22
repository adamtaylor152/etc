"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireOwner } from "@/server/auth";
import { toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { kickOutbox } from "@/server/email/outbox";
import { recordPaymentKeepingExtra } from "@/server/ops/credits";
import { billingEmailFor, billingRun, deletePayment, invoiceFixedJob, invoiceUnbilled, linkInvoiceToJob, markSent, sendInvoice, setBadDebt, settleRefund, updateDraftInvoice, voidInvoice } from "@/server/ops/invoices";
import { TransitionError } from "@/server/status/visit";
import { mintToken } from "@/server/tokens";
import { lineRows } from "@/server/line-rows";
import { parsedField, refused, type Refusal } from "@/server/refused";
import { safePath } from "@/server/safe-path";
import { cad } from "@/server/money";
import { MAX_TIP_CENTS } from "@/server/billing/adjustments";

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const back = (f: FormData) => { const p = str(f, "back"); return safePath(p, "/invoices"); };

async function guard<T>(f: FormData, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof TransitionError || e instanceof z.ZodError) {
      const to = back(f);
      redirect(`${to}${to.includes("?") ? "&" : "?"}error=${encodeURIComponent(e instanceof z.ZodError ? "Check the amount" : e.message)}`);
    }
    throw e;
  }
}

export async function invoiceCreate(f: FormData) {
  const user = await requireOwner();
  const inv = await guard(f, () => {
    const jobId = str(f, "jobId") || undefined;
    if (str(f, "fixed") === "1" && jobId) return invoiceFixedJob(user, jobId);
    return invoiceUnbilled(user, { clientId: str(f, "clientId"), jobId, snowEventId: str(f, "snowEventId") || undefined });
  });
  revalidatePath("/", "layout");
  redirect(`/invoices/${inv.id}`);
}

/** Match a hand-made invoice to one of the client's jobs, or move it to another (id, jobId); no jobId = unlink it. */
export async function invoiceLinkJob(f: FormData) {
  const user = await requireOwner();
  await guard(f, () => linkInvoiceToJob(user, str(f, "id"), str(f, "jobId") || null));
  revalidatePath("/", "layout");
  redirect(back(f));
}

export async function invoiceSend(f: FormData) {
  const user = await requireOwner();
  await guard(f, () => sendInvoice(user, str(f, "id")));
  revalidatePath("/", "layout");
  redirect(`${back(f)}${back(f).includes("?") ? "&" : "?"}sent=1`);
}

/** Save a draft's lines (lineId[] / lineName[] / lineDesc[] / lineQty[] / linePrice[] / lineDate[]), discount, terms and message. */
export async function invoiceUpdate(f: FormData): Promise<Refusal | void> {
  const user = await requireOwner();
  const id = str(f, "id");
  const no = await refused(async () => {
    const [ids, dates] = ["lineId", "lineDate"].map((k) => f.getAll(k).map(String));
    // A row with no name is a removed (or never filled) line.
    const lines = lineRows(f).map(({ row, ...l }) => ({ ...l, id: ids[row] || undefined, description: l.description ?? "", serviceDate: /^\d{4}-\d{2}-\d{2}$/.test(dates[row] ?? "") ? toDbDate(dates[row]) : null }));
    const OFF = "The discount is from $0 to $100,000";
    return updateDraftInvoice(user, id, {
      lines, discountCents: Math.round(parsedField(f, "discount", z.coerce.number(OFF).min(0, OFF).max(100_000, OFF)) * 100),
      paymentTerms: parsedField(f, "paymentTerms", z.enum(["DUE_ON_RECEIPT", "NET_7", "NET_15", "NET_30"], "Pick the payment terms")), message: str(f, "message").slice(0, 2000),
    });
  });
  if (no) return no;
  revalidatePath("/", "layout");
  redirect(`/invoices/${id}`);
}

export async function invoiceMarkSent(f: FormData) {
  const user = await requireOwner();
  await markSent(user, str(f, "id"));
  revalidatePath("/", "layout");
  redirect(back(f));
}

export async function invoiceVoid(f: FormData) {
  const user = await requireOwner();
  await guard(f, () => voidInvoice(user, str(f, "id"), str(f, "reason").slice(0, 300)));
  revalidatePath("/", "layout");
  redirect(back(f));
}

/** A refund re-opened the invoice but the client doesn't owe it back: settle it (settleRefund). */
export async function invoiceSettleRefund(f: FormData) {
  const user = await requireOwner();
  await guard(f, () => settleRefund(user, str(f, "id")));
  revalidatePath("/", "layout");
  redirect(back(f));
}

export async function invoiceBadDebt(f: FormData) {
  const user = await requireOwner();
  await guard(f, () => setBadDebt(user, str(f, "id"), str(f, "bad") === "1"));
  revalidatePath("/", "layout");
  redirect(back(f));
}

export async function paymentRecord(f: FormData): Promise<Refusal | void> {
  const user = await requireOwner();
  const no = await refused(async () => {
    const AMOUNT = "The amount is more than $0, up to $100,000";
    const amountCents = Math.round(parsedField(f, "amount", z.coerce.number(AMOUNT).positive(AMOUNT).max(100_000, AMOUNT)) * 100);
    const method = parsedField(f, "method", z.enum(["CASH", "ETRANSFER", "CHEQUE", "OTHER"], "Pick how it was paid"));
    const TIP = `A tip is $0 up to ${cad(MAX_TIP_CENTS)}`;
    const tipCents = str(f, "tip") ? Math.round(parsedField(f, "tip", z.coerce.number(TIP).min(0, TIP).max(MAX_TIP_CENTS / 100, TIP)) * 100) : undefined;
    // More than the balance is refused unless the owner ticked "keep the extra as account credit". The tip is on top of the amount.
    await recordPaymentKeepingExtra(user, { invoiceId: str(f, "invoiceId"), method, amountCents, tipCents, reference: str(f, "reference").slice(0, 100), note: str(f, "note").slice(0, 300), keepExtra: str(f, "keepExtra") === "on" });
  });
  if (no) return no;
  revalidatePath("/", "layout");
  redirect(`${back(f)}${back(f).includes("?") ? "&" : "?"}paid=1`);
}

export async function paymentDelete(f: FormData) {
  const user = await requireOwner();
  await guard(f, () => deletePayment(user, str(f, "id")));
  revalidatePath("/", "layout");
  redirect(back(f));
}

export async function runBilling(f: FormData) {
  const user = await requireOwner();
  const n = await guard(f, () => billingRun(user));
  revalidatePath("/", "layout");
  redirect(`/billing?made=${n}`);
}

/** Billing run: send the ticked drafts (id[]). */
export async function sendDrafts(f: FormData) {
  const user = await requireOwner();
  const drafts = await db.invoice.findMany({ where: { businessId: user.businessId, status: "DRAFT", id: { in: f.getAll("id").map(String) } }, select: { id: true, number: true, client: { select: { id: true, email: true } } }, orderBy: { number: "asc" } });
  await guard(f, async () => {
    if (!drafts.length) throw new TransitionError("Tick at least one draft to send");
    // Checked before any goes out, so a run is never half sent.
    const stuck: string[] = [];
    for (const d of drafts) if (!(await billingEmailFor(db, d.client)).trim()) stuck.push(`#${d.number}`);
    if (stuck.length) throw new TransitionError(`Nothing was sent: no email address for ${stuck.join(", ")}. Untick ${stuck.length === 1 ? "it" : "them"}, or add an email first.`);
    for (const d of drafts) await sendInvoice(user, d.id);
  });
  kickOutbox();
  revalidatePath("/", "layout");
  redirect(`/billing?sent=${drafts.length}`);
}

/** Open the client's view of an invoice (mints a fresh link). */
export async function viewAsClient(f: FormData) {
  const user = await requireOwner();
  const inv = await db.invoice.findFirstOrThrow({ where: { id: str(f, "id"), businessId: user.businessId } });
  redirect(`/i/${await mintToken(db, user.businessId, "INVOICE", { invoiceId: inv.id, clientId: inv.clientId })}`);
}
