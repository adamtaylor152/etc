import { Saved } from "@/components/settings/fields";
import { KeepForm } from "@/components/keep-form";
import { requireOwner } from "@/server/auth";
import { jobRequireSignature } from "../../signature-actions";
import { jobChecklistSet } from "../../checklist-actions";
import { JobCosting } from "@/components/job-costing";
import { JobMessages } from "@/components/job-messages";
import { team } from "@/server/schedule";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Flash } from "@/components/flash";
import { Gallery } from "@/components/gallery";
import { PhotoUploader } from "@/components/photo-uploader";
import { INVOICE_LABEL, JobBadge, VisitBadge } from "@/components/status";
import { RecordPanel } from "@/components/record-panel";
import { Badge, Button, ButtonLink, Card, Dl, Empty, Field, Input, btn, figure, inputCls, PeopleChips, Notice } from "@/components/ui";
import { DetailHeader } from "@/components/detail-header";
import { Menu, type MenuItem } from "@/components/menu";
import { ConfirmButton } from "@/components/confirm-button";
import { Archive, Copy, Lock, Pencil, RotateCcw, Trash2 } from "lucide-react";
import { invoiceView } from "@/server/billing/invoice";
import { dateOnly, prettyDate, todayLocal } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { cad } from "@/server/money";
import { clientName, jobsWithStatus } from "@/server/queries";
import { visitStatus } from "@/server/status/job";
import { invoiceCreate, invoiceSend } from "../../billing-actions";
import { RepeatFields } from "@/components/repeat-fields";
import { PLAN_MODE, PlanBillingFields } from "@/components/plan-billing-fields";
import { instalmentKey, instalmentSchedule, planBillingLocked } from "@/server/billing/instalments";
import { describeRule, fromRRule } from "@/server/recurrence";
import { carsOn, MAX_CARS } from "@/server/billing/charges";
import { carsPrice, currentCharge } from "@/server/ops/drive-size";
import { jobClose, planPause, planUpdate, visitAdd, visitDelete, visitSchedule, visitTransition } from "../../work-actions";
import { recurringInvoicing, recurringPause, recurringUpdate } from "../../recurring-actions";
import { RecurringBillingFields } from "@/components/recurring-billing-fields";
import { WindowChips } from "@/components/window-chips";
import { getSettings } from "@/server/settings";
import { DepthTierFields } from "@/components/depth-tier-fields";
import { describeTiers, parseTiers } from "@/server/snow/tiers";
import { OPEN_VISIT, SKIP_LABEL } from "@/server/status/visit";

const hm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
const SKIP = (["ALREADY_CLEARED", "BLOCKED_BY_CAR", "NO_ACCESS", "CLIENT_CANCELLED", "WEATHER", "OTHER"] as const).map((k) => [k, SKIP_LABEL[k]] as const);

export async function generateMetadata({ params }: PageProps<"/jobs/[id]">) {
  await requireOwner();
  const j = await db.job.findFirst({ where: { id: (await params).id, businessId: await businessId() }, select: { number: true, title: true } });
  return { title: j ? `Job #${j.number} · ${j.title}` : "Job" };
}

export default async function JobPage({ params, searchParams }: PageProps<"/jobs/[id]">) {
  await requireOwner();
  const { id } = await params;
  const sp = await searchParams;
  const bid = await businessId();
  const [row] = await jobsWithStatus({ id, businessId: bid });
  if (!row) notFound();
  const job = await db.job.findUniqueOrThrow({
    where: { id },
    include: {
      lineItems: { orderBy: { sortOrder: "asc" } }, season: true, request: true, client: true, property: { include: { community: true } },
      visits: { orderBy: [{ scheduledDate: { sort: "desc", nulls: "first" } }, { createdAt: "desc" }], include: { charges: true, snowEvent: true, extras: true } },
      invoices: { orderBy: { number: "desc" } },
    },
  });
  const [photos] = await Promise.all([
    // Photos the client sent with their request show up on the job too.
    db.attachment.findMany({
      where: { businessId: bid, deletedAt: null, OR: [{ jobId: id }, ...(job.requestId ? [{ requestId: job.requestId }] : [])] },
      orderBy: { createdAt: "desc" }, take: 60,
    }),
  ]);
  const today = todayLocal();
  // No day yet first, then what's coming, soonest first, then what's done, newest first.
  const rank = (v: (typeof job.visits)[number]) => !v.scheduledDate ? 0 : OPEN_VISIT.includes(v.state) ? 1 : 2;
  job.visits.sort((a, b) => rank(a) - rank(b) || (rank(a) === 1 ? +a.scheduledDate! - +b.scheduledDate! : 0)); // the rest keep the order they came in
  const checklists = await db.checklistTemplate.findMany({ where: { businessId: bid, active: true }, orderBy: { name: "asc" } });
  const here = `/jobs/${id}`;
  const plan = job.kind === "SNOW_PLAN";
  const people = await team(bid);
  const rule = job.rrule ? fromRRule(job.rrule) : null;
  const fixedMonthly = job.kind === "RECURRING" && job.billingType === "FIXED_PRICE";
  const closed = !!job.closedAt;
  const drafts = Number(/^drafts-(\d+)$/.exec(String(sp.done ?? ""))?.[1] ?? 0); // just reopened (jobClose)
  const charges = job.visits.flatMap((v) => v.charges.map((c) => ({ ...c, date: dateOnly(v.scheduledDate) })));
  const unbilled = charges.filter((c) => !c.invoiceLineItemId);
  // Snow plan billing: same lock rule as updatePlan; seasonal plans show their instalment schedule against the invoices made so far.
  const mode = job.snowBillingMode ?? "PER_PUSH";
  const tiers = parseTiers(job.depthTiers);
  const carsCents = await carsPrice(db, job.businessId);
  const invoiceWord = (i: (typeof job.invoices)[number]) => INVOICE_LABEL[invoiceView({ ...i, dueOn: dateOnly(i.dueOn) }, today)]; // the same word the invoice itself carries
  const instalmentInvoices = job.invoices.filter((i) => i.instalmentKey);
  const billingLocked = planBillingLocked({ visitCharges: charges.length, instalmentInvoices: instalmentInvoices.length });
  const instalments = plan && mode === "SEASONAL" && job.seasonalPriceCents && job.seasonalInstalments && job.seasonalFirstDueOn
    ? instalmentSchedule(job.seasonalPriceCents, job.seasonalInstalments, dateOnly(job.seasonalFirstDueOn)!).map((i) => ({ ...i, invoice: instalmentInvoices.find((x) => x.instalmentKey === instalmentKey(job.id, i.n)) }))
    : [];
  const paidCents = instalmentInvoices.filter((i) => i.status !== "VOID").reduce((a, i) => a + i.amountPaidCents, 0);

  const KIND = job.kind === "SNOW_PLAN" ? "Every-snowfall plan" : job.kind === "RECURRING" ? "Recurring job" : "One-off job";
  const unbilledCents = unbilled.reduce((a, c) => a + c.totalCents, 0);
  const billPrice = job.billingType === "FIXED_PRICE" && !fixedMonthly && !job.invoices.some((i) => i.status !== "VOID");
  const billed = job.invoices.filter((i) => i.status !== "VOID" && i.kind !== "DEPOSIT");
  const canInvoice = unbilled.length > 0 || billPrice;
  // One primary action per view: invoice what is owed; otherwise open the next visit; otherwise book one.
  const nextVisit = job.visits.filter((v) => v.scheduledDate && ["SCHEDULED", "EN_ROUTE", "IN_PROGRESS"].includes(v.state)).sort((a, b) => +a.scheduledDate! - +b.scheduledDate!)[0];
  const started = unbilled.length > 0 || job.visits.some((v) => v.state === "COMPLETED");
  const openVisits = job.visits.some((v) => OPEN_VISIT.includes(v.state));
  const undated = plan ? undefined : job.visits.find((v) => !v.scheduledDate && v.state === "SCHEDULED" && !v.snowEventId && !v.isRedo); // book this one before adding another
  const redoOpen = job.visits.some((v) => v.isRedo && OPEN_VISIT.includes(v.state)); // an unhappy client first, then the bill
  const primary = canInvoice && !redoOpen && (started || !openVisits && job.visits.length > 0) ? "invoice" : nextVisit ? "visit" : !closed && !plan ? "add" : null;
  const small = "sm:min-h-9! px-3!"; // compact on a desktop row, the full 44px on a phone
  const check = "flex min-h-10 items-center gap-2 text-sm font-semibold max-sm:min-h-11";

  const close = { action: jobClose, fields: { id: job.id, back: here, closed: closed ? "0" : "1" } };
  const menu: MenuItem[] = [
    ...(plan ? [] : [{ label: "Create similar job", href: `/jobs/new?client=${job.clientId}&from=${job.id}`, icon: <Copy className="size-4 text-ink-soft" aria-hidden /> }, { divider: true as const }]),
    closed ? { label: "Reopen job", icon: <RotateCcw className="size-4 text-ink-soft" aria-hidden />, ...close,
        ...(plan && mode === "SEASONAL" ? { confirm: "Reopen this plan? Instalments that came due while it was ended are made as draft invoices and nothing is emailed: check them and send them yourself." } : {}) }
      : { label: plan ? "End plan" : "Close job", icon: <Archive className="size-4" aria-hidden />, danger: true, ...close,
        confirm: `${plan ? "End this plan" : "Close this job"}? Visits still to do are cancelled${job.kind === "RECURRING" && job.billingType === "FIXED_PRICE" ? ", and nothing more is invoiced: if this month isn’t invoiced yet, do that first" : ""}${billPrice ? ". Its price hasn’t been invoiced: a closed job is left out of the billing run" : ""}. Reopening brings the coming ones back.` },
  ];

  return (
    <>
      <DetailHeader
        back={{ href: "/jobs", label: "Jobs" }}
        kind={<span className="tabular-nums">{KIND} #{job.number}</span>}
        status={<JobBadge s={row.status} />}
        title={job.kind === "SNOW_PLAN" ? job.property.formatted.replace(/, Calgary.*$/, "") : job.title}
        sub={<><Link className="font-semibold text-blue hover:text-blue-deep" href={`/clients/${job.clientId}`}>{clientName(row.client)}</Link> · {job.kind === "SNOW_PLAN" ? job.title : job.property.formatted}{job.property.community && ` · ${job.property.community.name}`}</>}
        actions={<>
          {canInvoice && (
            <form action={invoiceCreate}>
              <input type="hidden" name="clientId" value={job.clientId} /><input type="hidden" name="jobId" value={job.id} /><input type="hidden" name="back" value={here} />
              {billPrice && <input type="hidden" name="fixed" value="1" />}
              <Button variant={primary === "invoice" ? "primary" : "secondary"}>Create invoice</Button>
            </form>
          )}
          {primary === "visit" && <ButtonLink href={`/visits/${nextVisit.id}`} variant="primary">Open next visit</ButtonLink>}
          <ButtonLink href={`${here}/edit`}><Pencil className="size-4" aria-hidden />Edit</ButtonLink>
          <Menu label="More" icon="dots" items={menu} />
        </>}
      />
      <Flash error={sp.error} />
      <Saved when={!!sp.saved} />
      {job.sizeHoldAt && !closed && <Notice tone="warn">Off the route: a new driveway price is waiting on {(job.pendingPrice as { quote?: boolean } | null)?.quote ? "your quote" : "the client’s OK"}. <Link href="/snow/sizes" className="underline underline-offset-2">Open Size check</Link></Notice>}
      {sp.made && <Notice tone="good">Job #{job.number} made from the quote.</Notice>}
      {drafts > 0 && <Notice tone="warn">Plan reopened. {drafts === 1 ? "1 instalment that came due while it was ended is now a draft invoice" : `${drafts} instalments that came due while it was ended are now draft invoices`}. Nothing was sent: check {drafts === 1 ? "it" : "them"} below and send {drafts === 1 ? "it" : "them"} yourself.</Notice>}
      {sp.sent && <Notice tone="good">Invoice on its way by email.</Notice>}
      {sp.done === "email" && <Notice tone="good">Email on its way to {job.client.email}.</Notice>}
      {sp.done === "text" && <Notice tone="good">Link on its way by text to {job.client.phone}.</Notice>}
      {sp.spent && <Notice tone="good">Expense added.</Notice>}
      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
        {/* Left: the work, and what it has earned. */}
        <div className="min-w-0 space-y-5">
          <Card title="Visits" actions={job.visits.length > 0 && <span className="text-xs font-medium tabular-nums text-ink-soft">{figure(job.visits.length)} visit{job.visits.length === 1 ? "" : "s"}</span>}>
            {!closed && (
              <form key={undated?.id ?? "add"} action={undated ? visitSchedule : visitAdd} className="mb-3 rounded-lg bg-tint p-3">
                {undated ? <input type="hidden" name="id" value={undated.id} /> : <input type="hidden" name="jobId" value={job.id} />}<input type="hidden" name="back" value={here} />
                <div className="flex items-end gap-2">
                  <div className="min-w-0 flex-1 sm:max-w-56"><Field label={undated ? "Book the visit on" : "Add a visit on"}><Input type="date" name="date" required={!!undated} /></Field></div>
                  <Button variant={primary === "add" ? "primary" : "secondary"}>{undated ? "Book visit" : "Add visit"}</Button>
                </div>
                <p className="mt-1.5 text-xs text-ink-soft">{undated ? "This job’s visit has no day yet. Pick one here; more visits can be added after." : "Leave the date blank to add it without a day yet."}</p>
              </form>
            )}
            {job.visits.length ? (
              <ul className="-my-1 divide-y divide-line-soft">
                {job.visits.map((v) => {
                  const s = visitStatus({ state: v.state, scheduledDate: dateOnly(v.scheduledDate) }, today);
                  const open = v.state === "SCHEDULED", working = OPEN_VISIT.includes(v.state);
                  const facts = [
                    v.isRedo && "Redo (no charge)",
                    v.snowEvent && `${v.snowEvent.name}${v.pushNumber ? `, push ${v.pushNumber}` : ""}${v.isReturn ? ", return visit" : ""}`,
                    v.lineOverrides != null && "own price",
                    v.state === "SKIPPED" && v.skipNote,
                    v.extras.length > 0 && `+ ${v.extras.map((e) => e.name + (e.quantity > 1 ? ` × ${e.quantity}` : "")).join(", ")}`,
                  ].filter(Boolean);
                  return (
                    <li key={v.id} className="py-3 text-sm">
                      <div className="flex items-baseline justify-between gap-3">
                        <Link href={`/visits/${v.id}`} className="tap group min-w-0 rounded-md">
                          <span className="font-semibold tabular-nums group-hover:text-blue-deep">{v.scheduledDate ? prettyDate(dateOnly(v.scheduledDate)) : "Not scheduled"}</span>
                          {facts.length > 0 && <span className="block text-ink-soft">{facts.join(" · ")}</span>}
                        </Link>
                        <span className="flex shrink-0 items-center gap-1">
                          <VisitBadge s={s} />
                          {open && (
                            <form action={visitDelete}>
                              <input type="hidden" name="id" value={v.id} /><input type="hidden" name="back" value={here} />
                              <ConfirmButton message="Delete this visit? It comes off the schedule and isn’t added again." className="-my-1.5 inline-flex size-9 max-sm:size-11 items-center justify-center rounded-lg text-ink-soft hover:bg-red-50 hover:text-red-700" aria-label="Delete visit" title="Delete visit"><Trash2 className="size-4" aria-hidden /></ConfirmButton>
                            </form>
                          )}
                        </span>
                      </div>
                      {working && (!open || v.snowEventId && plan) && (
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <form action={visitTransition}>
                            <input type="hidden" name="id" value={v.id} /><input type="hidden" name="to" value="COMPLETED" /><input type="hidden" name="back" value={here} />
                            <button className={btn("primary", small)}>Mark done</button>
                          </form>
                        </div>
                      )}
                      {open && (!v.snowEventId || !plan) && (
                        <div className="relative mt-2 flex flex-wrap items-center gap-2">
                          <form action={visitTransition}>
                            <input type="hidden" name="id" value={v.id} /><input type="hidden" name="to" value="COMPLETED" /><input type="hidden" name="back" value={here} />
                            <button className={btn("primary", small)}>Mark done</button>
                          </form>
                          {!v.snowEventId && v.id !== undated?.id && (
                            <form action={visitSchedule} className="flex items-center gap-2">
                              <input type="hidden" name="id" value={v.id} /><input type="hidden" name="back" value={here} />
                              <label className="flex items-center gap-2 text-xs font-medium text-ink-soft">Move to
                                <input type="date" name="date" defaultValue={dateOnly(v.scheduledDate) ?? ""} className={`${inputCls} w-auto! text-navy tabular-nums sm:min-h-9! sm:py-1!`} />
                              </label>
                              <button className={btn("secondary", small)}>Move</button>
                            </form>
                          )}
                          {!plan && (
                            <details>
                              <summary className={`list-none ${btn("secondary", small)}`}>Skip</summary>
                              <form action={visitTransition} className="absolute left-0 top-full z-10 mt-1 w-64 max-w-full space-y-2 rounded-xl border border-line bg-white p-3 shadow-lift">
                                <input type="hidden" name="id" value={v.id} /><input type="hidden" name="to" value="SKIPPED" /><input type="hidden" name="back" value={here} />
                                <select name="skipReason" className={inputCls} aria-label="Reason">{SKIP.filter(([k]) => k !== "ALREADY_CLEARED" || plan || !!v.snowEventId).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
                                <input name="skipNote" placeholder="Note (optional)" aria-label="Note (optional)" maxLength={500} className={inputCls} />
                                <button className={btn("secondary", "w-full")}>Skip this visit</button>
                              </form>
                            </details>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            ) : <Empty>{plan ? "Visits appear here when a storm starts." : closed ? "No visits on this job." : "No visits yet. Pick a day above and add the first one."}</Empty>}
          </Card>

          <JobMessages businessId={bid} jobId={job.id} client={job.client} back={here} />

          {plan ? (
            <Card title={<>Plan pricing and billing{job.planPausedAt && <span className="ml-2 align-middle"><Badge tone="amber">Paused</Badge></span>}</>} actions={!closed && (
              <form action={planPause}>
                <input type="hidden" name="id" value={job.id} /><input type="hidden" name="back" value={here} />
                <input type="hidden" name="paused" value={job.planPausedAt ? "0" : "1"} />
                <Button variant="secondary">{job.planPausedAt ? "Resume" : "Pause (away)"}</Button>
              </form>
            )}>
              <p className="mb-4 max-w-[70ch] text-sm text-ink-soft">{job.season?.name}. A visit is added automatically when a storm reaches the trigger. {mode === "SEASONAL"
                ? <>Billed a flat <span className="font-semibold tabular-nums text-navy">{cad(job.seasonalPriceCents ?? 0)}</span> for the season{job.addonsIncluded ? ", ice melt included" : "; ice melt is charged per visit"}.</>
                : mode === "PER_EVENT" ? "Billed once per storm, however many pushes; invoiced when the storm is finished." : "Billed per push, with one invoice per storm."}
                {mode !== "SEASONAL" && tiers.length > 0 && <> By depth: <span className="font-semibold text-navy">{describeTiers(tiers, job.pricePerPushCents ?? 3000, cad)}</span>.</>}</p>
              <Dl rows={[
                ["Trigger", `${job.triggerCm ?? job.season?.defaultTriggerCm ?? 2} cm${job.triggerCm == null ? " (season)" : ""}`],
                ["Billing", PLAN_MODE[mode]],
                ["Price", mode === "SEASONAL" ? null : `${cad(job.pricePerPushCents ?? 3000)} a ${mode === "PER_EVENT" ? "storm" : "push"}`],
                ["Each visit", [job.iceMelt && "Ice melt", currentCharge(job.lineItems).walk > 0 && "Extra sidewalk", carsOn(job.lineItems) > 0 && `Cars to clean off: ${carsOn(job.lineItems)}`, job.oneVisitPerStorm && "One visit per storm"].filter(Boolean).join(" · ")],
              ]} />
              {mode === "SEASONAL" && (
                <div className="mt-4 border-t border-line-soft pt-4 text-sm">
                  <h3 className="font-semibold">Instalments</h3>
                  <p className="mt-0.5 tabular-nums text-ink-soft">{cad(paidCents)} of {cad(job.seasonalPriceCents ?? 0)} paid · {instalments.filter((i) => i.invoice?.status === "PAID").length} of {instalments.length} instalment{instalments.length === 1 ? "" : "s"} paid</p>
                  <ul className="mt-2 divide-y divide-line-soft">
                    {instalments.map((i) => (
                      <li key={i.n} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 py-2 tabular-nums">
                        <span>{prettyDate(i.dueOn)} · <span className="font-semibold">{cad(i.amountCents)}</span></span>
                        {i.invoice ? <Link href={`/invoices/${i.invoice.id}`} className="font-semibold text-blue hover:text-blue-deep max-sm:inline-flex max-sm:min-h-11 max-sm:items-center">Invoice #{i.invoice.number} · {invoiceWord(i.invoice)}</Link>
                          : <span className="text-ink-soft">{closed ? "Not invoiced (plan ended)" : i.dueOn <= today ? "Invoicing within the hour" : "Not due yet"}</span>}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <details className="mt-4 border-t border-line-soft pt-4">
                <summary className="flex min-h-8 items-center text-sm font-semibold text-blue hover:text-blue-deep">Change pricing and billing</summary>
              <KeepForm action={planUpdate} className="mt-3 space-y-4">
                <input type="hidden" name="id" value={job.id} /><input type="hidden" name="back" value={here} />
                <div className="grid items-start gap-3 sm:grid-cols-3">
                  <Field label="Trigger (cm)"><Input name="triggerCm" type="number" min={0} max={100} defaultValue={job.triggerCm ?? ""} placeholder={`${job.season?.defaultTriggerCm ?? 2} (season)`} /></Field>
                  <Field label="Per push / storm ($)"><Input name="price" type="number" step="0.01" min={0} defaultValue={(job.pricePerPushCents ?? 3000) / 100} /></Field>
                  <div className="sm:pt-6">
                    <label className={check}><input type="checkbox" name="iceMelt" defaultChecked={job.iceMelt} className="size-5" /> Ice melt</label>
                    <label className={check}><input type="checkbox" name="extraWalk" defaultChecked={currentCharge(job.lineItems).walk > 0} className="size-5" /> Extra sidewalk</label>
                    <label className={check}><input type="checkbox" name="oneVisitPerStorm" defaultChecked={job.oneVisitPerStorm} className="size-5" /> One visit per storm</label>
                  </div>
                </div>
                {(carsCents != null || carsOn(job.lineItems) > 0) && <Field label={carsCents != null ? `Cars to clean off (+${cad(carsCents)} each, every visit)` : "Cars to clean off"}><Input name="clearCars" type="number" inputMode="numeric" min={0} max={MAX_CARS} defaultValue={carsOn(job.lineItems)} className="sm:max-w-40" /></Field>}
                <DepthTierFields tiers={tiers} />
                {/* No billing fields once locked: the action then leaves the billing mode alone. */}
                {billingLocked
                  ? <p className="flex gap-2 rounded-lg bg-tint px-3 py-2.5 text-sm text-ink-soft"><Lock className="mt-0.5 size-4 shrink-0" aria-hidden /><span>Billing: <span className="font-semibold text-navy">{PLAN_MODE[mode]}</span>. The billing mode can’t change now that this plan has charges or instalment invoices: end it and start a new plan instead.</span></p>
                  : <PlanBillingFields mode={mode} seasonPriceCents={job.seasonalPriceCents} instalments={job.seasonalInstalments} firstDueOn={dateOnly(job.seasonalFirstDueOn) ?? today} addonsIncluded={mode === "SEASONAL" ? job.addonsIncluded : undefined} />}
                <Button variant="secondary">Save plan</Button>
              </KeepForm>
              </details>
            </Card>
          ) : (
            <Card title="Line items">
              {job.lineItems.length ? (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead><tr className="text-xs font-medium text-ink-soft"><th scope="col" className="pb-2 text-left font-medium">Item</th><th scope="col" className="pb-2 pl-3 text-right font-medium">Qty</th><th scope="col" className="pb-2 pl-3 text-right font-medium">Unit price</th></tr></thead>
                    <tbody className="divide-y divide-line-soft border-t border-line-soft">
                      {job.lineItems.map((l) => (
                        <tr key={l.id}><td className="py-2.5">{l.name}{!l.perVisit && <span className="ml-1 text-xs text-ink-soft">(once)</span>}{l.description && <span className="block text-xs text-ink-soft">{l.description}</span>}</td><td className="py-2.5 pl-3 text-right align-top text-ink-soft">{String(l.quantity)}</td><td className="py-2.5 pl-3 text-right align-top font-semibold">{cad(l.unitPriceCents)}</td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : <Empty action={<ButtonLink href={`${here}/edit`}>Add line items</ButtonLink>}>No line items on this job yet.</Empty>}
              <p className="mt-3 max-w-[70ch] text-xs text-ink-soft">{fixedMonthly ? `Fixed price ${cad(job.totalCents ?? 0)} a month however many visits, drafted on day ${job.invoiceDay ?? 1}. Visits add no charges.`
                : job.billingType === "FIXED_PRICE" ? `Fixed price ${cad(job.totalCents ?? 0)}, invoiced when the job is done.`
                : job.invoiceSchedule === "MONTHLY" ? `Billed for the visits done, drafted monthly on day ${job.invoiceDay ?? 1}.` : "Billed per visit."} Prices include tax.</p>
              {job.kind === "RECURRING" && !closed && (
                <KeepForm action={recurringInvoicing} className="mt-4 space-y-3 border-t border-line-soft pt-4">
                  <input type="hidden" name="id" value={job.id} /><input type="hidden" name="back" value={here} />
                  <RecurringBillingFields lockMethod method={job.billingType} when={job.invoiceSchedule} invoiceDay={job.invoiceDay} />
                  <Button variant="secondary">Save invoice schedule</Button>
                </KeepForm>
              )}
            </Card>
          )}

          <Card title="Charges and invoices" actions={unbilled.length > 0 && <Badge tone="amber"><span className="tabular-nums">{cad(unbilledCents)}</span> not invoiced</Badge>}>
            {job.invoices.length > 0 && (
              <>
                <h3 className="text-xs font-medium text-ink-soft">Invoices</h3>
                <ul className="mb-4 mt-1 divide-y divide-line-soft">
                  {job.invoices.map((i) => (
                    <li key={i.id} className="flex items-center gap-2">
                      <Link href={`/invoices/${i.id}`} className="group -mx-2 flex min-h-10 min-w-0 flex-1 items-center justify-between gap-2 rounded-lg px-2 py-2 text-sm hover:bg-tint"><span className="font-semibold tabular-nums group-hover:text-blue-deep">Invoice #{i.number}</span><span className="tabular-nums"><span className="font-semibold">{cad(i.totalCents)}</span> <span className="text-ink-soft">· {invoiceWord(i)}</span></span></Link>
                      {(i.status === "DRAFT" || i.status === "AWAITING_PAYMENT") && <form action={invoiceSend}><input type="hidden" name="id" value={i.id} /><input type="hidden" name="back" value={here} /><Button variant="secondary" className={small}>Send invoice</Button></form>}
                      {i.status === "AWAITING_PAYMENT" && i.totalCents > i.amountPaidCents && <ButtonLink href={`/invoices/${i.id}#record-payment`} className={small}>Record payment</ButtonLink>}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {charges.length ? (
              <>
                {job.invoices.length > 0 && <h3 className="mb-1 text-xs font-medium text-ink-soft">Charges</h3>}
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <tbody className="divide-y divide-line-soft">
                      {charges.map((c) => (
                        <tr key={c.id}><td className="whitespace-nowrap py-2 pr-3 text-ink-soft">{prettyDate(c.date)}</td><td className="py-2">{c.name}</td><td className="py-2 pl-3 text-right font-semibold">{cad(c.totalCents)}</td><td className={`whitespace-nowrap py-2 pl-3 text-right text-xs ${c.invoiceLineItemId ? "text-ink-soft" : "font-semibold text-amber-800"}`}>{c.invoiceLineItemId ? "Invoiced" : "Not invoiced"}</td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            ) : <Empty>{fixedMonthly ? "A draft invoice for the monthly price is made on the invoice day. Visits add no charges."
              : job.billingType === "FIXED_PRICE" ? (billed.length ? `Billed on invoice${billed.length === 1 ? "" : "s"} ${billed.map((i) => `#${i.number}`).join(", ")}. Visits add no charges.` : "Fixed price: visits add no charges.")
              : "Charges are added when a visit is marked done."}</Empty>}
          </Card>

          <Card title="Photos">
            <div className="mb-3 grid grid-cols-3 gap-2">
              <PhotoUploader endpoint="/api/uploads" fields={{ jobId: job.id, kind: "BEFORE" }} label="Before" />
              <PhotoUploader endpoint="/api/uploads" fields={{ jobId: job.id, kind: "AFTER" }} label="After" />
              <PhotoUploader endpoint="/api/uploads" fields={{ jobId: job.id, kind: "OTHER" }} label="Other" />
            </div>
            {photos.length ? <Gallery photos={photos} back={here} /> : <p className="max-w-[70ch] text-sm text-ink-soft">Add as many before and after photos as you like, here or on each visit. Photos the client sent with their request show here too.</p>}
          </Card>

          <JobCosting businessId={bid} jobId={job.id} people={people} back={here} />
        </div>

        {/* Right: how the job is set up, then notes and history. */}
        <div className="min-w-0 space-y-5">
          {job.kind === "RECURRING" && (
            <Card title="Repeats">
              <p className="mb-3 text-sm"><span className="font-semibold">{describeRule(job.rrule)}</span>{job.pausedFrom && job.pausedUntil && dateOnly(job.pausedUntil)! >= today && <span className="ml-2 align-middle"><Badge tone="amber">Paused {prettyDate(dateOnly(job.pausedFrom))} to {prettyDate(dateOnly(job.pausedUntil))}</Badge></span>}</p>
              {!closed && <KeepForm action={recurringUpdate} className="space-y-3 [&_input[type=date]]:min-w-36">
                <input type="hidden" name="id" value={job.id} /><input type="hidden" name="back" value={here} />
                <RepeatFields {...(rule ?? {})} freq={job.asNeeded ? "AS_NEEDED" : rule?.freq} startsOn={rule?.startsOn || (dateOnly(job.recurrenceStartsOn) ?? today)} />
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Start time" hint="Blank = any time"><Input name="startTime" type="time" defaultValue={!job.anytime && job.defaultStartMinute != null ? hm(job.defaultStartMinute) : ""} /></Field>
                  <Field label="End time"><Input name="endTime" type="time" defaultValue={!job.anytime && job.defaultStartMinute != null && job.defaultDurationMin ? hm(job.defaultStartMinute + job.defaultDurationMin) : ""} /></Field>
                </div>
                <WindowChips windows={(await getSettings(db, bid)).arrivalWindows} />
                {people.length > 0 && <PeopleChips people={people} checked={job.defaultAssigneeIds} legend="Assign" />}
                <Button variant="secondary">Update schedule</Button>
                <p className="text-xs text-ink-soft">Future visits nobody has touched are rebuilt with this time and these people. Done, moved or re-priced visits stay as they are.</p>
              </KeepForm>}
              {!closed && !job.asNeeded && (
                <KeepForm action={recurringPause} className="mt-4 border-t border-line-soft pt-4">
                  <input type="hidden" name="id" value={job.id} /><input type="hidden" name="back" value={here} />
                  <h3 className="mb-2 text-sm font-semibold">Pause for a while</h3>
                  <div className="grid grid-cols-2 gap-3">
                    <Field label="From"><Input type="date" name="from" defaultValue={dateOnly(job.pausedFrom) ?? ""} required /></Field>
                    <Field label="To"><Input type="date" name="until" defaultValue={dateOnly(job.pausedUntil) ?? ""} required /></Field>
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button variant="secondary">{job.pausedFrom ? "Change pause" : "Pause"}</Button>
                    {job.pausedFrom && <Button variant="secondary" name="resume" value="1" formNoValidate>Resume</Button>}
                  </div>
                  <p className="mt-2 text-xs text-ink-soft">No visits are created between these days (both included). Visits already done, moved or re-priced stay.{fixedMonthly && " A month that is paused from its first day to its last is not invoiced."}</p>
                </KeepForm>
              )}
            </Card>
          )}

          <Card title="On each visit">
            <form action={jobChecklistSet}>
              <input type="hidden" name="jobId" value={job.id} />
              <label htmlFor="job-checklist" className="mb-1 block text-sm font-semibold">Visit checklist</label>
              <div className="flex gap-2">
                <select id="job-checklist" name="templateId" defaultValue={job.checklistTemplateId ?? ""} className={inputCls}><option value="">None</option>{checklists.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
                <Button variant="secondary">Save</Button>
              </div>
              <Link href="/settings/checklists" className="mt-1.5 inline-block text-xs font-semibold text-blue hover:text-blue-deep">Edit checklists</Link>
            </form>
            <form action={jobRequireSignature} className="mt-4 flex items-center justify-between gap-3 border-t border-line-soft pt-4">
              <input type="hidden" name="jobId" value={job.id} /><input type="hidden" name="on" value={job.requireSignature ? "0" : "1"} />
              <p className="min-w-0 text-sm"><span className="block font-semibold">Client signature</span><span className="text-ink-soft">{job.requireSignature ? "Required before each visit is marked Done" : "Not required"}</span></p>
              <Button variant="secondary" className="shrink-0 whitespace-nowrap">{job.requireSignature ? "Turn off" : "Require"}</Button>
            </form>
          </Card>

          <Card title="Details">
            <Dl rows={[
              ["Community", job.property.community?.name ?? "Unknown (no map pin)"],
              ["Instructions", job.instructions],
              ["From request", job.request ? <Link className="font-semibold text-blue hover:text-blue-deep" href={`/requests/${job.request.id}`}>#{job.request.number}</Link> : null],
              ["Closed", job.closedAt ? `${prettyDate(dateOnly(job.closedAt))}${job.closeReason ? ` (${job.closeReason})` : ""}` : null],
            ]} />
          </Card>

          <RecordPanel businessId={bid} target={{ jobId: job.id }} clientId={job.clientId} path={here} />
        </div>
      </div>
    </>
  );
}
