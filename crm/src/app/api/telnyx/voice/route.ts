// Inbound calls on the business number (TeXML app's voice URL): ring the office phone and the ready browsers, then /after decides.
import { businessId } from "@/server/db";
import { incoming } from "@/server/ops/softphone";
import { recordCall, voiceEnabled } from "@/server/ops/voice";
import { telnyxForm, texml } from "../texml";

export async function POST(req: Request) {
  const form = await telnyxForm(req);
  if (form instanceof Response) return form;
  const { rings, xml } = await incoming(await businessId(), form);
  if (!rings) await recordCall(form, voiceEnabled() ? "assistant" : "missed"); // nothing to ring: no Dial, so /after never runs to log it
  return texml(xml);
}
