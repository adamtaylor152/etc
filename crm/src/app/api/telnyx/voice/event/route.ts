// What Telnyx says happened on a call the browser phone is part of (ops/softphone.ts): answered, joined the room, hung up.
import { eventSigned, phoneEvent } from "@/server/ops/softphone";
import { doc } from "@/server/ops/voice";
import { telnyxForm, texml } from "../../texml";

export async function POST(req: Request) {
  const form = await telnyxForm(req);
  if (form instanceof Response) return form;
  const q = new URL(req.url).searchParams;
  const about = { call: q.get("call") ?? "", k: q.get("k") ?? "", x: q.get("x") ?? "" };
  if (!eventSigned(about, q.get("s"))) return new Response("bad signature", { status: 401 }); // Telnyx signs the body only: this is the link we gave it
  return texml((await phoneEvent(about, form)) ?? doc(""));
}
