// The assistant's dynamic variables webhook: Telnyx asks at the start of each call (and on each turn of a text conversation), before the assistant speaks, and
// waits 1.5 s by default. Answers {{greeting}}, {{first_name}}, {{addresses}} and friends (ops/voice.ts callStart).
import { businessId } from "@/server/db";
import { callMetadata } from "@/server/ops/call-summary";
import { callStart, voiceEnabled } from "@/server/ops/voice";
import { toE164, verifyTelnyx } from "@/server/sms";

export async function POST(req: Request) {
  const key = process.env.TELNYX_PUBLIC_KEY;
  if (!key || !voiceEnabled()) return new Response("voice not configured", { status: 503 });
  const raw = await req.text();
  if (raw.length > 16_384) return new Response("too large", { status: 413 });
  if (!verifyTelnyx(raw, req.headers.get("telnyx-signature-ed25519"), req.headers.get("telnyx-timestamp"), key)) return new Response("bad signature", { status: 401 });
  let target: unknown, channel: unknown, callId: unknown;
  try { ({ telnyx_end_user_target: target, telnyx_conversation_channel: channel, call_control_id: callId } = (JSON.parse(raw) as { data?: { payload?: Record<string, unknown> } })?.data?.payload ?? {}); } catch { /* no caller then */ }
  const caller = toE164(typeof target === "string" ? target : null), bid = await businessId();
  const [dynamic_variables, metadata] = await Promise.all([callStart(bid, caller, !channel || channel === "phone_call", typeof callId === "string" ? callId : ""), !channel || channel === "phone_call" ? callMetadata(bid, typeof callId === "string" ? callId : "") : {}]);
  return Response.json({ dynamic_variables, conversation: { metadata } }, { headers: { "Cache-Control": "no-store" } });
}
