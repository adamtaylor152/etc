// Settings › Phone assistant: the questions and answers the assistant may use on calls and in texts.
import Link from "next/link";
import { DetailHeader } from "@/components/detail-header";
import { AutomationForm } from "@/components/settings/automation-form";
import { KeepForm } from "@/components/keep-form";
import { rowToggle, Saved, SwitchRow } from "@/components/settings/fields";
import { Button, Card, Field, FormActions, Input, Notice, Tabs, Textarea } from "@/components/ui";
import { MAX_A, MAX_FACTS, MAX_Q } from "@/server/assistant-facts";
import { requireOwner } from "@/server/auth";
import { business } from "@/server/db";
import { voiceEnabled } from "@/server/ops/voice";
import { parseSettings, type AI_CAN } from "@/server/settings";
import { saveFacts, saveHow } from "./actions";

const CAN: [(typeof AI_CAN)[number], string][] = [["book", "Book work"], ["move", "Move visits"], ["redo", "Book free redos"], ["link", "Text people their page, to pay or see visits"], ["photos", "Text a link to send photos for a quote"], ["change", "Pause, change or cancel snow plans, and cancel visits"]];
export const metadata = { title: "Phone assistant" };

export default async function AssistantSettings({ searchParams }: PageProps<"/settings/assistant">) {
  await requireOwner();
  const sp = await searchParams;
  const s = parseSettings((await business()).settings), facts = s.assistantFacts;
  const answers = sp.tab === "answers";
  const rows = [...facts, ...Array.from({ length: Math.min(4, MAX_FACTS - facts.length) }, () => ({ q: "", a: "" }))];
  return (
    <>
      <DetailHeader back={{ href: "/settings", label: "Settings" }} title="Phone assistant" sub="How the assistant answers, and what it can tell callers and people who text. If an answer isn't here, it offers a call back instead of guessing." />
      <Tabs active={answers ? "Questions and answers" : "How it answers"} items={[{ href: "/settings/assistant", label: "How it answers" }, { href: "/settings/assistant?tab=answers", label: "Questions and answers", count: facts.length }]} />
      <Saved when={!!sp.saved} />
      <div className="max-w-3xl space-y-4">
        {!voiceEnabled() && <Notice tone="warn">The assistant isn’t set up yet, so nothing here has an effect. See the setup guide.</Notice>}
        {!answers && <>
        <Card title="How it answers">
          <KeepForm key={JSON.stringify([s.aiAnswers, s.aiGreetKnown, s.aiGreetNew, s.aiSnow, s.aiExtra, s.aiOff])} action={saveHow} className="scroll-mt-24 space-y-4">
            <SwitchRow name="on" defaultChecked={s.aiAnswers === "on"} label="The assistant answers calls" description={<>When nobody picks up, if that’s what <Link href="/settings/calls" className="font-semibold text-blue-deep underline">Calls</Link> says. Off: callers hear your message.</>} />
            <Field label="Greeting for a client we know" hint="After “Hi Jane.” and any snow news. Asking for the office is added at the end."><Textarea name="known" rows={3} maxLength={600} defaultValue={s.aiGreetKnown} className="field-sizing-content" /></Field>
            <Field label="Greeting for anyone else" hint="After “Hi, thanks for calling etc.”"><Textarea name="fresh" rows={2} maxLength={600} defaultValue={s.aiGreetNew} className="field-sizing-content" /></Field>
            <SwitchRow name="snow" defaultChecked={s.aiSnow === "on"} label="Mention snow on the way" description="The first snowy day this week, and a big storm after it." />
            <fieldset>
              <legend className="mb-1 text-sm font-semibold">It may</legend>
              {CAN.map(([k, label]) => <SwitchRow key={k} name="can" value={k} defaultChecked={!s.aiOff.includes(k)} label={label} />)}
              <p className="text-xs text-ink-soft">It can always answer questions, say when you’ll arrive and take a message. With one of these off it offers a call back instead.</p>
            </fieldset>
            <Field label="Anything else it should know or do" hint="Plain sentences, for calls and texts. It can’t promise anything the CRM won’t do."><Textarea name="extra" rows={3} maxLength={2000} defaultValue={s.aiExtra} placeholder="e.g. We’re closed December 24 to 26 except for snow." className="field-sizing-content" /></Field>
            <FormActions><Button>Save</Button></FormActions>
          </KeepForm>
        </Card>
          <AutomationForm title="Texts" keys={["textAssistant", "droppedBookingText"]} settings={s} back="/settings/assistant" />
        </>}
        {answers && (
        <Card title="Questions and answers">
          <p className="mb-4 text-sm text-ink-soft">Prices come from your price book, and visits and balances from each client, so leave those out. Anyone who calls can hear these.</p>
          <KeepForm key={JSON.stringify(facts)} action={saveFacts} className="space-y-2 scroll-mt-24">{/* saved: start again from what was saved */}
            {rows.map((f, i) => (
              <details key={i} open={!f.q && i === facts.length} className="group rounded-lg border border-line">
                <summary className="flex min-h-11 cursor-pointer list-none items-center gap-3 px-3 py-2 text-sm font-semibold hover:bg-tint">
                  <span className={`min-w-0 flex-1 ${f.q ? "" : "text-ink-soft"}`}>{f.q || "Add an answer"}</span><span className={rowToggle}><span className="group-open:hidden">{f.q ? "Edit" : "Open"}</span><span className="hidden group-open:inline">Close</span></span>
                </summary>
                <fieldset className="space-y-2 border-t border-line-soft p-3">
                <legend className="sr-only">Answer {i + 1}</legend>
                <Field label="Question"><Input name="q" defaultValue={f.q} maxLength={MAX_Q} placeholder="Add a question" /></Field>
                <Field label="Answer"><Textarea name="a" defaultValue={f.a} maxLength={MAX_A} rows={2} className="field-sizing-content" placeholder="What the assistant should say" /></Field>
                </fieldset>
              </details>
            ))}
            <p className="text-xs text-ink-soft">Clear both boxes to remove one. Save to get more empty rows. Up to {MAX_FACTS}.</p>
            <FormActions className="sticky bottom-0 z-10 max-sm:bottom-16 bg-white pb-3"><Button>Save answers</Button></FormActions>
          </KeepForm>
        </Card>
        )}
      </div>
    </>
  );
}
