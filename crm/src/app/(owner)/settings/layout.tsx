import type { ReactNode } from "react";
import { SettingsNav } from "@/components/settings/settings-nav";
import { requireOwner } from "@/server/auth";

export default async function SettingsLayout({ children }: { children: ReactNode }) {
  await requireOwner();
  return <div className="lg:flex lg:gap-10"><SettingsNav /><div className="min-w-0 flex-1">{children}</div></div>;
}
