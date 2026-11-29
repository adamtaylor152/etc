// Settings › Schedule & reminders: visit reminders and when they go, and the arrival windows clients can pick.
import { requireOwner } from "@/server/auth";
import Link from "next/link";
import type { ReactNode } from "react";
import { KeepForm } from "@/components/keep-form";
import { AutomationForm } from "@/components/settings/automation-form";
import { inlineCls, inlineRow } from "@/components/settings/fields";
import { SettingsBody } from "@/components/settings/page";
import { btn, Button, Card, FormActions, Input } from "@/components/ui";
import { clockTime } from "@/server/dates";
import { business, businessId, db } from "@/server/db";
import { parseSettings } from "@/server/settings";
import { saveSchedule } from "../actions";

export const metadata = { title: "Schedule & reminders" };
const H3 = ({ children }: { children: ReactNode }) => <h3 className="font-display text-[0.95rem] font-semibold">{children}</h3>;

export default async function ScheduleSettings({ searchParams }: PageProps<"/settings/schedule">) {
  await requireOwner();
  const sp = await searchParams;
  const settings = parseSettings((await business()).settings);
  const area = await db.serviceCommunity.findMany({ where: { businessId: await businessId(), active: true }, include: { community: true }, orderBy: { sortOrder: "asc" } });
  return (
    <SettingsBody title="Schedule & reminders" sub="Whether and when visit reminders go out, and the arrival windows clients can pick." sp={sp}>
      {/* Two forms, two saves: each button says which card it saves ("Save reminders" here, "Save timing and windows" below). */}
      <AutomationForm title="Reminders" keys={["visitReminders", "reminderMorningOf"]} settings={settings} back="/settings/schedule" />
      <Card title="Timing and arrival windows">
              <KeepForm action={saveSchedule} className="space-y-5">
                <div className="space-y-2">
                  <H3>When reminders go</H3>
                  <div className={inlineRow}>
                    Remind clients <input name="reminderDaysBefore" type="number" min={1} max={7} defaultValue={settings.reminderDaysBefore} aria-label="Days before" className={`${inlineCls} w-16`} /> days before, at
                    <select name="reminderHour" defaultValue={settings.reminderHour} aria-label="Hour" className={inlineCls}>
                      {Array.from({ length: 16 }, (_, i) => i + 6).map((h) => <option key={h} value={h}>{clockTime(h)}</option>)}
                    </select>
                  </div>
                </div>
                <div className="space-y-2">
                  <div>
                    <H3>Arrival windows</H3>
                    <p className="text-sm text-ink-soft">Offered in online booking and as one-tap times on the schedule forms.</p>
                  </div>
                  <div className="hidden grid-cols-[1fr_8rem_8rem] gap-2 text-xs font-medium text-ink-soft sm:grid"><span>Name</span><span>From</span><span>To</span></div>
                  <div className="space-y-3 sm:space-y-2">
                    {[...settings.arrivalWindows, ...Array.from({ length: Math.max(0, 6 - settings.arrivalWindows.length) }, () => ({ key: "", label: "", from: "", to: "" }))].map((w, i) => (
                      <div key={i} className="grid grid-cols-2 gap-2 sm:grid-cols-[1fr_8rem_8rem]">
                        <input type="hidden" name="winKey" value={w.key} />
                        <Input name="winLabel" defaultValue={w.label} placeholder={w.key ? undefined : "Add a window"} maxLength={20} aria-label={`Window ${i + 1} name`} className="col-span-2 sm:col-span-1" />
                        <Input name="winFrom" type="time" defaultValue={w.from} aria-label={`Window ${i + 1} from`} className="tabular-nums" />
                        <Input name="winTo" type="time" defaultValue={w.to} aria-label={`Window ${i + 1} to`} className="tabular-nums" />
                      </div>
                    ))}
                  </div>
                  <p className="text-xs text-ink-soft">Clear a name to remove that window. Times already booked keep their own start and end.</p>
                </div>
                <FormActions><Button>Save timing and windows</Button></FormActions>
              </KeepForm>
      </Card>
      <Card>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <H3>Service area</H3>
                  <p className="mt-1 text-sm">{area.length ? area.map((a) => a.community.name).join(", ") : "No communities yet."}</p>
                  <p className="mt-2 max-w-[70ch] text-xs text-ink-soft">Routes visit communities in this order. Addresses outside it still work; they land under “No community” until pinned.</p>
                </div>
                <Link href="/settings/route" className={btn("secondary")}>Change the order &amp; stop times</Link>
              </div>
      </Card>
    </SettingsBody>
  );
}
