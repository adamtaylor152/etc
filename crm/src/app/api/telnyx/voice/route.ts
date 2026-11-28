// Inbound calls on the business number (TeXML app's voice URL): ring the owner's cell, then /after decides.
import { env } from "@/server/env";
import { recordCall, ringFirst, ringSeconds } from "@/server/ops/voice";
import { toE164 } from "@/server/sms";
import { telnyxForm, texml } from "../texml";

export async function POST(req: Request) {
  const form = await telnyxForm(req);
  if (form instanceof Response) return form;
  const cell = toE164(process.env.VOICE_FORWARD_TO);
  if (!cell) await recordCall(form, "assistant"); // straight to the assistant: no Dial, so /after never runs to log it
  return texml(ringFirst({ cell, seconds: ringSeconds(), action: `${env.appUrl}/api/telnyx/voice/after`, assistantId: process.env.TELNYX_ASSISTANT_ID! }));
}
