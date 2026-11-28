// Settings › Custom fields: the owner's own fields on clients and properties (text, number, yes/no, one choice).
import { requireOwner } from "@/server/auth";
import { Archive, ChevronDown } from "lucide-react";
import { DetailHeader } from "@/components/detail-header";
import { Flash } from "@/components/flash";
import { ReorderList } from "@/components/reorder-list";
import { Saved, SwitchRow, primaryWhenOpen, rowToggle } from "@/components/settings/fields";
import { Badge, Button, Card, Empty, Field, Input, Textarea, inputCls, FormActions } from "@/components/ui";
import { FIELD_TYPES, fieldDefs, typeLabel, type FieldDef } from "@/server/custom-fields";
import { businessId } from "@/server/db";
import { fieldArchive, fieldCreate, fieldOrder, fieldUpdate } from "./actions";

export const metadata = { title: "Custom fields" };

const TARGETS = [
  { appliesTo: "CLIENT", title: "Client fields", none: "No client fields yet." },
  { appliesTo: "PROPERTY", title: "Property fields", none: "No property fields yet." },
] as const;
const crewHint = "Shown with the stop's notes on the crew's route. Don't use it for prices or anything about money.";
const choicesHint = "One per line";

function Badges({ d }: { d: FieldDef }) {
  return <><Badge>{typeLabel(d.type)}</Badge>{d.showCrew && <Badge tone="blue">Crew sees it</Badge>}</>;
}

function EditRow({ d, open }: { d: FieldDef; open: boolean }) {
  return (
    <details className="group" open={open}>
      <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 py-2 text-sm">
        <span className="reorder-n inline-block w-6 text-right font-medium tabular-nums text-ink-soft" />
        <span className="min-w-0 font-semibold [overflow-wrap:anywhere]">{d.name}</span>
        <Badges d={d} />
        <span className={`ml-auto ${rowToggle}`}><span className="group-open:hidden">Edit</span><span className="hidden group-open:inline">Close</span><ChevronDown className="size-4 transition-transform group-open:rotate-180" aria-hidden /></span>
      </summary>
      <div className="mb-3 space-y-3 rounded-lg bg-tint p-3 sm:p-4">
        <form action={fieldUpdate} className="space-y-3">
          <input type="hidden" name="id" value={d.id} />
          <Field label="Name"><Input name="name" required maxLength={60} defaultValue={d.name} /></Field>
          {d.type === "CHOICE" && <Field label="Choices" hint={`${choicesHint}. Anything already set to a choice you take off keeps it until someone changes it.`}><Textarea name="options" rows={4} defaultValue={d.options.join("\n")} /></Field>}
          <SwitchRow name="showCrew" defaultChecked={d.showCrew} label="Show to crew" description={crewHint} />
          <p className="text-xs text-ink-soft">{typeLabel(d.type)} field. The type can&apos;t change once a field is made.</p>
          <Button variant="secondary" className={primaryWhenOpen}>Save field</Button>
        </form>
        <form action={fieldArchive} className="border-t border-line pt-3">
          <input type="hidden" name="id" value={d.id} /><input type="hidden" name="archive" value="1" />
          <Button variant="danger"><Archive className="-ml-1 size-4" aria-hidden />Archive this field</Button>
          <span className="mt-1 block text-xs text-ink-soft">Hides it from forms and pages. What was filled in is kept, and comes back if you restore it.</span>
        </form>
      </div>
    </details>
  );
}

export default async function CustomFields({ searchParams }: PageProps<"/settings/fields">) {
  await requireOwner();
  const sp = await searchParams;
  const all = await fieldDefs(await businessId());
  const archived = all.filter((d) => d.archivedAt);
  return (
    <>
      <DetailHeader back={{ href: "/settings", label: "Settings" }} title="Custom fields" sub="Your own details to keep on each client or property, like a lockbox number or the best time to call. They show on the client's page and in the client export." />
      <Flash error={sp.error} />
      <Saved when={!!sp.saved}>{sp.saved === "archived" ? "Field archived. Restore it from the list below." : "Saved."}</Saved>
      <div className="grid items-start gap-5 lg:grid-cols-2">
        <div className="space-y-5">
          {TARGETS.map((t) => {
            const list = all.filter((d) => d.appliesTo === t.appliesTo && !d.archivedAt);
            return (
              <Card key={t.appliesTo} title={t.title}>
                {list.length === 0 ? <Empty>{t.none}</Empty> : (
                  <ReorderList action={fieldOrder} saves={[{ label: "Save order", scope: t.appliesTo }]}
                    items={list.map((d) => ({ id: d.id, node: <EditRow d={d} open={sp.open === d.id} /> }))} />
                )}
              </Card>
            );
          })}
          {archived.length > 0 && (
            <Card title="Archived">
              <ul className="-my-1 divide-y divide-line-soft">
                {archived.map((d) => (
                  <li key={d.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2 text-sm">
                    <span className="min-w-0 font-semibold text-ink-soft [overflow-wrap:anywhere]">{d.name}</span>
                    <Badge>{d.appliesTo === "CLIENT" ? "Client" : "Property"}</Badge>
                    <form action={fieldArchive} className="ml-auto">
                      <input type="hidden" name="id" value={d.id} /><input type="hidden" name="archive" value="0" />
                      <button className="min-h-10 rounded-lg px-2.5 text-sm font-semibold text-blue hover:text-blue-deep max-sm:min-h-11">Restore</button>
                    </form>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
        <Card title="New field">
          <form action={fieldCreate} className="group/new space-y-3">
            <Field label="Name"><Input name="name" required maxLength={60} placeholder="Lockbox number" /></Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="For"><select name="appliesTo" className={inputCls}><option value="CLIENT">Clients</option><option value="PROPERTY">Properties</option></select></Field>
              <Field label="Type"><select name="type" className={inputCls}>{FIELD_TYPES.map((x) => <option key={x.type} value={x.type}>{x.label}</option>)}</select></Field>
            </div>
            <div className="hidden group-has-[option[value=CHOICE]:checked]/new:block"><Field label="Choices" hint={choicesHint}><Textarea name="options" rows={3} placeholder={"Front\nBack\nSide"} /></Field></div>
            <SwitchRow name="showCrew" label="Show to crew" description={crewHint} />
            <FormActions><Button>Add field</Button></FormActions>
          </form>
        </Card>
      </div>
    </>
  );
}
