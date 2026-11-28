// The Insight Group's webhook: Telnyx's summary of a finished call. Signed like every other Telnyx webhook.
import { businessId } from "@/server/db";
import { fetchTranscript, parseInsight, saveInsight } from "@/server/ops/call-summary";
import { voiceEnabled } from "@/server/ops/voice";
import { verifyTelnyx } from "@/server/sms";

export async function POST(req: Request) {
  const key = process.env.TELNYX_PUBLIC_KEY;
  if (!key || !voiceEnabled()) return new Response("voice not configured", { status: 503 });
  const raw = await req.text();
  if (raw.length > 262_144) return new Response("too large", { status: 413 });
  if (!verifyTelnyx(raw, req.headers.get("telnyx-signature-ed25519"), req.headers.get("telnyx-timestamp"), key)) return new Response("bad signature", { status: 401 });
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return new Response("bad request", { status: 400 }); }
  const insight = parseInsight(body);
  const call = insight && await saveInsight(await businessId(), insight);
  if (call) void fetchTranscript(call.id).catch((e) => console.error("transcript", e)); // the tick retries
  return Response.json({ ok: true });
}
