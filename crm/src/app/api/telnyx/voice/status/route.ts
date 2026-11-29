// The phone line's status callback (set on the TeXML app): a call to our number is over, however it ended. A caller who hangs
// up mid-call, or while waiting, is reported nowhere else.
import { businessId } from "@/server/db";
import { followUpMissed } from "@/server/ops/calls";
import { callEnded } from "@/server/ops/softphone";
import { telnyxForm, texml } from "../../texml";

export async function POST(req: Request) {
  const form = await telnyxForm(req);
  if (form instanceof Response) return form;
  if (["completed", "busy", "no-answer", "failed", "canceled"].includes(form.get("CallStatus") ?? "")) {
    const missed = await callEnded([form.get("CallSid"), form.get("CallSidLegacy")].filter((x): x is string => !!x));
    if (missed) await followUpMissed(await businessId(), [{ direction: "IN", status: "missed", from: missed.number, startedAt: missed.startedAt, clientId: missed.clientId }]);
  }
  return texml("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response/>");
}
