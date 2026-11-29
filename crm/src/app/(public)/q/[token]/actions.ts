"use server";
import { headers } from "next/headers";
import { saveSignature } from "@/server/ops/signatures";
import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { approveQuote, declineQuote, requestQuoteChanges } from "@/server/ops/quotes";
import { dateOnly, todayLocal } from "@/server/dates";
import { clientIp, limited } from "@/server/http";
import { refused, type Refusal } from "@/server/refused";
import { assertApprovable, quoteOptions } from "@/server/status/quote";
import { TransitionError } from "@/server/status/visit";
import { peekToken } from "@/server/tokens";

async function quoteFor(f: FormData) {
  const token = String(f.get("t") ?? "");
  const t = await peekToken(db, token, ["QUOTE"]);
  if (!t.ok || !t.token.quoteId) redirect(`/q/${encodeURIComponent(token)}`);
  return { token, quoteId: t.token.quoteId };
}

/** A name, signature or option still missing comes back beside its box, with the rest kept (KeepForm). */
export async function clientApprove(f: FormData): Promise<Refusal | void> {
  const { token, quoteId } = await quoteFor(f);
  const h = await headers();
  const name = String(f.get("name") ?? "").trim().slice(0, 100);
  if (!name) return { error: "Type your name to approve", field: "name" };
  const ip = clientIp(h);
  const q = await db.quote.findUniqueOrThrow({ where: { id: quoteId } });
  // A quote with options needs exactly one of them chosen; the signature below is recorded against that choice.
  const option = String(f.get("option") ?? "");
  const selected = f.getAll("selected").map(String);
  const offered = quoteOptions(q.options);
  if (offered.length && !option) return { error: "Choose one of the options to approve", field: "option" };
  if (offered.length && !offered.some((o) => o.key === option)) redirect(`/q/${token}?error=${encodeURIComponent("The options have changed. Choose one to approve")}`); // the page is out of date
  // Check it can still be approved BEFORE keeping a signature (approveQuote checks again): an expired or already-answered
  // quote must not end up with a "signed" record. Then the signature: a missing/blank one stops the approval.
  try {
    assertApprovable({ status: q.status, validUntil: dateOnly(q.validUntil) }, todayLocal());
  } catch (e) {
    if (e instanceof TransitionError) redirect(`/q/${token}?error=${encodeURIComponent("This quote can’t be approved any more. Give us a call.")}`);
    throw e;
  }
  const no = await refused(() => saveSignature({ businessId: q.businessId, kind: "QUOTE", quoteId, clientId: q.clientId, dataUrl: String(f.get("signature") ?? ""), signerName: name, ip, userAgent: h.get("user-agent"), inPerson: false, quoteChoice: offered.length ? { option, selected } : undefined }));
  if (no) return no;
  try {
    await approveQuote(quoteId, { name, selected, option, ip });
  } catch (e) {
    if (e instanceof TransitionError) redirect(`/q/${token}?error=${encodeURIComponent("This quote can’t be approved any more. Give us a call.")}`);
    throw e;
  }
  redirect(`/q/${token}?approved=1`);
}

export async function clientRequestChanges(f: FormData): Promise<Refusal | void> {
  const { token, quoteId } = await quoteFor(f);
  const message = String(f.get("message") ?? "").trim().slice(0, 2000);
  if (!message) return { error: "Tell us what you’d like changed", field: "message" };
  // Each one emails the owners.
  if (await limited(`quote-changes:${quoteId}`, 5, 3_600_000)) return { error: "That’s a lot of messages. Give us a call instead.", field: "message" };
  try {
    await requestQuoteChanges(quoteId, message);
  } catch (e) {
    if (e instanceof TransitionError) redirect(`/q/${token}?error=${encodeURIComponent("This quote can’t be changed any more. Give us a call.")}`);
    throw e;
  }
  redirect(`/q/${token}?changes=1`);
}

/** "No thanks": the reason is optional. The owner is emailed. */
export async function clientDecline(f: FormData) {
  const { token, quoteId } = await quoteFor(f);
  try {
    await declineQuote(quoteId, String(f.get("reason") ?? "").trim().slice(0, 2000));
  } catch (e) {
    if (e instanceof TransitionError) redirect(`/q/${token}?error=${encodeURIComponent("This quote can’t be declined any more. Give us a call.")}`);
    throw e;
  }
  redirect(`/q/${token}?declined=1`);
}
