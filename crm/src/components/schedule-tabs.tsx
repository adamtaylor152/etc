// Page header + sub-navigation shared by the schedule pages.
import type { ReactNode } from "react";
import { PageHeader, Tabs } from "./ui";

const TABS = [["/schedule", "Calendar"], ["/schedule/team", "Team & map"], ["/schedule/find", "Find a time"], ["/schedule/bulk", "Bulk changes"]] as const;

export function ScheduleTabs({ active, sub, actions }: { active: (typeof TABS)[number][0]; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <>
      <PageHeader title="Schedule" actions={actions} />
      {/* All four fit across a phone. */}
      <div className="max-sm:[&_nav]:justify-between max-sm:[&_nav]:gap-0 max-sm:[&_a]:px-1.5 max-sm:[&_a]:text-[13px]">
        <Tabs items={TABS.map(([href, label]) => ({ href, label }))} active={TABS.find(([href]) => href === active)![1]} />
      </div>
      {sub && <p className="mb-4 max-w-[70ch] text-sm text-ink-soft">{sub}</p>}
    </>
  );
}
