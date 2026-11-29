// Settings › Client updates: what clients are told around a visit, and what they can do themselves.
import { requireOwner } from "@/server/auth";
import { KeepForm } from "@/components/keep-form";
import { AutomationForm } from "@/components/settings/automation-form";
import { SwitchRow } from "@/components/settings/fields";
import { SettingsBody } from "@/components/settings/page";
import { Button, Card, FormActions } from "@/components/ui";
import { business } from "@/server/db";
import { parseSettings } from "@/server/settings";
import { SKIP_LABEL } from "@/server/status/visit";
import { saveSkipNotice } from "../actions";

export const metadata = { title: "Client updates" };

export default async function UpdateSettings({ searchParams }: PageProps<"/settings/updates">) {
  await requireOwner();
  const sp = await searchParams;
  const s = parseSettings((await business()).settings);
  return (
    <SettingsBody title="Client updates" sub="What clients are told around a visit, and what they can do without calling you." sp={sp}>
      <AutomationForm title="Visit updates" keys={["onMyWayEmail", "visitDoneEmail", "smsUpdates", "stormHeadsUp"]} settings={s} back="/settings/updates" />
      <Card title="Skipped visits">
        <KeepForm action={saveSkipNotice} className="scroll-mt-24">
                  <SwitchRow name="skipNotice" defaultChecked={s.skipNotice} label="Tell the client when a visit is skipped" description="By text and email, when it was skipped because:">
                    <div className="flex flex-wrap gap-x-5">
                      {(["BLOCKED_BY_CAR", "NO_ACCESS", "WEATHER"] as const).map((k) => [k, SKIP_LABEL[k].toLowerCase()] as const).map(([k, l]) => <label key={k} className="flex min-h-10 items-center gap-2"><input type="checkbox" name="skipNoticeReasons" value={k} defaultChecked={s.skipNoticeReasons.includes(k)} className="size-5" />{l}</label>)}
                    </div>
                    <p className="max-w-[70ch] text-xs text-ink-soft">Says what happened, that there’s no charge, and what to do next. Never sent for “already cleared”, “below the trigger depth”, “client cancelled” or “other”. Goes 3 minutes after the skip; reopening the visit in that time stops it.</p>
                  </SwitchRow>
          <FormActions><Button>Save skipped visits</Button></FormActions>
        </KeepForm>
      </Card>
      <AutomationForm title="Self-service" keys={["clientReschedule", "clientRedo"]} settings={s} back="/settings/updates" />
    </SettingsBody>
  );
}
