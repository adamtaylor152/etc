"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireOwner } from "@/server/auth";
import { renderMessage } from "@/server/email/outbox";
import type { EmailKey } from "@/server/email/wording";
import { MediaError, saveLogo } from "@/server/media";
import * as settingsOps from "@/server/ops/settings";
import * as ops from "@/server/ops/wording";
import type { Settings } from "@/server/settings";
import { TransitionError } from "@/server/status/visit";

const PAGE = "/settings/messages";
const s = (f: FormData, k: string) => String(f.get(k) ?? "").replace(/\r\n/g, "\n").trim();
const fail = (msg: string, hash = ""): never => redirect(`${PAGE}?error=${encodeURIComponent(msg)}${hash}`);

const typed = (f: FormData) => ({ subject: s(f, "subject"), intro: s(f, "intro"), closing: s(f, "closing"), body: s(f, "body") });
/** A refusal from the shared ops (TransitionError) shows as the page's error. */
async function ok<T>(p: Promise<T>): Promise<T> {
  let msg = "";
  try { return await p; } catch (e) { if (!(e instanceof TransitionError)) throw e; msg = e.message; }
  return fail(msg);
}

export async function saveWording(f: FormData) {
  const user = await requireOwner();
  const key = s(f, "key");
  const unknown = await ok(ops.saveWording(user, key, typed(f)));
  redirect(`${PAGE}?saved=${key}${unknown.length ? `&unknown=${unknown.join(",")}` : ""}#${key}`);
}

export async function resetWording(f: FormData) {
  const user = await requireOwner();
  await ops.resetWording(user, s(f, "key"));
  redirect(`${PAGE}?saved=${s(f, "key")}#${s(f, "key")}`);
}

/** The email as a client would get it, made-up details, with what is in the editor right now (saved or not). */
export async function previewWording(_prev: unknown, f: FormData) {
  const user = await requireOwner();
  const key = s(f, "key") as EmailKey;
  const w = ops.emailWording(key, typed(f));
  const m = await renderMessage({ template: "owner.template_test", props: { template: key, wording: w }, businessId: user.businessId, to: user.email });
  return { html: m.html, subject: m.subject?.replace(/^Test: /, "") };
}

/** Email that same preview to the signed-in owner, through the outbox like any other email. No redirect: the editor keeps what was typed. */
export async function sendTest(_prev: unknown, f: FormData) {
  const user = await requireOwner();
  await ops.sendWordingTest(user, s(f, "key"), typed(f));
  return { to: user.email, at: Date.now() };
}

async function patchSettings(user: { businessId: string }, patch: Partial<Record<keyof Settings, unknown>>) {
  await ok(settingsOps.patchSettings(user, patch));
  revalidatePath("/", "layout");
}

/** Colour and/or a new logo. `reset` names what goes back to the etc. look: "color" or "logo". */
export async function saveBrand(f: FormData) {
  const user = await requireOwner();
  const reset = s(f, "reset"), file = f.get("logo");
  const patch: Partial<Record<keyof Settings, unknown>> = reset === "color" ? { brandColor: null } : reset === "logo" ? { logoId: null } : { brandColor: s(f, "brandColor").toLowerCase().replace("#1d6fd8", "") || null }; // as saveBrandColor: etc. blue = no colour of their own
  if (!reset && file instanceof File && file.size > 0) {
    try {
      // The old logo's file stays: emails already sent still point at it.
      patch.logoId = (await saveLogo(user.businessId, { bytes: Buffer.from(await file.arrayBuffer()), contentType: file.type }, user.id)).id;
    } catch (e) {
      if (e instanceof MediaError) fail(e.message);
      throw e;
    }
  }
  await patchSettings(user, patch);
  redirect(`${PAGE}?saved=brand`);
}

export async function saveQuickReplies(f: FormData) {
  const user = await requireOwner();
  await ok(settingsOps.saveQuickReplies(user, f.getAll("reply").map(String)));
  revalidatePath("/", "layout");
  redirect(`${PAGE}?saved=replies#replies`);
}
