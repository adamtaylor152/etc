import { siteFacts } from "@/server/clients";
import { SignatureCard } from "@/components/signatures";
import { VisitChecklistCard } from "@/components/visit-checklist";
import { assignPeople } from "../../schedule-actions";
import { personName, team } from "@/server/schedule";
import { VisitTimer } from "@/components/visit-timer";
import { hm } from "@/server/ops/costing";
import { loadForRedo, pastWindow, REDO_HOURS, redoRefusal } from "@/server/ops/redo";
import { requireOwner } from "@/server/auth";
// Field view: what Silas sees standing in the driveway. Big buttons, everything on one screen.
import Link from "next/link";
import { notFound } from "next/navigation";
import { Flash } from "@/components/flash";
import { Gallery } from "@/components/gallery";
import { GeoFields } from "@/components/geo-fields";
import { PhotoUploader } from "@/components/photo-uploader";
import { VisitBadge } from "@/components/status";
import { KeepForm } from "@/components/keep-form";
import { Button, ButtonLink, Card, Dl, Field, Input, Notice, btn, inputCls, PeopleChips } from "@/components/ui";
import { Check, ChevronLeft, ChevronRight, Navigation, Phone, TriangleAlert, User } from "lucide-react";
import { ConfirmButton } from "@/components/confirm-button";
import { canTransition } from "@/server/status/visit";
import { dateOnly, prettyDate, prettyDateTime, todayLocal } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { cad } from "@/server/money";
import { clientName } from "@/server/queries";
import { mapsLink, routeVisits } from "@/server/routing";
import { visitLinesLock, visitStatus } from "@/server/status/job";
import { carsPlanned, parseOverrides } from "@/server/billing/charges";
import { LineItems } from "@/components/line-items";
import { visitLinesSet } from "../../recurring-actions";
import { paymentRecord } from "../../billing-actions";
import { depthReminders } from "@/server/ops/depth-check";
import { visitAddBooked, visitDepth, visitIceMeltBags, visitRedo, visitReturn, visitTransition } from "../../work-actions";
import type { PricedAs } from "@/server/ops/visit-charges";
import { isSnowVisit, onSiteMinutes, usualByProperty, usualKey } from "@/server/ops/visit-times";
import { getSettings } from "@/server/settings";
import { SKIP_LABEL, skipLabel } from "@/server/status/visit";
import { returnVisitPrice } from "@/server/snow/tiers";
import { replacedBy } from "@/server/ops/storms";

// The reasons the office can pick here ("below the trigger depth" is set by the storm tools, not by hand).
const SKIP = (["ALREADY_CLEARED", "BLOCKED_BY_CAR", "NO_ACCESS", "CLIENT_CANCELLED", "WEATHER", "OTHER"] as const).map((k) => [k, SKIP_LABEL[k]] as const);

export async function generateMetadata({ params }: PageProps<"/visits/[id]">) {
  await requireOwner();
  const v = await db.visit.findFirst({ where: { id: (await params).id, businessId: await businessId() }, select: { property: { select: { formatted: true } } } });
  return { title: v ? `Visit · ${v.property.formatted.split(",")[0]}` : "Visit" };
}

export default async function VisitPage({ params, searchParams }: PageProps<"/visits/[id]">) {
  const user = await requireOwner();
  const { id } = await params;
  const sp = await searchParams;
  const bid = await businessId();
  const v = await db.visit.findFirst({
    where: { id, businessId: bid },
    include: {
      job: { include: { client: true, lineItems: true } }, property: { include: { community: true } }, snowEvent: true, charges: true, assignees: true, extras: { orderBy: { createdAt: "asc" } },
      attachments: { where: { deletedAt: null }, orderBy: { createdAt: "asc" } },
    },
  });
  if (!v) notFound();
  const here = `/visits/${id}`;
  const redoFor = v.state === "COMPLETED" ? await loadForRedo({ id: v.id }) : null;
  const redoNo = redoFor && redoRefusal(redoFor, "staff"), redoLate = !!redoFor && pastWindow(redoFor), openRedo = redoFor?.redos.find((r) => ["SCHEDULED", "EN_ROUTE", "IN_PROGRESS"].includes(r.state));
  const status = visitStatus({ state: v.state, scheduledDate: dateOnly(v.scheduledDate) }, todayLocal());
  const open = ["SCHEDULED", "EN_ROUTE", "IN_PROGRESS"].includes(v.state);
  const notDone = v.state === "SKIPPED" ? "skipped" : v.state === "CANCELLED" ? "cancelled" : null;
  // Booked after a large snowfall (what the crew's stop says), with the estimate: as it stood when the visit was done.
  const deepCm = (await depthReminders(v.businessId, [v], v.completedAt ?? undefined)).get(v.id) ?? null;
  const deepNote = deepCm != null && `Booked after a large snowfall: check the depth. About ${deepCm} cm since it was last cleared.`;
  const pricedCm = v.state === "COMPLETED" ? (v.pricedAs as PricedAs | null)?.depthCm ?? null : null; // the depth its tier goes by
  const hasIceMelt = v.job.iceMelt || v.job.lineItems.some((l) => l.name === "Ice melt");
  const cars = carsPlanned(v.job, { ...v, overrides: parseOverrides(v.lineOverrides) }, v.extras);
  const invoice = await db.invoice.findFirst({ where: { businessId: bid, status: { not: "VOID" }, lineItems: { some: { visitId: v.id } } } });
  const doneEmail = v.state === "COMPLETED" && (await db.emailMessage.count({ where: { businessId: bid, template: "visit.done", entityId: v.id, status: "QUEUED" } })) > 0; // not gone yet
  const doneBy = v.completedById && v.state === "COMPLETED" ? await db.user.findFirst({ where: { id: v.completedById, businessId: bid } }) : null;
  const owing = invoice ? invoice.totalCents - invoice.amountPaidCents : 0;
  const tel = v.job.client.phone ? `tel:${v.job.client.phone.replace(/[^\d+]/g, "")}` : null;

  // Next stop on the same storm (or the same day), in route order.
  let nextStop: string | null = null;
  const sameRun = v.snowEventId ? { snowEventId: v.snowEventId } : v.scheduledDate ? { scheduledDate: v.scheduledDate } : null;
  if (sameRun) {
    const { visits } = await routeVisits(bid, { ...sameRun, state: { in: ["SCHEDULED", "EN_ROUTE", "IN_PROGRESS"] } });
    const after = visits.slice(visits.findIndex((x) => x.id === id) + 1).find((x) => x.id !== id) ?? visits.find((x) => x.id !== id);
    nextStop = after?.id ?? null;
  }

  const hidden = (to: string) => <><input type="hidden" name="id" value={v.id} /><input type="hidden" name="to" value={to} /><input type="hidden" name="back" value={here} /></>;

  // One visit can be priced differently from its job (Visit.lineOverrides) until it's invoiced.
  const overrides = parseOverrides(v.lineOverrides);
  const priced: { name: string; description?: string | null; quantity: unknown; unitPriceCents: number }[] = overrides ?? v.job.lineItems.filter((l) => l.perVisit && !v.isRedo).sort((a, b) => a.sortOrder - b.sortOrder);
  const linesLock = visitLinesLock({ isRedo: v.isRedo, state: v.state, invoiced: v.charges.some((c) => c.invoiceLineItemId), kind: v.job.kind, billingType: v.job.billingType, closedAt: v.job.closedAt });
  const services = linesLock ? [] : await db.service.findMany({ where: { businessId: bid, active: true }, orderBy: { sortOrder: "asc" } });

  const people = await team(v.businessId);
  const [running, visitTime] = await Promise.all([
    db.timeEntry.findFirst({ where: { businessId: v.businessId, userId: user.id, endedAt: null } }),
    db.timeEntry.findMany({ where: { businessId: v.businessId, visitId: v.id, endedAt: { not: null } }, include: { user: true } }),
  ]);
  const took = onSiteMinutes(v, visitTime), usual = (await usualByProperty(v.businessId, [v.propertyId])).get(usualKey(v.propertyId, isSnowVisit(v))) ?? null;
  // What a billable return visit would cost right now (addReturnVisit uses the same rule).
  const returnCents = v.state === "COMPLETED" && v.snowEventId && !v.job.closedAt
    ? returnVisitPrice(v.job.kind === "SNOW_PLAN" ? v.job.pricePerPushCents ?? 3000 : v.job.lineItems.filter((l) => l.perVisit).reduce((a, l) => a + l.totalCents, 0), (await getSettings(db, v.businessId)).returnVisitPct) : null;
  const heroBtn = "flex min-h-12 items-center justify-center gap-2 rounded-lg text-base font-semibold focus-visible:outline-sky";
  const big = "min-h-14! max-sm:min-h-14! w-full text-base!";
  // One numbered step of the On my way / Arrived / Done sequence; a step already taken shows a tick instead of its number.
  const step = (n: number, passed: boolean) => (
    <span className={`flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums ${passed ? "bg-emerald-50 text-emerald-700" : "bg-tint text-ink-soft"}`} aria-hidden>{passed ? <Check className="size-4" /> : n}</span>
  );
  const signed = v.state === "COMPLETED" && (await db.signature.count({ where: { visitId: v.id } })) > 0;
  const signature = <SignatureCard where={{ visitId: v.id }} signHref={`/sign/visit/${v.id}`} title={v.job.requireSignature ? "Client signature (needed before Done)" : "Client signature"} />;
  const hasNotes = v.property.accessNotes || v.property.gateCode || v.property.hazards || v.property.petNotes || v.job.instructions || v.instructions || siteFacts(v.property);
  // One-time shovels this plan visit's Done replaced: what was booked on them can go on this visit's charge until it's invoiced.
  const replaced = v.state === "COMPLETED" && v.job.kind === "SNOW_PLAN" && !v.charges.some((c) => c.invoiceLineItemId) ? await replacedBy(db, bid, v.id) : [];
  const justDone = !!v.completedAt && new Date().getTime() - v.completedAt.getTime() < 5 * 60_000; // the "all done" email hasn't gone yet
  return (
    <div className="mx-auto max-w-3xl lg:max-w-6xl">
      <Link href={`/jobs/${v.jobId}`} className="-ml-1 mb-2 inline-flex min-h-8 max-sm:min-h-11 items-center gap-0.5 rounded-md pr-2 text-sm font-medium text-ink-soft hover:text-navy"><ChevronLeft className="size-4" aria-hidden />Job #{v.job.number}</Link>
      {/* One column in phone order up to tablet (price and people last, by `order`); from lg the site facts, price and people sit left and the work right. */}
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
        <div className="rounded-2xl bg-navy p-5 text-white lg:col-span-2 lg:p-6">
          <div className="flex items-start justify-between gap-3">
            <p className="text-sm font-medium text-sky">{v.snowEvent ? `${v.snowEvent.name}${v.pushNumber ? ` · push ${v.pushNumber}` : ""}` : v.job.title}{v.isRedo ? " · Redo" : v.isReturn && " · Return visit"}</p>
            {/* Badges are tinted for white cards; a white pill behind keeps every tone readable on the navy header. */}
            <span className="shrink-0 rounded-full bg-white"><VisitBadge s={status} /></span>
          </div>
          <h1 className="mt-1.5 font-display text-[1.7rem] font-semibold leading-tight [overflow-wrap:anywhere] lg:text-[2.1rem]">{v.property.formatted}</h1>
          <p className="mt-1 text-white/75">{clientName(v.job.client)}{v.property.community && ` · ${v.property.community.name}`} · <span className="tabular-nums">{v.scheduledDate ? prettyDate(dateOnly(v.scheduledDate)) : "Not scheduled"}</span></p>
          <div className="mt-4 grid grid-cols-2 gap-2 lg:max-w-md">
            <a href={mapsLink(v.property.formatted)} className={`${heroBtn} bg-white text-navy hover:bg-tint`}><Navigation className="size-4" aria-hidden />Navigate</a>
            {tel ? <a href={tel} className={`${heroBtn} border border-white/35 text-white hover:bg-white/10`}><Phone className="size-4" aria-hidden />Call</a>
              : <Link href={`/clients/${v.job.clientId}`} className={`${heroBtn} border border-white/35 text-white hover:bg-white/10`}><User className="size-4" aria-hidden />Client</Link>}
          </div>
        </div>
        {sp.error && <div className="lg:col-span-2 [&>p]:mb-0"><Flash error={sp.error} /></div>}
        {sp.saved && <div className="lg:col-span-2 [&>p]:mb-0"><Notice tone="good">Saved.</Notice></div>}
        {sp.paid && <div className="lg:col-span-2 [&>p]:mb-0"><Notice tone="good">Payment recorded.</Notice></div>}

        <div className="flex min-w-0 flex-col gap-5 max-lg:contents">
        {hasNotes && (
          <section className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-amber-950 sm:p-5">
            <h2 className="mb-1 flex items-center gap-2 font-display text-[0.95rem] font-semibold"><TriangleAlert className="size-4" aria-hidden />{v.state === "COMPLETED" || v.state === "SKIPPED" || v.state === "CANCELLED" ? "Site notes" : "Before you start"}</h2>
            <div className="[&_dl]:divide-amber-200 [&_dt]:text-amber-900">
              <Dl rows={[["Access", v.property.accessNotes], ["Gate code", v.property.gateCode], ["Pets", v.property.petNotes], ["Watch out", v.property.hazards], ["Site", siteFacts(v.property)], ["Instructions", v.instructions ?? v.job.instructions]]} />
            </div>
          </section>
        )}

        {v.isRedo && (
          <div className="[&>p]:mb-0">
            <Notice><span className="font-semibold">Free redo.</span> <span className="font-normal">{v.redoReason ? `What wasn’t right: ${v.redoReason} ` : ""}No charge, whatever’s done on this visit. {v.redoOfId && <Link href={`/visits/${v.redoOfId}`} className="underline">See the first visit</Link>}</span></Notice>
          </div>
        )}
        {v.isReturn && !v.isRedo && (
          <div className="[&>p]:mb-0">
            <Notice><span className="font-semibold">Return visit.</span> <span className="font-normal">We’ve already cleared this address this storm; this trip is for what came back (usually the city plough at the driveway end). {v.returnPriceCents ? <>Billable: <span className="font-semibold tabular-nums">{cad(v.returnPriceCents)}</span>, {notDone ? `not charged: ${notDone}.` : "charged once when it’s marked done."}</> : "Included: no charge."}</span></Notice>
          </div>
        )}
        {v.extras.length > 0 && (
          <Card title="Extras the client added">
            <ul className="divide-y divide-line-soft text-sm">{v.extras.map((e) => <li key={e.id} className="flex justify-between gap-2 py-2"><span className="font-semibold">{e.name}{e.quantity > 1 && ` × ${e.quantity}`}</span><span className="tabular-nums text-ink-soft">{cad(e.unitPriceCents * e.quantity)}</span></li>)}</ul>
            <p className="mt-2 text-xs text-ink-soft">Added from their client page. {notDone ? `Not billed: this visit was ${notDone}.` : "Billed once, with this visit, when it’s marked done."}</p>
          </Card>
        )}

        <VisitChecklistCard businessId={v.businessId} visitId={v.id} editable={v.state !== "CANCELLED"} />
        {(v.job.requireSignature || signed) && signature}

        <Card title="Before and after photos">
          <div className="grid grid-cols-2 gap-2">
            <PhotoUploader endpoint="/api/uploads" fields={{ visitId: v.id, kind: "BEFORE" }} label="Before" geo />
            <PhotoUploader endpoint="/api/uploads" fields={{ visitId: v.id, kind: "AFTER" }} label="After" geo />
          </div>
          {v.attachments.length > 0 && <div className="mt-3"><Gallery photos={v.attachments} back={here} /></div>}
          {v.state === "COMPLETED" && !v.attachments.some((a) => a.kind === "AFTER") && <p className="mt-3 flex gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm font-medium text-amber-950"><TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />{doneEmail && justDone ? "No after photo yet. The client’s “all done” email goes out 5 minutes after Done, so add one now." : "No after photo on this visit."}</p>}
        </Card>

        <Card title="Time">
          <VisitTimer visitId={v.id} runningSince={running?.visitId === v.id ? running.startedAt.toISOString() : null} back={`/visits/${v.id}`} />
          {running && running.visitId !== v.id && <p className="mt-2 text-xs text-ink-soft">{running.visitId ? "Your timer is running on another visit. Starting here stops that one." : "You’re on the day clock. Starting here pauses it until you stop this timer."}</p>}
          {visitTime.length > 0 && <p className="mt-3 text-sm tabular-nums text-ink-soft">Logged: {visitTime.map((t) => `${personName(t.user)} ${hm(t.minutes ?? 0)}`).join(" · ")}</p>}
          {(took != null || usual != null) && <p className="mt-2 text-sm tabular-nums">{v.state === "COMPLETED" && took != null ? <>Took <span className="font-semibold">{took} min</span> on site{usual != null && ` (usually ${usual})`}.</> : usual != null ? `This address usually takes ${usual} min.` : null}</p>}
        </Card>

        {/* Skipped or cancelled: the only charges are ones really made (kept because they are on an invoice). */}
        {notDone && (
          <Card className="max-lg:order-1" title={v.charges.length ? "What this visit charged" : "Charges"}>
            {v.charges.length ? (
              <ul className="divide-y divide-line-soft text-sm">{v.charges.map((c) => <li key={c.id} className="flex justify-between gap-2 py-2"><span>{c.name}</span><span className="font-semibold tabular-nums">{cad(c.totalCents)}</span></li>)}</ul>
            ) : <p className="text-sm text-ink-soft">Nothing charged: {notDone}.</p>}
          </Card>
        )}
        {!notDone && v.job.kind !== "SNOW_PLAN" && v.job.billingType === "PER_VISIT" && (
          <Card className="max-lg:order-1" title={overrides ? "This visit’s own price" : "What this visit charges"}>
            <ul className="divide-y divide-line-soft text-sm">
              {priced.map((l, i) => <li key={i} className="flex justify-between gap-2 py-2"><span>{l.name}{Number(l.quantity) !== 1 && <span className="tabular-nums text-ink-soft"> × {Number(l.quantity)}</span>}</span><span className="font-semibold tabular-nums">{cad(Math.round(Number(l.quantity) * l.unitPriceCents))}</span></li>)}
            </ul>
            <p className="mt-2 text-xs text-ink-soft">{overrides ? `Changed for this visit only; job #${v.job.number} keeps its own prices.` : "From the job’s line items."}{linesLock && ` ${linesLock}.`}</p>
            {!linesLock && (
              <details className="mt-3">
                <summary className="text-sm font-semibold text-blue hover:text-blue-deep">Change for this visit only</summary>
                <KeepForm action={visitLinesSet} className="mt-3 space-y-3">
                  <input type="hidden" name="id" value={v.id} /><input type="hidden" name="back" value={here} />
                  <LineItems services={services.map((s) => ({ id: s.id, name: s.name, description: s.description, unitPriceCents: s.unitPriceCents }))} label={v.state === "COMPLETED" ? "What this visit charges" : "Charged when this visit is done"}
                    initial={priced.map((l) => ({ name: l.name, desc: l.description ?? "", qty: String(Number(l.quantity)), price: String(l.unitPriceCents / 100) }))} />
                  <div className="flex flex-wrap gap-2">
                    <Button variant="secondary">Save for this visit</Button>
                    {overrides && <Button variant="secondary" name="clear" value="1">Back to the job’s prices</Button>}
                  </div>
                </KeepForm>
              </details>
            )}
          </Card>
        )}

        <Card title="Who’s on it" className="max-lg:order-1">
          {people.length ? (
            <form action={assignPeople} className="flex flex-wrap items-center gap-x-4 gap-y-3">
              <input type="hidden" name="kind" value="visit" /><input type="hidden" name="id" value={v.id} /><input type="hidden" name="back" value={`/visits/${v.id}`} />
              <PeopleChips people={people} checked={v.assignees.map((a) => a.userId)} label="Who’s on it" />
              <Button variant="secondary">Save</Button>
            </form>
          ) : <p className="text-sm text-ink-soft">Nobody on the team yet.</p>}
        </Card>
        </div>

        <div className="flex min-w-0 flex-col gap-5 max-lg:contents">
        {open ? (
          <>
            <Card title="Do the visit">
              <ol className="space-y-4">
                <li className="flex items-center gap-3">
                  {step(1, v.state !== "SCHEDULED")}
                  {v.state === "SCHEDULED"
                    ? <form action={visitTransition} className="flex-1">{hidden("EN_ROUTE")}<Button variant="secondary" className={big}>On my way</Button></form>
                    : <span className="text-sm font-medium text-ink-soft">On my way</span>}
                </li>
                <li className="flex items-center gap-3">
                  {step(2, v.state === "IN_PROGRESS")}
                  {v.state !== "IN_PROGRESS"
                    ? <form action={visitTransition} className="flex-1">{hidden("IN_PROGRESS")}<Button variant="secondary" className={big}>Arrived</Button></form>
                    : <span className="text-sm font-medium text-ink-soft">Arrived</span>}
                </li>
                <li className="flex items-start gap-3">
                  <span className="pt-3.5">{step(3, false)}</span>
                  <form action={visitTransition} className="flex-1 space-y-3">
                    {hidden("COMPLETED")}<GeoFields />
                    {deepNote && <Notice>{deepNote} The crew are asked to measure it before Done.</Notice>}
                    {(isSnowVisit(v) || deepNote) && (
                      <Field label="Snow depth (cm, optional)">
                        <Input name="depthCm" type="number" inputMode="numeric" min={0} max={300} defaultValue={v.depthCm ?? ""} placeholder={v.snowEvent?.measuredCm != null ? `Storm: ${v.snowEvent.measuredCm}` : undefined} />
                      </Field>
                    )}
                    {hasIceMelt && (
                      <label className="flex min-h-11 items-center gap-3 text-sm font-semibold">
                        <input type="hidden" name="iceMeltShown" value="1" />
                        <input type="checkbox" name="iceMeltApplied" defaultChecked={v.iceMeltApplied ?? true} className="size-6" /> Ice melt put down
                      </label>
                    )}
                    {hasIceMelt && (
                      <Field label="Bags of ice melt used (optional)">
                        <Input name="iceMeltBags" type="number" inputMode="decimal" min={0} max={999} step="0.01" defaultValue={v.iceMeltBags != null ? Number(v.iceMeltBags) : ""} />
                      </Field>
                    )}
                    {cars > 0 && (
                      <Field label={`Cars cleaned off (of ${cars})`} hint={v.job.billingType === "FIXED_PRICE" ? undefined : "Only these are charged"}>
                        <Input name="carsCleared" type="number" inputMode="numeric" required min={0} max={cars} defaultValue={v.carsCleared ?? cars} />
                      </Field>
                    )}
                    <Button className={big}><Check className="size-5" aria-hidden />Mark done</Button>
                  </form>
                </li>
              </ol>
            </Card>
            <section className="divide-y divide-line-soft rounded-xl border border-line bg-white shadow-card" aria-label="Skip or cancel">
              <details className="p-4 sm:px-5">
                <summary className="flex min-h-8 max-sm:min-h-11 items-center text-sm font-semibold">Couldn’t do it</summary>
                <form action={visitTransition} className="mt-3 space-y-3">
                  {hidden("SKIPPED")}
                  <Field label="Reason"><select name="skipReason" className={inputCls}>{SKIP.filter(([k]) => k !== "ALREADY_CLEARED" || isSnowVisit(v)).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
                  <Input name="skipNote" placeholder="Note (optional)" aria-label="Note (optional)" maxLength={500} />
                  <Button variant="secondary" className="min-h-11! w-full">Skip this visit</Button>
                </form>
              </details>
              {canTransition(v.state, "CANCELLED") && (
                <form action={visitTransition} className="flex flex-wrap items-center justify-between gap-3 p-4 sm:px-5">{hidden("CANCELLED")}
                  <p className="min-w-0 flex-1 basis-48 text-xs text-ink-soft">Cancelling takes it off the schedule and sends nothing to the client. You can un-cancel it later.</p>
                  <ConfirmButton message="Cancel this visit? It comes off the schedule and nothing is sent to the client. You can un-cancel it later." className={btn("danger")}>Cancel visit</ConfirmButton>
                </form>
              )}
            </section>
          </>
        ) : (
          <Card title={v.state === "COMPLETED" ? "Done" : v.state === "SKIPPED" ? "Skipped" : "Cancelled"}>
            {v.state === "CANCELLED" && <p className="text-sm text-ink-soft">This visit is off the schedule.</p>}
            <Dl rows={[
              ["When", prettyDateTime(v.completedAt ?? v.skippedAt)],
              ["By", doneBy && personName(doneBy)],
              ["Depth", v.depthCm != null ? `${v.depthCm} cm` : pricedCm != null ? `${pricedCm} cm (the storm’s depth at the time)` : null],
              ["Ice melt", v.state === "COMPLETED" && v.iceMeltApplied ? `Yes${v.iceMeltBags != null ? ` · ${Number(v.iceMeltBags)} bag${Number(v.iceMeltBags) === 1 ? "" : "s"}` : ""}` : null],
              ["Cars cleaned off", v.state === "COMPLETED" && cars ? `${Math.min(cars, v.carsCleared ?? cars)} of ${cars}` : null],
              ["Time on site", v.state === "COMPLETED" && took != null ? `${took} min${usual != null ? ` (usually ${usual})` : ""}` : null],
              ["Reason", v.skipReason ? skipLabel(v.skipReason) : null],
              ["Note", v.skipNote],
              ["Location", v.completedLat != null ? <a className="font-semibold text-blue hover:text-blue-deep" href={`https://www.google.com/maps/search/?api=1&query=${v.completedLat},${v.completedLng}`}>Recorded</a> : null],
              ["Charges", !notDone && v.charges.length ? v.charges.map((c) => `${c.name}: ${cad(c.totalCents)}`).join("\n") : null],
            ]} />
            {sp.done === "depth" && <div className="mt-3"><Notice tone="good">Depth corrected. This visit’s charges go by it.</Notice></div>}
            {v.state === "COMPLETED" && deepNote && <div className="mt-3"><Notice tone="warn">{deepNote} No depth was entered at this visit: correct it here if it was deep.</Notice></div>}
            {v.state === "COMPLETED" && (isSnowVisit(v) || deepNote) && !v.isReturn && !v.isRedo && !v.charges.some((c) => c.invoiceLineItemId) && (
              <KeepForm action={visitDepth} className="mt-3">
                <input type="hidden" name="id" value={v.id} /><input type="hidden" name="back" value={here} />
                <div className="flex items-end gap-2">
                  <label className="min-w-0 max-w-52 flex-1 text-sm font-semibold">Correct the snow depth (cm)<input name="depthCm" type="number" inputMode="numeric" min={0} max={300} required defaultValue={v.depthCm ?? pricedCm ?? ""} className={`${inputCls} mt-1`} /></label>
                  <Button variant="secondary" className="shrink-0 whitespace-nowrap">Correct depth</Button>
                </div>
                <p className="mt-1.5 max-w-[60ch] text-xs text-ink-soft">This clearing is priced by the depth it was done at. Changing the storm’s depth later doesn’t re-price it; correcting it here does, until it’s on an invoice.</p>
              </KeepForm>
            )}
            {sp.done === "booked" && <div className="mt-3"><Notice tone="good">Added to this visit’s charges.</Notice></div>}
            {replaced.length > 0 && (
              <form action={visitAddBooked} className="mt-3 space-y-2 rounded-lg bg-tint p-3">
                <input type="hidden" name="id" value={v.id} /><input type="hidden" name="back" value={here} />
                <p className="text-sm">One-time job {replaced.map((j) => `#${j.number}`).join(", ")} was closed as replaced by this visit. If what was booked on it (ice melt, cars) was done, add it to this visit’s charges, at the price it was booked at.</p>
                <Button variant="secondary" className="min-h-11!">Add what they booked</Button>
              </form>
            )}
            {v.state === "COMPLETED" && v.iceMeltApplied && (
              <form action={visitIceMeltBags} className="mt-3 flex items-end gap-2">
                <input type="hidden" name="id" value={v.id} /><input type="hidden" name="back" value={here} />
                <label className="text-sm font-semibold">Bags of ice melt used<input name="bags" type="number" inputMode="decimal" min={0} max={999} step="0.01" defaultValue={v.iceMeltBags != null ? Number(v.iceMeltBags) : ""} className={`${inputCls} mt-1 w-32`} /></label>
                <Button variant="secondary">Save</Button>
              </form>
            )}
            {openRedo && <p className="mt-4 rounded-lg bg-tint p-3 text-sm"><Link href={`/visits/${openRedo.id}`} className="inline-flex min-h-11 items-center font-semibold underline">Free redo {openRedo.scheduledDate ? `booked for ${prettyDate(dateOnly(openRedo.scheduledDate))}` : "waiting for a time"}</Link></p>}
            {redoFor && !redoNo && (
              <details className="mt-4 rounded-lg bg-tint p-3">
                <summary className="min-h-11 py-2 text-sm font-semibold">Client not happy? Book a free redo</summary>
                <form action={visitRedo} className="mt-2 space-y-3">
                  <input type="hidden" name="id" value={v.id} /><input type="hidden" name="back" value={here} />
                  {redoLate && <Notice tone="warn"><span className="font-semibold">More than {REDO_HOURS} hours ago.</span> <span className="font-normal">Clients can’t book a redo this late. You still can.</span></Notice>}
                  <Field label="What wasn’t right"><Input name="reason" required minLength={3} maxLength={1000} /></Field>
                  <Field label="Day" hint="Leave blank to schedule it later."><Input name="date" type="date" min={todayLocal()} /></Field>
                  {redoLate && <label className="flex min-h-11 items-center gap-2 text-sm font-medium"><input type="checkbox" name="late" required className="size-5" /> Redo it anyway, at no charge</label>}
                  <Button variant="secondary" className="min-h-11!">Book free redo</Button>
                </form>
              </details>
            )}
            {returnCents != null && (
              <form action={visitReturn} className="mt-4 space-y-2 rounded-lg bg-tint p-3">
                <input type="hidden" name="id" value={v.id} /><input type="hidden" name="back" value={here} />
                <p className="text-sm"><span className="font-semibold">Plough came back?</span> Add a return visit to today’s route for this address, with the same people.</p>
                <div className="grid grid-cols-2 gap-2">
                  <Button variant="secondary" name="billable" value="0" className="min-h-11!">Included (no charge)</Button>
                  <Button variant="secondary" name="billable" value="1" className="min-h-11! tabular-nums">Billable ({cad(returnCents)})</Button>
                </div>
              </form>
            )}
            {invoice && owing > 0 && (
              <KeepForm action={paymentRecord} className="mt-4 space-y-2 rounded-lg bg-tint p-3">
                <input type="hidden" name="invoiceId" value={invoice.id} /><input type="hidden" name="back" value={here} />
                <input type="hidden" name="amount" value={(owing / 100).toFixed(2)} />
                <p className="text-sm">Invoice #{invoice.number}: <span className="font-semibold tabular-nums">{cad(owing)}</span> owing. Paid on the spot?</p>
                <label className="flex items-center gap-2 text-sm font-semibold">Tip ($)<input name="tip" type="number" step="0.01" min="0" inputMode="decimal" placeholder="0.00" className={`${inputCls} w-28 text-right tabular-nums`} /></label>
                <div className="grid grid-cols-2 gap-2">
                  <Button variant="secondary" name="method" value="CASH" className="min-h-11!">Got cash</Button>
                  <Button variant="secondary" name="method" value="ETRANSFER" className="min-h-11!">Got e-Transfer</Button>
                </div>
              </KeepForm>
            )}
            {invoice && owing <= 0 && <p className="mt-3 inline-flex items-center gap-1.5 text-sm font-semibold text-emerald-700"><Check className="size-4" aria-hidden />Invoice #{invoice.number} paid</p>}
            {!invoice?.id && v.charges.some((c) => c.invoiceLineItemId) && <p className="mt-3 text-sm text-ink-soft">Invoiced.</p>}
            {!v.charges.some((c) => c.invoiceLineItemId)
              ? <form action={visitTransition} className="mt-4 border-t border-line-soft pt-4">{hidden("SCHEDULED")}<Button variant="secondary">{v.state === "CANCELLED" ? "Un-cancel" : "Reopen"}</Button></form>
              : <p className="mt-3 text-xs text-ink-soft">This visit is on an invoice, so it can’t be reopened.</p>}
          </Card>
        )}

        {/* Optional and not there: after the work, but still the place to collect one. */}
        {v.state === "COMPLETED" && !v.job.requireSignature && !signed && signature}

        <div className="flex flex-wrap gap-2 max-lg:order-2">
          {nextStop && <ButtonLink href={`/visits/${nextStop}`} variant={open ? "secondary" : "primary"} className="min-h-12! flex-1 whitespace-nowrap">Next stop<ChevronRight className="size-4" aria-hidden /></ButtonLink>}
          <ButtonLink href={`/jobs/${v.jobId}`} className="min-h-12! flex-1 whitespace-nowrap">Job #{v.job.number}</ButtonLink>
          {v.snowEventId && <ButtonLink href={`/routes?storm=${v.snowEventId}`} className="min-h-12! flex-1 whitespace-nowrap">Route</ButtonLink>}
        </div>
        </div>
      </div>
    </div>
  );
}
