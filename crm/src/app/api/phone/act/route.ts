// The browser phone's buttons. Every action is limited to the signed-in person's own call.
import { currentUser } from "@/server/auth";
import { callOut, cancelTransfer, completeTransfer, hangUp, holdCall, transferCall } from "@/server/ops/softphone";
import { TransitionError } from "@/server/status/visit";

export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in" }, { status: 401 });
  const b = (await req.json().catch(() => ({}))) as { action?: unknown; call?: unknown; to?: unknown; device?: unknown };
  try {
    switch (b.action) {
      case "call": return Response.json({ call: await callOut(user, { to: b.to, device: b.device }) });
      case "hold": await holdCall(user, b.call, true); break;
      case "resume": await holdCall(user, b.call, false); break;
      case "transfer": await transferCall(user, b.call, b.to); break;
      case "complete": await completeTransfer(user, b.call); break;
      case "cancel": await cancelTransfer(user, b.call); break;
      case "hangup": await hangUp(user, b.call); break;
      default: return Response.json({ error: "Unknown action" }, { status: 400 });
    }
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 400 });
    throw e;
  }
  return Response.json({ ok: true });
}
