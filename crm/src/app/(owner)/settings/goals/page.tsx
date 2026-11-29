// Team goals: minutes per stop to aim for (snow by driveway size, and other work) and the share of stops done within
// the property's usual time. What the business actually does is offered beside each box ("Use 15"), never filled in. Read by ops/pace.ts.
import Link from "next/link";
import { requireOwner } from "@/server/auth";
import { DetailHeader } from "@/components/detail-header";
import { Flash } from "@/components/flash";
import { KeepForm } from "@/components/keep-form";
import { Saved } from "@/components/settings/fields";
import { UseSuggestion } from "@/components/settings/use-suggestion";
import { Button, Card, Field, FormActions, Input } from "@/components/ui";
import { todayLocal } from "@/server/dates";
import { business, businessId } from "@/server/db";
import { MIN_STOPS, WITHIN_GRACE, type PaceGroup } from "@/server/ops/pace";
import { paceSuggestions } from "@/server/ops/profit";
import { parseSettings } from "@/server/settings";
import { saveGoals } from "../actions";

export const metadata = { title: "Team goals" };

const MINUTES: [key: "goalSnowStandardMin" | "goalSnowLargeMin" | "goalSnowOversizedMin" | "goalOtherMin", group: PaceGroup, label: string][] = [
  ["goalSnowStandardMin", "SNOW_STANDARD", "Snow, standard driveway"], ["goalSnowLargeMin", "SNOW_LARGE", "Snow, large driveway"],
  ["goalSnowOversizedMin", "SNOW_OVERSIZED", "Snow, oversized driveway"], ["goalOtherMin", "OTHER", "Other work"],
];

export default async function GoalSettings({ searchParams }: PageProps<"/settings/goals">) {
  await requireOwner();
  const sp = await searchParams;
  const settings = parseSettings((await business()).settings);
  const actual = await paceSuggestions(await businessId(), todayLocal());
  // What a box says about its number: what real stops suggest, or that there is nothing to go on.
  const hint = (saved: number | null, suggested: number | null | undefined, n: number, unit: string) =>
    `${suggested != null ? `Your last 12 months: ${suggested}${unit} over ${n.toLocaleString("en-CA")} stops.` : n ? `Only ${n} timed stop${n === 1 ? "" : "s"} in the last 12 months: not enough to suggest one (${MIN_STOPS} needed).` : "No timed stops of this kind in the last 12 months."}`
    + (saved == null ? " No goal set." : "");
  // The box holds only a saved goal. A suggestion is its placeholder and a button that types it in: an untouched box saves no goal.
  const box = (name: (typeof MINUTES)[number][0] | "goalWithinUsualPct", suggested: number | null | undefined, max: number) => (
    <span className="flex items-center gap-2">
      <Input name={name} type="number" inputMode="numeric" min={1} max={max} defaultValue={settings[name] ?? ""} placeholder={suggested != null ? String(suggested) : undefined} className="max-w-28 tabular-nums" />
      {suggested != null && settings[name] !== suggested && <UseSuggestion name={name} value={suggested} />}
    </span>
  );
  return (
    <>
      <DetailHeader back={{ href: "/settings", label: "Settings" }} title="Team goals" sub="What the team aims for at a stop. Used on the Team pace report and, in plain words with no money, on each person’s own time page." />
      <Flash error={sp.error} />
      <Saved when={!!sp.saved} />
      <KeepForm action={saveGoals} className="grid gap-5 lg:grid-cols-2">
        <Card title="Minutes per stop">
          <p className="mb-3 max-w-[70ch] text-sm text-ink-soft">Minutes on site, Arrived to Done. A property with three timed visits is measured against its own usual time instead, so these mostly cover new addresses. Leave a box blank for no goal.</p>
          <div className="space-y-3">
            {MINUTES.map(([key, group, label]) => {
              const a = actual.groups[group];
              return <Field key={key} label={label} hint={hint(settings[key], a?.median, a?.n ?? 0, " min")}>{box(key, a?.median, 240)}</Field>;
            })}
          </div>
        </Card>
        <Card title="Stops finished within the usual time">
          <p className="mb-3 max-w-[70ch] text-sm text-ink-soft">The fair one: each stop is compared with what that property usually takes, so a big driveway isn’t a slow person. “Within” allows {WITHIN_GRACE} minutes over, because the usual time is an average.</p>
          <Field label="Share of stops (%)" hint={hint(settings.goalWithinUsualPct, actual.all.withinPct, actual.all.withUsual, "%")}>
            {box("goalWithinUsualPct", actual.all.withinPct, 100)}
          </Field>
          <p className="mt-4 text-sm text-ink-soft">See how it is going on <Link href="/reports/staff-pace?range=month" className="font-semibold text-blue hover:text-blue-deep">Team pace</Link>. Hourly costs are on each person’s page (Settings, People).</p>
        </Card>
        <FormActions className="lg:col-span-2"><Button>Save goals</Button></FormActions>
      </KeepForm>
    </>
  );
}
