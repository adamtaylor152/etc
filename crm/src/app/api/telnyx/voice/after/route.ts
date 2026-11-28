// The Dial's action callback: log the call, then hand it to the assistant if nobody answered.
import { businessId, db } from "@/server/db";
import { followUpMissed } from "@/server/ops/calls";
import { afterDial, callStatus } from "@/server/ops/voice";
import { clientByPhone } from "@/server/ops/texts";
import { smsFrom, toE164 } from "@/server/sms";
import { telnyxForm, texml } from "../../texml";

export async function POST(req: Request) {
  const form = await telnyxForm(req);
  if (form instanceof Response) return form;
  const dial = form.get("DialCallStatus") ?? "", sid = form.get("CallSid"), from = toE164(form.get("From")) ?? form.get("From") ?? "";
  if (sid && !(await db.callLog.findUnique({ where: { providerId: sid } }))) {
    const bid = await businessId(), client = from ? await clientByPhone(bid, from) : null;
    const call = await db.callLog.create({
      data: { businessId: bid, clientId: client?.id, providerId: sid, direction: "IN", from, to: smsFrom(), status: callStatus(dial), durationSec: Number(form.get("DialCallDuration")) || null, startedAt: new Date() },
    });
    if (call.status === "missed") await followUpMissed(bid, [call]); // hung up while it rang: the usual text-back + task
  }
  return texml(afterDial(dial, process.env.TELNYX_ASSISTANT_ID!));
}
