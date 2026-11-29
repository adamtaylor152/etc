// Settings › Phone assistant: the questions and answers the assistant may use on calls and in texts.
import { DetailHeader } from "@/components/detail-header";
import { KeepForm } from "@/components/keep-form";
import { Saved } from "@/components/settings/fields";
import { Button, Card, Field, FormActions, Input, Textarea } from "@/components/ui";
import { MAX_A, MAX_FACTS, MAX_Q } from "@/server/assistant-facts";
import { requireOwner } from "@/server/auth";
import { business } from "@/server/db";
import { parseSettings } from "@/server/settings";
import { saveFacts, saveHold } from "./actions";

export const metadata = { title: "Phone assistant" };

export default async function AssistantSettings({ searchParams }: PageProps<"/settings/assistant">) {
  await requireOwner();
  const sp = await searchParams;
  const { assistantFacts: facts, holdMusicId } = parseSettings((await business()).settings);
  const rows = [...facts, ...Array.from({ length: Math.min(4, MAX_FACTS - facts.length) }, () => ({ q: "", a: "" }))];
  return (
    <>
      <DetailHeader back={{ href: "/settings", label: "Settings" }} title="Phone assistant" sub="Hold music, and what the assistant can tell callers and people who text. If an answer isn't here, it offers a call back instead of guessing." />
      <Saved when={!!sp.saved} />
      <div className="max-w-3xl space-y-4">
        <Card title="Hold music">
          <p className="mb-3 text-sm text-ink-soft">Callers hear this while they’re on hold or being transferred from the phone in the CRM. It starts over when it ends.</p>
          {holdMusicId && <audio controls preload="none" src={`/api/media/${holdMusicId}/hold`} className="mb-3 w-full" aria-label="Your hold music" />}
          <KeepForm key={holdMusicId} action={saveHold} className="space-y-3">
            <Field label={holdMusicId ? "Replace it" : "Upload an MP3"} hint="MP3, up to 15 MB"><Input type="file" name="file" accept="audio/mpeg,.mp3" /></Field>
            <div className="flex flex-wrap gap-2">
              <Button>Save hold music</Button>
              {holdMusicId && <Button variant="secondary" name="remove" value="1">Use the standard music</Button>}
            </div>
          </KeepForm>
        </Card>
        <Card title="Questions and answers">
          <p className="mb-4 text-sm text-ink-soft">Prices come from your price book, and visits and balances from each client, so leave those out. Anyone who calls can hear these.</p>
          <KeepForm key={JSON.stringify(facts)} action={saveFacts} className="space-y-4 scroll-mt-24">{/* saved: start again from what was saved */}
            {rows.map((f, i) => (
              <fieldset key={i} className="space-y-2 border-t border-line-soft pt-4 first:border-t-0 first:pt-0">
                <legend className="sr-only">Answer {i + 1}</legend>
                <Field label="Question"><Input name="q" defaultValue={f.q} maxLength={MAX_Q} placeholder="Add a question" /></Field>
                <Field label="Answer"><Textarea name="a" defaultValue={f.a} maxLength={MAX_A} rows={2} className="field-sizing-content" placeholder="What the assistant should say" /></Field>
              </fieldset>
            ))}
            <p className="text-xs text-ink-soft">Clear both boxes to remove one. Save to get more empty rows. Up to {MAX_FACTS}.</p>
            <FormActions><Button>Save answers</Button></FormActions>
          </KeepForm>
        </Card>
      </div>
    </>
  );
}
