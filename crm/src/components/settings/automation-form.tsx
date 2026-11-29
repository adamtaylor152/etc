// Some of the on/off automations, with the numbers that go with them, in a form of their own: only these are saved.
import type { ReactNode } from "react";
import { KeepForm } from "@/components/keep-form";
import { Button, Card, FormActions } from "@/components/ui";
import { saveAutomations } from "@/app/(owner)/settings/actions";
import { SETTING_DAYS, SETTING_LABELS, settingDescription, type Settings, type ToggleKey } from "@/server/settings";
import { smsEnabled } from "@/server/sms";
import { stripeEnabled } from "@/server/stripe";
import { InlineField, inlineCls, Keep, numCls, SwitchRow } from "./fields";

export function AutomationForm({ title, keys, settings, back, save, children }: { title: string; keys: ToggleKey[]; settings: Settings; back: string; /** The button, where "Save " + the title would misread ("Save new bookings"). */ save?: string; children?: ReactNode }) {
  const cards = stripeEnabled(), texting = smsEnabled();
  return (
    <Card title={title}>
      <KeepForm action={saveAutomations} className="scroll-mt-24">
        <input type="hidden" name="back" value={back} />
        {keys.map((k) => <input key={k} type="hidden" name="keys" value={k} />)}
        {children}
        {keys.map((k) => <Toggle key={k} k={k} settings={settings} cards={cards} describe={(t) => settingDescription(t, { texting, cards })} />)}
        <FormActions><Button>{save ?? `Save ${title.charAt(0).toLowerCase()}${title.slice(1)}`}</Button></FormActions>
      </KeepForm>
    </Card>
  );
}

function Toggle({ k, settings, describe, cards }: { k: ToggleKey; settings: Settings; describe: (t: string) => string; cards: boolean }) {
  const days = k in SETTING_DAYS ? SETTING_DAYS[k as keyof typeof SETTING_DAYS] : null;
  return (
    <SwitchRow name={k} defaultChecked={settings[k]} label={SETTING_LABELS[k][0]} description={describe(SETTING_LABELS[k][1])}>
      {days && <InlineField><Keep>{k === "lateFee" ? "Add it" : "Send"} <input name={days} type="number" min={1} max={60} defaultValue={settings[days]} className={numCls} /> {k === "lateFee" ? "days past due" : "days"}</Keep>{k !== "lateFee" && <> <Keep>after the quote is sent</Keep></>}</InlineField>}
      {k === "lateFee" && <InlineField><Keep>Fee: $<input name="lateFeeDollars" type="number" min={0} max={1000} step="0.01" defaultValue={(settings.lateFeeCents / 100).toFixed(2)} aria-label="Flat late fee" className={`${inlineCls} ml-1 w-24`} /></Keep> <Keep>plus <input name="lateFeePercent" type="number" min={0} max={25} step="0.5" defaultValue={settings.lateFeeBps / 100} aria-label="Percent of balance" className={numCls} /> %</Keep> <Keep>of what is owing</Keep></InlineField>}
      {k === "autoPay" && (
        <>
          <InlineField><Keep>Wait <input name="autoPayGraceDays" type="number" min={0} max={14} defaultValue={settings.autoPayGraceDays} aria-label="Auto-pay: days between the invoice email and the charge" className={numCls} /> days</Keep> <Keep>between the invoice email and the charge</Keep></InlineField>
          <p className="text-xs text-ink-soft">{cards ? "Time for the client to object. 0 = charged the same day. Never before the invoice is due." : "Nothing is charged until card payments are set up."}</p>
        </>
      )}
    </SwitchRow>
  );
}
