"use server";
import { requireOwner } from "@/server/auth";
import { db } from "@/server/db";
import { mintToken } from "@/server/tokens";

/** A one-time link (20 minutes) that opens the Tap to Pay app on this phone and signs it in as the owner who made it. */
export async function makeTapLink(): Promise<{ link: string }> {
  const user = await requireOwner();
  const t = await mintToken(db, user.businessId, "LOGIN", { userId: user.id });
  return { link: `etcpay://pair?t=${t}` }; // the app only ever talks to the CRM it was built for
}
