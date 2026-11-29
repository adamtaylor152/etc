import { carsOn } from "@/server/billing/charges";
import { requireOwner } from "@/server/auth";
import Link from "next/link";
import { STORM } from "@/components/status";
import { Flash } from "@/components/flash";
import { KeepForm } from "@/components/keep-form";
import { AnotherStorm } from "@/components/another-storm";
import { Badge, Button, ButtonLink, Card, Empty, Field, Input, Notice, PageHeader, figure } from "@/components/ui";
import { ChevronDown, ChevronRight } from "lucide-react";
import { todayLocal, toDbDate } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { cad } from "@/server/money";
import { ON_ROUTE, depthWords, visitProgress } from "@/server/progress";
import { clientName } from "@/server/queries";
import { renewalCandidates, renewalSeason } from "@/server/ops/jobs";
import { DepthTierFields } from "@/components/depth-tier-fields";
import { getSettings } from "@/server/settings";
import { parseTiers } from "@/server/snow/tiers";
import { saveSnowPricing } from "../settings/actions";
import { sendRenewals, stormCreate } from "../work-actions";

export const metadata = { title: "Snow" };

export default async function Snow({ searchParams }: PageProps<"/snow">) {
  await requireOwner();
  const sp = await searchParams;
  const bid = await businessId();
  const settings = await getSettings(db, bid);
  const renewTarget = await renewalSeason(bid);
  const renewCount = renewTarget ? (await renewalCandidates(bid, renewTarget.id)).length : 0;
  const today = toDbDate(todayLocal());
  const season = await db.season.findFirst({ where: { businessId: bid, startsOn: { lte: today }, endsOn: { gte: today } } });
  const [storms, plans] = await Promise.all([
    db.snowEvent.findMany({
      where: { businessId: bid, ...(season ? { seasonId: season.id } : {}) }, orderBy: { number: "desc" },
      include: { visits: { where: ON_ROUTE, select: { state: true } } },
    }),
    season ? db.job.findMany({
      where: { businessId: bid, kind: "SNOW_PLAN", seasonId: season.id, closedAt: null },
      include: { client: true, lineItems: true, property: { include: { community: true } }, invoices: { where: { instalmentKey: { not: null }, status: "PAID" }, select: { id: true } } }, orderBy: { number: "asc" },
    }) : [],
  ]);
  // A storm already going leads the page; starting a second one is asked for on purpose. Newest first, whatever season it's in.
  const going = await db.snowEvent.findFirst({ where: { businessId: bid, status: "ACTIVE" }, orderBy: { number: "desc" }, include: { visits: { where: ON_ROUTE, select: { state: true } } } });
  const now = going && visitProgress(going.visits);
  const active = plans.filter((p) => !p.planPausedAt);
  const toCheck = await db.property.count({ where: { businessId: bid, sizeCheckedAt: null, archivedAt: null, jobs: { some: { closedAt: null, OR: [{ kind: "SNOW_PLAN" }, { kind: "ONE_OFF", title: { startsWith: "Snow" } }] } } } });
  // Long lists are cut to the newest few; ?all=1 (storms) and ?plans=1 (plans) show the rest.
  const CAP = 10;
  const allStorms = sp.all === "1", allPlans = sp.plans === "1";
  const shownStorms = allStorms ? storms : storms.slice(0, CAP), shownPlans = allPlans ? plans : plans.slice(0, CAP);
  const listHref = (o: { all?: boolean; plans?: boolean }) => { const q = [o.all ?? allStorms ? "all=1" : "", o.plans ?? allPlans ? "plans=1" : ""].filter(Boolean).join("&"); return q ? `/snow?${q}` : "/snow"; };
  const moreCls = "mt-2 inline-flex min-h-11 items-center text-sm font-semibold text-blue hover:text-blue-deep";
  const row = "group -mx-2 flex min-h-11 items-center justify-between gap-3 rounded-lg px-2 py-2.5 hover:bg-tint";
  const addons = (p: { iceMelt: boolean; lineItems: { name: string; quantity: unknown }[] }) => `${p.iceMelt ? " + melt" : ""}${carsOn(p.lineItems) ? ` + ${carsOn(p.lineItems)} car${carsOn(p.lineItems) === 1 ? "" : "s"}` : ""}`;
  const depthFields = <>
    <Field label="How much snow (cm)?"><Input name="forecastCm" type="number" inputMode="numeric" min={0} max={300} required /></Field>
    <Field label="Notes"><Input name="notes" placeholder="e.g. heavy and wet overnight" /></Field>
  </>;
  return (
    <>
      <PageHeader title="Snow" sub={season ? <span className="tabular-nums">{season.name} · default trigger {season.defaultTriggerCm} cm</span> : "No season covers today"} />
      <Flash error={sp.error} />
      {toCheck > 0 && (
        <Link href="/snow/sizes" className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-sm font-medium text-amber-950 hover:border-amber-300 hover:bg-amber-100">
          <span><span className="tabular-nums">{figure(toCheck)}</span> driveway{toCheck === 1 ? "" : "s"} need{toCheck === 1 ? "s" : ""} a size check before the next storm</span><ChevronRight className="size-4 shrink-0" aria-hidden />
        </Link>
      )}
      <div className="grid items-start gap-5 lg:grid-cols-3 lg:grid-rows-[auto_1fr]">
        {/* The storm (the one going, or starting one) is the thing done most here: first on a phone, top of the side column on a desk. */}
        <div className="lg:col-start-3 lg:row-start-1">
          {going && now ? (
            <Card title="Storm in progress" actions={<Badge tone={STORM.ACTIVE[1]}>{STORM.ACTIVE[0]}</Badge>}>
              <p className="font-semibold">{going.name}</p>
              <p className="mb-3 text-sm tabular-nums text-ink-soft">{depthWords(going)} · {figure(now.done)} of {figure(now.total)} done{now.open > 0 && ` · ${figure(now.open)} to do`}</p>
              <ButtonLink href={`/snow/${going.id}`} variant="primary" className="w-full">Open the storm</ButtonLink>
              <p className="mt-2 text-xs text-ink-soft">Still snowing? Update the depth or add a push there.</p>
              <details key={going.id} open={!!sp.error} className="group mt-3 border-t border-line-soft pt-1">
                <summary className="flex min-h-11 list-none items-center justify-between gap-2 text-sm font-semibold text-blue hover:text-blue-deep">Start another storm<ChevronDown className="size-4 transition group-open:rotate-180" aria-hidden /></summary>
                <form action={stormCreate} className="space-y-3 pb-1">
                  <Notice tone="warn">{now.open > 0 ? <>{going.name} has <span className="tabular-nums">{figure(now.open)}</span> stop{now.open === 1 ? "" : "s"} still to do. Another storm can book the same driveways again, and clients who get storm messages hear from us again.</> : <>{going.name} isn’t finished. Another storm books a new round, and clients who get storm messages hear from us again.</>}</Notice>
                  {depthFields}
                  <AnotherStorm />
                  <Button variant="secondary" className="w-full">Start another storm</Button>
                </form>
              </details>
            </Card>
          ) : (
            <Card title="It’s snowing">
              <form action={stormCreate} className="space-y-3">
                {depthFields}
                <Button className="w-full">Start storm</Button>
                <p className="text-xs text-ink-soft">Creates today’s visits for every plan whose trigger this meets, plus one-time bookings waiting for snow.</p>
              </form>
            </Card>
          )}
        </div>
        <div className="space-y-5 lg:col-span-2 lg:col-start-1 lg:row-span-2 lg:row-start-1">
          <Card title="Storms" actions={storms.length > 0 && <span className="text-xs font-medium tabular-nums text-ink-soft">{figure(storms.length)} storm{storms.length === 1 ? "" : "s"}</span>}>
            {storms.length ? (
              <ul className="-my-1 divide-y divide-line-soft">
                {shownStorms.map((s) => { const p = visitProgress(s.visits); return (
                  <li key={s.id}>
                    <Link href={`/snow/${s.id}`} className={row}>
                      <span className="min-w-0"><span className="font-semibold group-hover:text-blue-deep">{s.name}</span>
                        <span className="block text-sm tabular-nums text-ink-soft">{depthWords(s)} · {figure(p.done)} of {figure(p.total)} done{s.pushCount > 1 ? ` · ${s.pushCount} pushes` : ""}</span></span>
                      <Badge tone={STORM[s.status][1]}>{STORM[s.status][0]}</Badge>
                    </Link>
                  </li>
                ); })}
              </ul>
            ) : <Empty>No storms yet this season. When it snows, enter the depth under “It’s snowing” to start one.</Empty>}
            {storms.length > CAP && <Link href={listHref({ all: !allStorms })} scroll={false} className={moreCls}>{allStorms ? "Show the latest 10" : <span className="tabular-nums">Show all {figure(storms.length)} storms</span>}</Link>}
          </Card>
          <Card title="Every-snowfall plans" actions={plans.length > 0 && <span className="text-xs font-medium tabular-nums text-ink-soft">{figure(active.length)} active{plans.length > active.length ? ` · ${(plans.length - active.length).toLocaleString("en-CA")} paused` : ""}</span>}>
            {plans.length ? (
              <ul className="-my-1 divide-y divide-line-soft">
                {shownPlans.map((p) => (
                  <li key={p.id}>
                    <Link href={`/jobs/${p.id}`} className={`${row} text-sm max-sm:flex-col max-sm:items-stretch max-sm:gap-0.5`}>
                      <span className="min-w-0"><span className="font-semibold group-hover:text-blue-deep">{clientName(p.client)}</span><span className="block text-ink-soft">{p.property.formatted}</span></span>
                      <span className="flex shrink-0 gap-x-3 gap-y-1 max-sm:flex-wrap max-sm:items-center max-sm:justify-between sm:flex-col sm:items-end">
                        <span className="tabular-nums sm:text-right">{p.triggerCm ?? season?.defaultTriggerCm} cm · {p.snowBillingMode === "SEASONAL"
                          ? `${cad(p.seasonalPriceCents ?? 0)} season · ${p.invoices.length}/${p.seasonalInstalments ?? 1} paid${p.addonsIncluded ? "" : addons(p)}`
                          : `${parseTiers(p.depthTiers).length ? "from " : ""}${cad(p.pricePerPushCents ?? 3000)}${p.snowBillingMode === "PER_EVENT" ? " per storm" : ""}${addons(p)}`}</span>
                        {p.planPausedAt ? <Badge tone="amber">Paused</Badge> : p.property.community && <span className="text-xs text-ink-soft">{p.property.community.name}</span>}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            ) : <Empty>No plans yet. Every-snowfall bookings land here.</Empty>}
            {plans.length > CAP && <Link href={listHref({ plans: !allPlans })} scroll={false} className={moreCls}>{allPlans ? "Show the first 10" : <span className="tabular-nums">Show all {figure(plans.length)} plans</span>}</Link>}
          </Card>
        </div>
        <div className="space-y-5 lg:col-start-3 lg:row-start-2">
          <Card title="Snow pricing">
            {sp.saved === "pricing" && <Notice tone="good">Saved.</Notice>}
            {/* The tier rows are built for a wide form; in this side column they stack and their boxes narrow to fit. */}
            <KeepForm action={saveSnowPricing} className="space-y-3 lg:[&_fieldset>div]:grid-cols-1! lg:[&_fieldset_input]:w-16!">
              <DepthTierFields tiers={settings.depthTiers} hint="What a new plan starts with; each plan keeps its own copy, changed on its plan card. Plans you already have are not touched, and online bookings stay at the flat price the client saw." />
              <Field label="Billable return visit (% of the plan’s clearing price)" hint="A return visit is one more trip on the same storm (the city plough buried the driveway end). When you add one you choose included (no charge) or billable at this share of the plan’s base price.">
                <Input name="returnVisitPct" type="number" inputMode="numeric" min={0} max={200} step={1} defaultValue={settings.returnVisitPct} className="w-28!" />
              </Field>
              <Button variant="secondary" className="w-full">Save snow pricing</Button>
            </KeepForm>
          </Card>
          <Card title="Plan renewals">
            {sp.renewals === "0" ? <Notice>No new renewal emails to send: everyone here has already been asked, opted out, or has no working email.</Notice>
              : sp.renewals != null && <Notice tone="good"><span className="tabular-nums">{figure(Number(sp.renewals))}</span> renewal email{sp.renewals === "1" ? "" : "s"} queued.</Notice>}
            <p className="text-sm text-ink-soft">{renewTarget ? <>Email everyone who had a plan before but isn’t on <span className="font-semibold text-navy">{renewTarget.name}</span> yet (<span className="tabular-nums">{figure(renewCount)}</span>). They renew in one tap from their page.</> : "Set up next season in Settings first."}</p>
            {renewTarget && renewCount > 0 && <form action={sendRenewals} className="mt-3"><Button variant="secondary" className="w-full">Send renewal emails</Button></form>}
          </Card>
        </div>
      </div>
    </>
  );
}
