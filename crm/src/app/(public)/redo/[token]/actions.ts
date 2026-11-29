"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { limited } from "@/server/http";
import { bookRedo } from "@/server/ops/redo";
import { TransitionError } from "@/server/status/visit";
import { peekToken } from "@/server/tokens";

/** The client books a free redo of the visit their link is for. No time picked = we'll be in touch with one.
 *  A refusal comes back as a message with everything typed still there (KeepForm). */
export async function bookMyRedo(f: FormData): Promise<{ error: string } | void> {
  const token = String(f.get("t") ?? ""), page = `/redo/${encodeURIComponent(token)}`;
  const t = await peekToken(db, token, ["VISIT_REPORT"]);
  if (!t.ok || !t.token.visitId || !t.token.clientId) redirect(page);
  if (!f.has("slot")) return { error: "Pick a time, or ask us to contact you with one" };
  if (await limited(`redo:${t.token.clientId}`, 10, 3_600_000)) return { error: "Too many tries. Give us a call!" };
  const [date, window] = String(f.get("slot")).split("|");
  try {
    await bookRedo({ businessId: t.token.businessId, visitId: t.token.visitId, reason: String(f.get("reason") ?? ""), date: date || null, window, by: "client", clientId: t.token.clientId, via: "web" });
  } catch (e) {
    if (e instanceof TransitionError) return { error: e.message };
    throw e;
  }
  revalidatePath(page);
  redirect(page);
}
