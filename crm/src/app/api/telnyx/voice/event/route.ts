// What Telnyx says happened on a call the browser phone is part of (ops/softphone.ts): answered, joined the room, hung up.
import { phoneEvent } from "@/server/ops/softphone";
import { doc } from "@/server/ops/voice";
import { telnyxForm, texml } from "../../texml";

export async function POST(req: Request) {
  const form = await telnyxForm(req);
  if (form instanceof Response) return form;
  const q = new URL(req.url).searchParams;
  return texml((await phoneEvent({ call: q.get("call") ?? "", k: q.get("k") ?? "", phone: q.get("phone") ?? "" }, form)) ?? doc(""));
}
