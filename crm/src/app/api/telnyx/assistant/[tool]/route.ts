// The AI Assistant's webhook tools. Signed by Telnyx; the caller's number arrives as ?caller={{telnyx_end_user_target}}
// (a preset in the assistant config, so the model can't change it). Errors go back as JSON the model reads out of.
import { businessId, db } from "@/server/db";
import { notAllowed } from "@/server/ops/call-settings";
import { tools, voiceEnabled } from "@/server/ops/voice";
import { getSettings } from "@/server/settings";
import { toE164, verifyTelnyx } from "@/server/sms";

export async function POST(req: Request, ctx: RouteContext<"/api/telnyx/assistant/[tool]">) {
  const key = process.env.TELNYX_PUBLIC_KEY;
  if (!key || !voiceEnabled()) return new Response("voice not configured", { status: 503 });
  const raw = await req.text();
  if (raw.length > 16_384) return new Response("too large", { status: 413 });
  if (!verifyTelnyx(raw, req.headers.get("telnyx-signature-ed25519"), req.headers.get("telnyx-timestamp"), key)) return new Response("bad signature", { status: 401 });
  const { tool: name } = await ctx.params;
  if (!Object.hasOwn(tools, name)) return Response.json({ error: "unknown tool" }, { status: 404 });
  // No caller ID: only a message for a call back (the number they say goes in the reason).
  const caller = toE164(new URL(req.url).searchParams.get("caller"));
  if (!caller && name !== "request_callback") return Response.json({ error: "No caller ID on this call. Don't share account details; take their name and number with request_callback." });
  const callId = new URL(req.url).searchParams.get("call") ?? ""; // preset too: {{call_control_id}}
  let args: Record<string, unknown> = {};
  try {
    const parsed = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed;
  } catch { /* no body: tools without arguments */ }
  const bid = await businessId(), refused = notAllowed(await getSettings(db, bid), name);
  if (refused) return Response.json(refused, { headers: { "Cache-Control": "no-store" } });
  return Response.json(await tools[name](bid, caller ?? "no caller ID", args, callId), { headers: { "Cache-Control": "no-store" } });
}
