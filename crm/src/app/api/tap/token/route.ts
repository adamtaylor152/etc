// Tap to Pay app: a Stripe Terminal connection token and the location the phone connects to as a reader. Owners only.
import { currentOwner } from "@/server/auth";
import { tapEnabled, terminalConnectionToken, terminalLocation } from "@/server/stripe";

export async function POST() {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  if (!tapEnabled()) return Response.json({ error: "Tap to Pay isn't set up (STRIPE_SECRET_KEY and STRIPE_TERMINAL_LOCATION)." }, { status: 404 });
  return Response.json({ secret: await terminalConnectionToken(), location: terminalLocation() });
}

/** Just the location, which the app needs before it connects (the SDK asks for a token only when it wants one). */
export async function GET() {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  if (!tapEnabled()) return Response.json({ error: "Tap to Pay isn't set up (STRIPE_SECRET_KEY and STRIPE_TERMINAL_LOCATION)." }, { status: 404 });
  return Response.json({ location: terminalLocation() });
}
