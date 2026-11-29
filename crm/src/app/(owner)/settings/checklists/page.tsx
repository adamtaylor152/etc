// Settings → Checklists: templates that visits fill in on the field view.
import { requireOwner } from "@/server/auth";
import { ChecklistEditor } from "@/components/checklist-editor";
import { DetailHeader } from "@/components/detail-header";
import { ChevronDown, Plus } from "lucide-react";
import { Flash } from "@/components/flash";
import { Saved, rowToggle } from "@/components/settings/fields";
import { Badge, btn, Card } from "@/components/ui";
import { businessId, db } from "@/server/db";
import { seedStarters, type ChecklistItem } from "@/server/ops/checklists";
import { checklistSave } from "../../checklist-actions";

export const metadata = { title: "Checklists" };

export default async function Checklists({ searchParams }: PageProps<"/settings/checklists">) {
  await requireOwner();
  const sp = await searchParams;
  const bid = await businessId();
  await seedStarters(bid); // first visit: two starter templates to edit
  const [templates, services] = await Promise.all([
    db.checklistTemplate.findMany({ where: { businessId: bid }, orderBy: { createdAt: "asc" } }),
    db.service.findMany({ where: { businessId: bid, active: true }, orderBy: { sortOrder: "asc" } }),
  ]);
  const count = (items: unknown) => { const n = (items as ChecklistItem[]).length; return `${n} item${n === 1 ? "" : "s"}`; };
  return (
    <>
      <DetailHeader back={{ href: "/settings", label: "Settings" }} title="Checklists" sub="Each visit on a job with a checklist gets its own copy. Required items must be done before the visit can be marked Done." />
      <Flash error={sp.error} />
      <Saved when={!!sp.saved} />
      <div className="max-w-4xl space-y-5">
        {templates.map((t) => (
          <details key={t.id} className="group rounded-xl border border-line bg-white px-4 shadow-card sm:px-5">
            <summary className="flex min-h-14 list-none items-center gap-3 py-2.5">
              <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1"><span className="font-semibold">{t.name}</span>{!t.active && <Badge>Not active</Badge>}<span className="text-sm tabular-nums text-ink-soft">{count(t.items)}</span></span>
              <span className={rowToggle}><span className="group-open:hidden">Edit</span><span className="hidden group-open:inline">Close</span><ChevronDown className="size-4 transition-transform group-open:rotate-180" aria-hidden /></span>
            </summary>
            <div className="pb-5 pt-1"><ChecklistEditor action={checklistSave} services={services} t={{ id: t.id, name: t.name, items: t.items as ChecklistItem[], active: t.active, serviceIds: services.filter((s) => s.checklistTemplateId === t.id).map((s) => s.id) }} /></div>
          </details>
        ))}
        {/* Keyed on the count, so it closes once the new one is in the list. */}
        <details key={templates.length} open={!templates.length} className="group">
          <summary className={btn("secondary", "list-none")}><Plus className="-ml-1 size-4 group-open:hidden" aria-hidden /><span className="group-open:hidden">New checklist</span><span className="hidden group-open:inline">Close</span></summary>
          <Card title="New checklist" className="mt-3"><ChecklistEditor action={checklistSave} services={services} /></Card>
        </details>
      </div>
    </>
  );
}
