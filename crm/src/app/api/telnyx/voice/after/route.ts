// The Dial's action callback: log the call, then hand it to the assistant if nobody answered.
import { businessId } from "@/server/db";
import { followUpMissed } from "@/server/ops/calls";
import { afterDial, callStatus, recordCall } from "@/server/ops/voice";
import { telnyxForm, texml } from "../../texml";

export async function POST(req: Request) {
  const form = await telnyxForm(req);
  if (form instanceof Response) return form;
  const dial = form.get("DialCallStatus") ?? "";
  const call = await recordCall(form, callStatus(dial));
  // Hung up while it rang: the usual text-back + task. Run on every delivery (a retry finishes what a failed one didn't);
  // followUpMissed itself sends one text per number per day and keeps one open call-back task.
  if (call?.status === "missed") await followUpMissed(await businessId(), [call]);
  return texml(afterDial(dial, process.env.TELNYX_ASSISTANT_ID!));
}
