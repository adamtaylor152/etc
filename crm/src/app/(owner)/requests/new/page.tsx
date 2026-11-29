// New request by hand: client, property, what they want, optional on-site assessment.
import { requireOwner } from "@/server/auth";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ClientPick } from "@/components/client-pick";
import { DetailHeader } from "@/components/detail-header";
import { KeepForm } from "@/components/keep-form";
import { Button, Card, Field, Input, Textarea, inputCls, PeopleChips, FormActions } from "@/components/ui";
import { businessId, db } from "@/server/db";
import { draftFrom, draftLines } from "@/server/ops/softphone";
import { clientName } from "@/server/queries";
import { team } from "@/server/schedule";
import { requestCreate } from "../../work2-actions";

export const metadata = { title: "New request" };

export default async function NewRequest({ searchParams }: PageProps<"/requests/new">) {
  await requireOwner();
  const sp = await searchParams;
  const s = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : "");
  const bid = await businessId();
  // From a call's card: the booking the phone assistant had so far (ops/softphone.ts). The link carries only the call's id.
  const draft = s("call") ? draftFrom((await db.liveCall.findFirst({ where: { id: s("call"), businessId: bid }, select: { aiDraft: true } }))?.aiDraft) : null;
  if (!s("client")) return <ClientPick businessId={bid} base="/requests/new" keep={{ ...(s("date") ? { date: s("date") } : {}), ...(s("call") ? { call: s("call") } : {}) }} q={s("q")} title="New request" />;
  const client = await db.client.findFirst({ where: { id: s("client"), businessId: bid }, include: { properties: { where: { archivedAt: null } } } });
  if (!client) notFound();
  const [services, people] = await Promise.all([db.service.findMany({ where: { businessId: bid, active: true }, orderBy: { sortOrder: "asc" } }), team(bid)]);
  const heading = "font-display text-[0.95rem] font-semibold";
  const tick = "flex min-h-9 items-center gap-2 text-sm";
  return (
    <>
      <DetailHeader back={{ href: `/clients/${client.id}`, label: clientName(client) }} title="New request" sub={<>For <Link href={`/clients/${client.id}`} className="font-semibold text-blue hover:text-blue-deep">{clientName(client)}</Link> · <Link href="/requests/new" className="font-semibold text-blue hover:text-blue-deep">Change client</Link></>} />
      <KeepForm action={requestCreate} className="max-w-2xl">
        <input type="hidden" name="clientId" value={client.id} />
        <Card className="space-y-5">
          <section className="space-y-3">
            <h2 className={heading}>What they want</h2>
            {client.properties.length > 0 && <Field label="Property"><select name="propertyId" className={inputCls}>{client.properties.map((p) => <option key={p.id} value={p.id}>{p.formatted}</option>)}</select></Field>}
            <Field label="Request title"><Input name="title" required defaultValue={draft?.services?.join(", ") ?? ""} placeholder="e.g. Eavestrough cleaning, fall cleanup" /></Field>
            <fieldset>
              <legend className="mb-1 text-sm font-semibold">Services they asked about</legend>
              <div className="grid gap-x-5 sm:grid-cols-2">{services.filter((sv) => !sv.isAddon).map((sv) => <label key={sv.id} className={tick}><input type="checkbox" name="service" value={sv.bookingLabel ?? sv.name} defaultChecked={!!draft?.services?.some((x) => x === sv.bookingLabel || x === sv.name)} className="size-4 shrink-0" />{sv.name}</label>)}</div>
            </fieldset>
            <Field label="Details"><Textarea name="details" rows={draft ? 8 : 4} defaultValue={draft ? `From a call with the phone assistant:\n${draftLines(draft).join("\n")}` : ""} placeholder="What they told you, size of the job, timing…" /></Field>
          </section>
          <fieldset className="space-y-3 border-t border-line-soft pt-5">
            <legend className={`${heading} float-left mb-1 w-full`}>On-site assessment</legend>
            <label className={`${tick} clear-both`}><input type="checkbox" name="assessment" className="size-4 shrink-0" defaultChecked={!!s("date")} />Book a visit to look at the job first</label>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Date"><Input name="assessDate" type="date" defaultValue={s("date")} /></Field>
              <Field label="Time"><Input name="assessTime" type="time" defaultValue="09:00" /></Field>
            </div>
            {people.length > 0 && <PeopleChips people={people} legend="Who goes" />}
          </fieldset>
          <FormActions cancel={`/clients/${client.id}`}><Button>Save request</Button></FormActions>
        </Card>
      </KeepForm>
    </>
  );
}
