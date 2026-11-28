// Inbound calls on the business number (TeXML app's voice URL): ring the owner's cell, then /after decides.
import { env } from "@/server/env";
import { ringFirst, ringSeconds } from "@/server/ops/voice";
import { toE164 } from "@/server/sms";
import { telnyxForm, texml } from "../texml";

export async function POST(req: Request) {
  const form = await telnyxForm(req);
  if (form instanceof Response) return form;
  return texml(ringFirst({ cell: toE164(process.env.VOICE_FORWARD_TO), seconds: ringSeconds(), action: `${env.appUrl}/api/telnyx/voice/after`, assistantId: process.env.TELNYX_ASSISTANT_ID! }));
}
