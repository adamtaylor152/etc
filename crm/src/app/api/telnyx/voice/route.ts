// Inbound calls on the business number (TeXML app's voice URL): ring the office phone and the ready browsers, then /after decides.
import { businessId } from "@/server/db";
import { followUpMissed } from "@/server/ops/calls";
import { incoming } from "@/server/ops/softphone";
import { recordCall, voiceEnabled } from "@/server/ops/voice";
import { telnyxForm, texml } from "../texml";

export async function POST(req: Request) {
  const form = await telnyxForm(req);
  if (form instanceof Response) return form;
  const bid = await businessId(), { rings, xml } = await incoming(bid, form);
  if (!rings) { // nothing to ring: no Dial, so /after never runs to log it and follow up
    const call = await recordCall(form, voiceEnabled() ? "assistant" : "missed");
    if (call?.status === "missed") await followUpMissed(bid, [call]).catch((e) => console.error("missed call follow-up", e)); // the caller still hears the apology
  }
  return texml(xml);
}
