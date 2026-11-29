// Settings › Your notices: what the owners and the team are told. A switch that has no page of its own lands here too.
import { requireOwner } from "@/server/auth";
import { AutomationForm } from "@/components/settings/automation-form";
import { SettingsBody } from "@/components/settings/page";
import { business } from "@/server/db";
import { parseSettings, SETTING_LABELS, type ToggleKey } from "@/server/settings";

export const metadata = { title: "Your notices" };
const ELSEWHERE: ToggleKey[] = [
  "visitReminders", "reminderMorningOf", "clientReschedule", "clientRedo", "onMyWayEmail", "visitDoneEmail", "smsUpdates", "skipNotice", "stormHeadsUp", "stormDays", "quoteFollowUp", "quoteFollowUp2",
  "autoSendVisitInvoices", "allowPartialPayments", "tipsEnabled", "autoPay", "lateFee", "reviewRequests", "reviewFollowUp", "missedCallText", "droppedBookingText", "textAssistant",
];

export default async function Notices({ searchParams }: PageProps<"/settings/notifications">) {
  await requireOwner();
  const sp = await searchParams;
  const settings = parseSettings((await business()).settings);
  return (
    <SettingsBody title="Your notices" sub="What you and the team are told about. Notices also go to devices with notifications turned on." sp={sp}>
      <AutomationForm title="Notices" keys={(Object.keys(SETTING_LABELS) as ToggleKey[]).filter((k) => !ELSEWHERE.includes(k))} settings={settings} back="/settings/notifications" />
    </SettingsBody>
  );
}
