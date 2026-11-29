// Settings › Snow seasons.
import { requireOwner } from "@/server/auth";
import Link from "next/link";
import { KeepForm } from "@/components/keep-form";
import { AutomationForm } from "@/components/settings/automation-form";
import { SettingsBody } from "@/components/settings/page";
import { Button, Card, Field, Input } from "@/components/ui";
import { dateOnly } from "@/server/dates";
import { business, businessId, db } from "@/server/db";
import { parseSettings } from "@/server/settings";
import { saveSeason } from "../actions";

export const metadata = { title: "Snow seasons" };

export default async function SnowSettings({ searchParams }: PageProps<"/settings/snow">) {
  await requireOwner();
  const sp = await searchParams;
  const seasons = await db.season.findMany({ where: { businessId: await businessId() }, orderBy: { startsOn: "desc" } });
  const settings = parseSettings((await business()).settings);
  return (
    <SettingsBody title="Snow seasons" sub={<>A season is the stretch a snow plan covers. The trigger is the snowfall, in centimetres, that calls for a clearing. Depth prices are on the <Link href="/snow" className="font-semibold text-blue hover:text-blue-deep">Snow page</Link>.</>} sp={sp}>
      <Card>
              <div className="-mt-4 divide-y divide-line-soft">
                {[...seasons, null].map((se) => (
                  <KeepForm key={se?.id ?? "new"} action={saveSeason} className="grid items-end gap-3 py-4 last:pb-0 sm:grid-cols-[minmax(0,2fr)_minmax(0,1.2fr)_minmax(0,1.2fr)_6rem_auto]">
                    <input type="hidden" name="id" value={se?.id ?? ""} />
                    <Field label={se ? "Season" : "New season"}><Input name="name" defaultValue={se?.name ?? ""} placeholder="Winter 2027–28" required /></Field>
                    <Field label="Starts"><Input name="startsOn" type="date" defaultValue={dateOnly(se?.startsOn) ?? ""} required className="tabular-nums" /></Field>
                    <Field label="Ends"><Input name="endsOn" type="date" defaultValue={dateOnly(se?.endsOn) ?? ""} required className="tabular-nums" /></Field>
                    <Field label="Trigger (cm)"><Input name="defaultTriggerCm" type="number" min={0} max={50} defaultValue={se?.defaultTriggerCm ?? 2} className="tabular-nums" /></Field>
                    <div><Button variant="secondary">{se ? "Save" : "Add season"}</Button></div>
                  </KeepForm>
                ))}
              </div>
      </Card>
      <AutomationForm title="Long storms" keys={["stormDays"]} settings={settings} back="/settings/snow" />
    </SettingsBody>
  );
}
