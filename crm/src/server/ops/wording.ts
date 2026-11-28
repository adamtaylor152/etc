// The owner's own wording for client emails and texts, shared by Settings › Messages (settings/messages/actions.ts) and
// the phone app. Blank = the standard wording.
import { db } from "../db";
import { enqueue, kickOutbox, renderMessage } from "../email/outbox";
import { allowedVars, emailMeta, SMS_META, smsMeta, unknownVars, withRequired, type SmsKey } from "../email/wording";
import { TransitionError } from "../status/visit";

type Owner = { businessId: string; email: string };
export type WordingInput = { subject?: string | null; intro?: string | null; closing?: string | null; body?: string | null };

const clean = (v: string | null | undefined, max: number) => (v ?? "").replace(/\r\n/g, "\n").trim().slice(0, max) || null;

/** The editor's fields for one email, blank = the built-in wording. */
export function emailWording(key: string, w: WordingInput) {
  const meta = emailMeta(key);
  if (!meta) throw new TransitionError("That email can't be changed here");
  return { subject: clean(w.subject, 10_000)?.replace(/\s+/g, " ").slice(0, 150) || null, intro: clean(w.intro, 2000), closing: meta.closing ? clean(w.closing, 1000) : null };
}

/** Saves it and returns the fill-ins it uses that this message can't supply (they would send as nothing). */
export async function saveWording(user: { businessId: string }, key: string, w: WordingInput) {
  let data: { subject: string | null; intro: string | null; closing: string | null; body: string | null };
  if (smsMeta(key)) {
    // Stored with the required parts already put back, so what the owner sees saved is what goes out.
    const typed = clean(w.body, 600);
    const body = typed ? withRequired(typed, key as SmsKey).body : "";
    data = { subject: null, intro: null, closing: null, body: body && body !== SMS_META[key as SmsKey].text ? body : null };
  } else data = { ...emailWording(key, w), body: null };
  const where = { businessId: user.businessId, template: key };
  if (Object.values(data).every((v) => v === null)) await db.emailTemplateOverride.deleteMany({ where });
  else await db.emailTemplateOverride.upsert({ where: { businessId_template: where }, create: { ...where, ...data }, update: { ...data, enabled: true } });
  return unknownVars(Object.values(data).join(" "), allowedVars(key));
}

export async function resetWording(user: { businessId: string }, key: string) {
  await db.emailTemplateOverride.deleteMany({ where: { businessId: user.businessId, template: key } });
}

/** The email as a client would get it, made-up details, with this wording (saved or not). */
export async function previewWording(user: Owner, key: string, w: WordingInput) {
  const m = await renderMessage({ template: "owner.template_test", props: { template: key as never, wording: emailWording(key, w) }, businessId: user.businessId, to: user.email });
  return { html: m.html, subject: m.subject?.replace(/^Test: /, "") ?? null };
}

/** Email it to the signed-in owner with made-up details, through the outbox like any other email. */
export async function sendWordingTest(user: Owner, key: string, w: WordingInput) {
  await enqueue(db, { businessId: user.businessId, template: "owner.template_test", to: user.email, priority: 3, props: { template: key as never, wording: emailWording(key, w) } });
  kickOutbox();
}
