// The frame every settings page shares: its name, what it is for, and the "Saved." notice.
import type { ReactNode } from "react";
import { DetailHeader } from "../detail-header";
import { Flash } from "../flash";
import { Saved } from "./fields";

export function SettingsBody({ title, sub, sp, actions, children }: { title: string; sub?: ReactNode; sp: Record<string, string | string[] | undefined>; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className="max-w-3xl">
      <DetailHeader back={{ href: "/settings", label: "Settings" }} title={title} sub={sub} actions={actions} />
      <div>
        <Flash error={sp.error} />
        <Saved when={!!sp.saved} />
        <div className="space-y-5">{children}</div>
      </div>
    </div>
  );
}
