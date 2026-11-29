// Settings › Quotes: follow-ups and templates.
import { requireOwner } from "@/server/auth";
import Link from "next/link";
import { ConfirmButton } from "@/components/confirm-button";
import { AutomationForm } from "@/components/settings/automation-form";
import { SettingsBody } from "@/components/settings/page";
import { btn, Button, Card, Empty, Input } from "@/components/ui";
import { business, businessId, db } from "@/server/db";
import { parseSettings } from "@/server/settings";
import { quoteTemplateDelete, quoteTemplateRename } from "../actions";

export const metadata = { title: "Quote settings" };

export default async function QuoteSettings({ searchParams }: PageProps<"/settings/quotes">) {
  await requireOwner();
  const sp = await searchParams;
  const settings = parseSettings((await business()).settings);
  const templates = await db.quoteTemplate.findMany({ where: { businessId: await businessId() }, orderBy: { name: "asc" } });
  return (
    <SettingsBody title="Quotes" sub="What happens when a quote isn’t answered, and templates that fill a new one with your usual line items." sp={sp}>
      <AutomationForm title="Follow-ups" keys={["quoteFollowUp", "quoteFollowUp2"]} settings={settings} back="/settings/quotes" />
      <Card title="Templates">
              {templates.length > 0 ? (
                <ul className="mt-2 divide-y divide-line-soft">
                  {templates.map((t) => (
                    <li key={t.id} className="flex flex-wrap items-center gap-2 py-2.5">
                      <form action={quoteTemplateRename} className="flex min-w-0 flex-1 basis-64 gap-2"><input type="hidden" name="id" value={t.id} /><Input name="name" defaultValue={t.name} required maxLength={80} aria-label="Template name" /><Button variant="secondary">Rename</Button></form>
                      <form action={quoteTemplateDelete}><input type="hidden" name="id" value={t.id} /><ConfirmButton message={`Delete the template “${t.name}”? Quotes already made from it are not affected.`} className={btn("danger")} aria-label={`Delete the template ${t.name}`}>Delete</ConfirmButton></form>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="mt-3"><Empty action={<Link href="/quotes" className={btn("secondary")}>Go to quotes</Link>}>No templates yet. Open any quote and choose “Save as template”.</Empty></div>
              )}
              {templates.length > 0 && <p className="mt-3 text-xs text-ink-soft">Open any quote and choose “Save as template”; pick the template when you start a new quote.</p>}
      </Card>
    </SettingsBody>
  );
}
