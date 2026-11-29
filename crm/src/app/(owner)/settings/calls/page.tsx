// Settings › Calls: who rings when someone calls the business number, what happens when nobody answers, and hold music.
import Link from "next/link";
import { DetailHeader } from "@/components/detail-header";
import { FilePicker } from "@/components/file-picker";
import { KeepForm } from "@/components/keep-form";
import { prettyPhone } from "@/components/phone";
import { inlineCls, InlineField, numCls, Saved, SwitchRow } from "@/components/settings/fields";
import { Button, Card, chip, Field, FormActions, Input, Notice, Textarea } from "@/components/ui";
import { requireOwner } from "@/server/auth";
import { business, db } from "@/server/db";
import { MAX_PHONES } from "@/server/ops/call-settings";
import { softphoneEnabled } from "@/server/ops/softphone";
import { voiceEnabled } from "@/server/ops/voice";
import { parseSettings } from "@/server/settings";
import { toE164 } from "@/server/sms";
import { saveMissedCalls } from "../actions";
import { saveCalls, saveHold } from "./actions";

export const metadata = { title: "Calls" };
const hours = Array.from({ length: 25 }, (_, h) => h);
const hour = (h: number) => (h === 0 || h === 24 ? "midnight" : h === 12 ? "noon" : `${h % 12} ${h < 12 ? "a.m." : "p.m."}`);

export default async function CallSettings({ searchParams }: PageProps<"/settings/calls">) {
  const user = await requireOwner();
  const sp = await searchParams;
  const s = parseSettings((await business()).settings);
  const team = await db.user.findMany({ where: { businessId: user.businessId, active: true }, orderBy: [{ role: "asc" }, { createdAt: "asc" }] });
  const named = team.map((u) => ({ id: u.id, name: u.name || u.email.split("@")[0], phone: toE164(u.phone) }));
  const numbers = [...s.callNumbers, ...Array.from({ length: Math.min(2, 5 - s.callNumbers.length) }, () => ({ name: "", number: "" }))];
  const nobody = s.callBrowsers === "off" && !s.callNumbers.length && !named.some((u) => u.phone && s.callUserIds.includes(u.id));
  return (
    <>
      <DetailHeader back={{ href: "/settings", label: "Settings" }} title="Calls" sub="Who rings when someone calls the business number, and what callers hear." />
      <Saved when={!!sp.saved} />
      <div className="max-w-3xl space-y-4">
        {!softphoneEnabled() && <Notice tone="warn">Calls don’t run through the CRM yet, so nothing here has an effect. See the setup guide.</Notice>}
        {nobody && softphoneEnabled() && <Notice tone="warn">Nothing rings right now. Every call goes straight to {s.callNoAnswer === "assistant" && s.aiAnswers === "on" ? "the assistant" : "your message"}.</Notice>}
        <KeepForm key={JSON.stringify([s.callBrowsers, s.callUserIds, s.callNumbers, s.callRingSeconds, s.callFromHour, s.callToHour, s.callNoAnswer, s.callMessage, s.callOffice])} action={saveCalls} className="scroll-mt-24 space-y-4">
          <Card title="Who rings">
            <p className="text-sm text-ink-soft">Everyone chosen rings together, and the first to answer has the call. On their own phone people hear who’s calling and press 1 to take it, so voicemail never does.</p>
            <SwitchRow name="browsers" defaultChecked={s.callBrowsers === "on"} label="Phones turned on in the CRM" description="Anyone with the phone on in their browser." />
            <fieldset className="mt-2">
              <legend className="mb-1.5 text-sm font-semibold">Team members’ own phones</legend>
              <div className="flex flex-wrap gap-2">
                {named.map((u) => (
                  <label key={u.id} className={`${chip} ${u.phone ? "" : "cursor-not-allowed opacity-60"}`}>
                    <input type="checkbox" name="userIds" value={u.id} defaultChecked={!!u.phone && s.callUserIds.includes(u.id)} disabled={!u.phone} />
                    {u.name}<span className="whitespace-nowrap font-normal text-ink-soft tabular-nums">{u.phone ? prettyPhone(u.phone) : "no phone number"}</span>
                  </label>
                ))}
              </div>
              <p className="mt-1.5 text-xs text-ink-soft">The same switch is on each person’s <Link href="/settings/team" className="font-semibold text-blue-deep underline">Phone page</Link>, where their number is too.</p>
            </fieldset>
            <fieldset className="mt-4 space-y-2">
              <legend className="mb-1.5 text-sm font-semibold">Other phones</legend>
              {numbers.map((n, i) => (
                <div key={i} className="grid grid-cols-2 gap-2">
                  <Input name="numberName" defaultValue={n.name} maxLength={40} placeholder="Name" aria-label={`Other phone ${i + 1} name`} />
                  <Input name="number" type="tel" defaultValue={prettyPhone(n.number)} placeholder="Phone number" aria-label={`Other phone ${i + 1} number`} />
                </div>
              ))}
              <p className="text-xs text-ink-soft">Use phones people answer themselves. A phone system that picks up on its own can’t press 1. Up to {MAX_PHONES} phones ring at once.</p>
            </fieldset>
            <div className="mt-4 space-y-2">
              <InlineField>Ring for <input name="ringSeconds" type="number" min={10} max={45} defaultValue={s.callRingSeconds} className={numCls} /> seconds.</InlineField>
              <div className="text-sm">Ring people’s own phones from{" "}
                <select name="fromHour" aria-label="From" defaultValue={s.callFromHour} className={inlineCls}>{Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hour(h)}</option>)}</select>{" "}until{" "}
                <select name="toHour" aria-label="Until" defaultValue={s.callToHour} className={inlineCls}>{Array.from({ length: 24 }, (_, h) => <option key={h + 1} value={h + 1}>{hour(h + 1)}</option>)}</select>. CRM phones ring any time they’re on.
              </div>
            </div>
          </Card>
          <Card title="When nobody answers">
            <Choice name="noAnswer" value={s.callNoAnswer} options={[
              ["assistant", "The assistant answers", voiceEnabled() ? (s.aiAnswers === "on" ? "It books, answers questions and takes messages." : "It’s turned off in Phone assistant, so callers hear the message below.") : "It isn’t set up, so callers hear the message below."],
              ["message", "Play a message and hang up", "They get the missed-call text and you get a call-back task, if missed-call texts are on below."],
            ]} />
            <div className="mt-3"><Field label="Message"><Textarea name="message" rows={2} maxLength={300} defaultValue={s.callMessage} className="field-sizing-content" /></Field></div>
          </Card>
          <Card title="When someone asks the assistant for the office">
            <Choice name="office" value={s.callOffice} options={[
              ["ring", "Ring the phones above", "If nobody picks up, the assistant offers to take a message."],
              ["message", "Take a message", "It makes a call-back task and sends you a notice. Nobody’s phone rings."],
            ]} />
          </Card>
          <FormActions><Button>Save calls</Button></FormActions>
        </KeepForm>
        <Card title="Missed calls">
          <KeepForm action={saveMissedCalls} className="scroll-mt-24">
                <SwitchRow name="missedCallText" defaultChecked={s.missedCallText} label="Text back a caller nobody answered" description="“Sorry we missed your call! Reply here by text, or book at…”">
                  <InlineField>Between{" "}
                    <select name="missedCallFromHour" defaultValue={s.missedCallFromHour} aria-label="From" className={inlineCls}>{hours.slice(0, 24).map((h) => <option key={h} value={h}>{hour(h)}</option>)}</select> and
                    <select name="missedCallToHour" defaultValue={s.missedCallToHour} aria-label="To" className={inlineCls}>{hours.slice(1).map((h) => <option key={h} value={h}>{hour(h)}</option>)}</select></InlineField>
                  <p className="max-w-[70ch] text-xs text-ink-soft">Once per number per day, never to a number that texted STOP, and a “Call back” task lands on today. A call missed outside those hours gets its text when they start. Calls your phone’s voicemail picked up count as answered, so they get no text.</p>
                </SwitchRow>
            <FormActions><Button>Save missed calls</Button></FormActions>
          </KeepForm>
        </Card>
        <Card title="Hold music">
          <p className="mb-3 text-sm text-ink-soft">Callers hear this while they’re on hold or being transferred from the phone in the CRM. It starts over when it ends.</p>
          {s.holdMusicId && <audio controls preload="none" src={`/api/media/${s.holdMusicId}/hold`} className="mb-3 w-full" aria-label="Your hold music" />}
          <KeepForm key={s.holdMusicId} action={saveHold} className="space-y-3">
            <FilePicker name="file" accept="audio/mpeg,.mp3" label={s.holdMusicId ? "Choose another MP3" : "Choose an MP3"} hint="Up to 15 MB" />
            <div className="flex flex-wrap gap-2">
              <Button>Save hold music</Button>
              {s.holdMusicId && <Button variant="secondary" name="remove" value="1">Use the standard music</Button>}
            </div>
          </KeepForm>
        </Card>
      </div>
    </>
  );
}

function Choice({ name, value, options }: { name: string; value: string; options: [string, string, string][] }) {
  return (
    <div className="space-y-1">
      {options.map(([v, label, about]) => (
        <label key={v} className="flex min-h-11 cursor-pointer items-start gap-3 py-1.5">
          <input type="radio" name={name} value={v} defaultChecked={v === value} className="mt-1 size-4 shrink-0" />
          <span><span className="block font-semibold">{label}</span><span className="block text-sm text-ink-soft">{about}</span></span>
        </label>
      ))}
    </div>
  );
}
