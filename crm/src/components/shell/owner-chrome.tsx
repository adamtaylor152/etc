import type { ReactNode } from "react";
import { signOutAction } from "@/app/auth/go/actions";
import { ServiceWorker } from "@/components/sw-register";
import { db } from "@/server/db";
import { softphoneEnabled } from "@/server/ops/softphone";
import { pushPublicKey } from "@/server/push";
import { AppShell } from "./app-shell";
import { PhoneNav } from "./phone-nav";

/** The owner's app frame (sidebar, search, counts, phone bar). The caller has already checked the user is an owner. */
export async function OwnerChrome({ user, children }: { user: { businessId: string; email: string; name: string | null }; children: ReactNode }) {
  const [unread, toMatch] = await Promise.all([
    db.textMessage.count({ where: { businessId: user.businessId, direction: "IN", readAt: null } }),
    db.unmatchedPayment.count({ where: { businessId: user.businessId, status: "OPEN" } }),
  ]);
  return (
    <>
      <AppShell counts={{ unread, toMatch }} email={user.email} name={user.name} signOut={signOutAction} pushKey={pushPublicKey()} phone={softphoneEnabled()}>{children}</AppShell>
      <ServiceWorker />
      <PhoneNav unread={unread} />
    </>
  );
}
