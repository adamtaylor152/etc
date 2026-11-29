// Where an incoming call goes when its ringing is over: keep ringing while someone's phone is being asked to press 1, hang up
// if it was answered or they've gone, else the assistant (or a sorry).
import { businessId, db } from "@/server/db";
import { followUpMissed } from "@/server/ops/calls";
import { finish, holdUrl, noAnswer, roomDoc, stillRinging, stopRinging, waitDoc } from "@/server/ops/softphone";
import { afterDial, callStatus, recordCall } from "@/server/ops/voice";
import { telnyxForm, texml } from "../../texml";

export async function POST(req: Request) {
  const form = await telnyxForm(req);
  if (form instanceof Response) return form;
  // By the signed call id, not the URL: the signature doesn't cover the query.
  const sids = [form.get("CallSid"), form.get("CallSidLegacy")].filter((x): x is string => !!x);
  const read = async () => (sids.length ? db.liveCall.findFirst({ where: { customerSid: { in: sids } } }) : null);
  let live = await read();
  const left = form.get("CallStatus") === "completed"; // they hung up: Telnyx calls that "no answer" too
  if (live && !left && (await stillRinging(live))) return texml(waitDoc());
  // Nobody took it: close it to anyone pressing 1 from here on. If someone just did, it's theirs.
  for (let i = 0; i < 2 && live?.state === "RINGING"; i++) { await stopRinging(live.id); live = await read(); } // twice: their taking it can fail, and put it back
  // The browser was just moved to its room for a hold or transfer, which ends this Dial: the customer follows it in.
  if (live?.moving && !live.customerIn && live.state === "ACTIVE") {
    const doc = roomDoc(live, "customer", await holdUrl(live.businessId)); // first: only a customer we really send counts as sent
    await db.liveCall.update({ where: { id: live.id }, data: { customerSent: true } });
    return texml(doc);
  }
  const bid = await businessId();
  // The assistant tried the office for them: back to it (it says nobody could pick up), unless they've hung up.
  if (live?.fromAi && !live.answeredAt) return texml(left ? afterDial("canceled", "") : (await noAnswer(bid)).xml);
  const said = form.get("DialCallStatus") ?? "";
  const dial = live?.answeredAt ? "completed" : left && said !== "completed" && said !== "answered" ? "canceled" : said;
  const next = await noAnswer(bid);
  const call = await recordCall(form, callStatus(dial, next.assistant));
  if (live) await finish(live.id);
  // Hung up while it rang: the usual text-back + task. Run on every delivery (a retry finishes what a failed one didn't);
  // followUpMissed itself sends one text per number per day and keeps one open call-back task.
  if (call?.status === "missed") await followUpMissed(bid, [call]);
  return texml(afterDial(dial, next.xml));
}
