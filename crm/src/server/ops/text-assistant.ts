// The phone assistant, by text (Settings: off by default). Texts still arrive at our webhook and show in Messages; we pass
// them to the same Telnyx assistant (same instructions, same tools) and text its answer back. Owners still get their notice.
import { db } from "../db";
import { limited } from "../http";
import { getSettings } from "../settings";
import { clip, keyword, smsEnabled, smsFrom, toE164 } from "../sms";
import { autoReply, clientByPhone } from "./texts";
import { textStopped } from "./calls";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const SIGN = " - etc. assistant";
/** A person on the team texted them this recently: they have the conversation, the assistant stays out. */
export const TAKEOVER_MS = 4 * HOUR;

const telnyx = async (path: string, body: unknown) => {
  const res = await fetch(`https://api.telnyx.com/v2/ai${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${process.env.TELNYX_API_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`Telnyx ${res.status}`);
  return res.json() as Promise<Record<string, unknown>>;
};

async function newConversation(from: string) {
  const r = await telnyx("/conversations", {
    name: `Text ${from}`,
    metadata: { assistant_id: process.env.TELNYX_ASSISTANT_ID!, telnyx_conversation_channel: "sms_chat", telnyx_agent_target: smsFrom(), telnyx_end_user_target: from },
  });
  const id = (r.data as { id?: unknown } | undefined)?.id ?? r.id;
  if (typeof id !== "string") throw new Error("Telnyx gave no conversation id");
  return id;
}

const personAt = async (businessId: string, number: string) =>
  (await db.textMessage.findFirst({ where: { businessId, direction: "OUT", to: number, sentById: { not: null }, createdAt: { gt: new Date(Date.now() - TAKEOVER_MS) } }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }))?.createdAt ?? null;

const running = new Map<string, Promise<void>>(); // one at a time per number, in order (this process; the claim below covers two containers)

/** Answer the texts a number just sent. `waitMs`: people send a thought in pieces, so wait for the rest. Never throws. */
export function answerText(businessId: string, number: string, waitMs = 4000): Promise<void> {
  const run = (running.get(number) ?? Promise.resolve())
    .then(() => answer(businessId, number, waitMs)).catch((e) => console.error("text assistant", e)) // the owners have the text either way
    .finally(() => { if (running.get(number) === run) running.delete(number); });
  running.set(number, run);
  return run;
}

async function answer(businessId: string, raw: string, waitMs: number) {
  const number = toE164(raw);
  if (!number || !smsEnabled() || !process.env.TELNYX_ASSISTANT_ID || !(await getSettings(db, businessId)).textAssistant) return;
  await new Promise((r) => setTimeout(r, waitMs));
  const client = await clientByPhone(businessId, number);
  const staff = (await db.user.findMany({ where: { businessId }, select: { phone: true } })).some((u) => toE164(u.phone) === number);
  if (staff || number === smsFrom() || await textStopped(businessId, number, client) || await personAt(businessId, number)) return;

  // Claim what hasn't been answered, in one statement: each text goes to the assistant once.
  const claimed = await db.$queryRaw<{ id: string; body: string; createdAt: Date }[]>`
    UPDATE "TextMessage" SET "assistantAt" = ${new Date()}
    WHERE "businessId" = ${businessId} AND "direction" = 'IN' AND "from" = ${number} AND "assistantAt" IS NULL AND "createdAt" > ${new Date(Date.now() - 10 * MINUTE)}
    RETURNING id, body, "createdAt"`;
  const said = claimed.filter((m) => m.body.trim() && !reserved(m.body)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  if (!said.length || await limited(`text-assistant:${number}`, 20, HOUR)) return; // 20 answers an hour: enough to book, and stops two bots talking

  const prev = await db.textMessage.findFirst({ where: { businessId, from: number, conversationId: { not: null }, createdAt: { gt: new Date(Date.now() - 24 * HOUR) } }, orderBy: { createdAt: "desc" }, select: { conversationId: true } });
  const conversationId = prev?.conversationId ?? await newConversation(number);
  await db.textMessage.updateMany({ where: { id: { in: said.map((m) => m.id) } }, data: { conversationId } });
  const r = await telnyx(`/assistants/${encodeURIComponent(process.env.TELNYX_ASSISTANT_ID)}/chat`, { conversation_id: conversationId, content: said.map((m) => m.body).join("\n") });
  const reply = typeof r.content === "string" ? r.content.trim() : "";
  // While it was thinking: somebody on the team answered, or they texted STOP.
  const now = await clientByPhone(businessId, number); // may have become a client, by booking or asking for a photo link
  if (!reply || await personAt(businessId, number) || await textStopped(businessId, number, now)) return;
  await autoReply(businessId, now?.id ?? null, number, clip(reply, 900 - SIGN.length) + SIGN, conversationId);
}

/** STOP, HELP and START are answered elsewhere. "Yes" is START to the carriers but an answer to the assistant. */
const reserved = (body: string) => { const k = keyword(body); return k !== null && body.trim().toUpperCase() !== "YES"; };
