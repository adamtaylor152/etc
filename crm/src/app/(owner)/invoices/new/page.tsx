// New invoice: pick a client, then bill their unbilled work in one click, or build a custom invoice.
import { requireOwner } from "@/server/auth";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Amount } from "@/components/billing/money";
import { ClientPick } from "@/components/client-pick";
import { DetailHeader } from "@/components/detail-header";
import { Flash } from "@/components/flash";
import { LineItems } from "@/components/line-items";
import { KeepForm } from "@/components/keep-form";
import { Button, Card, Field, Input, figure, inputCls, FormActions } from "@/components/ui";
import { businessId, db } from "@/server/db";
import { cad } from "@/server/money";
import { clientName } from "@/server/queries";
import { invoiceCreate } from "../../billing-actions";
import { invoiceCustom } from "../../work2-actions";

export const metadata = { title: "New invoice" };

export default async function NewInvoice({ searchParams }: PageProps<"/invoices/new">) {
  await requireOwner();
  const sp = await searchParams;
  const s = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : "");
  const bid = await businessId();
  if (!s("client")) return <ClientPick businessId={bid} base="/invoices/new" q={s("q")} title="New invoice" />;
  const client = await db.client.findFirst({ where: { id: s("client"), businessId: bid }, include: { properties: { where: { archivedAt: null } }, jobs: { where: { closedAt: null }, orderBy: { number: "desc" } } } });
  if (!client) notFound();
  const [charges, services] = await Promise.all([
    db.visitCharge.findMany({ where: { businessId: bid, invoiceLineItemId: null, visit: { job: { clientId: client.id } } }, include: { visit: { include: { job: true } } } }),
    db.service.findMany({ where: { businessId: bid, active: true }, orderBy: { sortOrder: "asc" } }),
  ]);
  const byJob = new Map<string, { number: number; title: string; cents: number; n: number }>();
  for (const c of charges) {
    const cur = byJob.get(c.visit.jobId) ?? { number: c.visit.job.number, title: c.visit.job.title, cents: 0, n: 0 };
    cur.cents += c.totalCents; cur.n++;
    byJob.set(c.visit.jobId, cur);
  }
  const ready = byJob.size > 0;
  return (
    <>
      <DetailHeader back={{ href: `/clients/${client.id}`, label: clientName(client) }} title="New invoice" sub={<>For <Link href={`/clients/${client.id}`} className="font-semibold text-blue hover:text-blue-deep">{clientName(client)}</Link> · <Link href="/invoices/new" className="font-semibold text-blue hover:text-blue-deep">Change client</Link></>} />
      <div>
        <Flash error={s("error")} />
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] [&>*]:min-w-0">
          <Card title="Work that’s ready to bill">
            {ready ? (
              <>
                <ul className="divide-y divide-line-soft text-sm">
                  {[...byJob.entries()].map(([id, j]) => (
                    <li key={id} className="flex items-baseline justify-between gap-3 py-2.5 first:pt-0">
                      <span className="min-w-0"><Link href={`/jobs/${id}`} className="font-semibold text-blue hover:text-blue-deep">Job #{j.number} {j.title}</Link><span className="block text-xs tabular-nums text-ink-soft">{figure(j.n)} charge{j.n === 1 ? "" : "s"}</span></span>
                      <Amount cents={j.cents} className="font-medium" />
                    </li>
                  ))}
                </ul>
                <form action={invoiceCreate} className="mt-1 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
                  <input type="hidden" name="clientId" value={client.id} />
                  <span className="text-xs text-ink-soft">Creates a draft with every unbilled charge. Nothing is sent yet.</span>
                  <Button>Create invoice for {cad(charges.reduce((n, c) => n + c.totalCents, 0))}</Button>
                </form>
              </>
            ) : <p className="text-sm text-ink-soft">Nothing unbilled. Completed visits add charges here automatically.</p>}
          </Card>
          <Card title="Custom invoice">
            <KeepForm action={invoiceCustom} className="space-y-4">
              <input type="hidden" name="clientId" value={client.id} />
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Subject"><Input name="subject" placeholder="e.g. Fall cleanup" /></Field>
                <Field label="For job (optional)">
                  <select name="jobId" className={inputCls}><option value="">No job</option>{client.jobs.map((j) => <option key={j.id} value={j.id}>Job #{j.number} {j.title}</option>)}</select>
                </Field>
              </div>
              {client.properties.length > 1 && <Field label="Property"><select name="propertyId" className={inputCls}>{client.properties.map((p) => <option key={p.id} value={p.id}>{p.formatted}</option>)}</select></Field>}
              <LineItems services={services.map((sv) => ({ id: sv.id, name: sv.name, description: sv.description, unitPriceCents: sv.unitPriceCents }))} />
              <FormActions cancel={`/clients/${client.id}`} note="Saves as a draft. Send it, text it, or collect payment from the invoice page."><Button variant={ready ? "secondary" : "primary"}>Save draft invoice</Button></FormActions>
            </KeepForm>
          </Card>
        </div>
      </div>
    </>
  );
}
