// The phone line's status callback (set on the TeXML app): a call to our number is over, however it ended. A caller who hangs
// up mid-call, or while waiting, is reported nowhere else.
import { businessId, db } from "@/server/db";
import { followUpMissed } from "@/server/ops/calls";
import { callEnded } from "@/server/ops/softphone";
import { telnyxForm, texml } from "../../texml";

export async function POST(req: Request) {
  const form = await telnyxForm(req);
  if (form instanceof Response) return form;
  if (["completed", "busy", "no-answer", "failed", "canceled"].includes(form.get("CallStatus") ?? "")) {
    const sids = [form.get("CallSid"), form.get("CallSidLegacy")].filter((x): x is string => !!x), bid = await businessId();
    await callEnded(sids);
    // From the log, so a delivery after a failed one still follows up; it sends one text a day per number and keeps one open task.
    const missed = await db.callLog.findFirst({ where: { businessId: bid, providerId: { in: sids }, direction: "IN", status: "missed" } });
    if (missed) await followUpMissed(bid, [missed]);
  }
  return texml("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response/>");
}
