// Shared by the voice routes: Telnyx-signed form posts in, TeXML out.
import { phoneLineEnabled } from "@/server/ops/voice";
import { verifyTelnyx } from "@/server/sms";

/** The verified form fields, or the error Response to return. */
export async function telnyxForm(req: Request): Promise<URLSearchParams | Response> {
  const key = process.env.TELNYX_PUBLIC_KEY;
  if (!key || !phoneLineEnabled()) return new Response("voice not configured", { status: 503 });
  const raw = await req.text();
  if (!verifyTelnyx(raw, req.headers.get("telnyx-signature-ed25519"), req.headers.get("telnyx-timestamp"), key)) return new Response("bad signature", { status: 401 });
  return new URLSearchParams(raw);
}

export const texml = (xml: string) => new Response(xml, { headers: { "Content-Type": "application/xml", "Cache-Control": "no-store" } });
