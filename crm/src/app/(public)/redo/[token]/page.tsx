// Not happy with a visit? The client says what wasn't right and picks when we come back, at no charge.
import { Cta, Done, Help, LinkProblem, PageTitle, tap } from "@/components/public/kit";
import { KeepForm } from "@/components/keep-form";
import { Card, inputCls } from "@/components/ui";
import { redoTimes } from "@/server/booking/slots";
import { dateOnly, prettyDate } from "@/server/dates";
import { db } from "@/server/db";
import { env } from "@/server/env";
import { loadForRedo, OPEN_REDO, REDO_HOURS, redoRefusal } from "@/server/ops/redo";
import { getSettings } from "@/server/settings";
import { childToken, peekToken } from "@/server/tokens";
import { arrivalWords, windowHint } from "@/server/windows";
import { bookMyRedo } from "./actions";

export const metadata = { title: { absolute: "Book a free redo · etc." }, robots: { index: false } };

export default async function Redo({ params }: PageProps<"/redo/[token]">) {
  const { token } = await params;
  const t = await peekToken(db, token, ["VISIT_REPORT"]);
  const v = t.ok && t.token.visitId ? await loadForRedo({ id: t.token.visitId, job: { clientId: t.token.clientId ?? "" } }) : null;
  if (!v) return <LinkProblem title="This link has expired">Give us a call or text and we’ll make it right.</LinkProblem>;
  const settings = await getSettings(db, v.businessId);
  const help = <Help phone={env.phone} email={env.helpEmail} />;
  const what = v.job.kind === "SNOW_PLAN" ? "Snow clearing" : v.job.title;
  const booked = v.redos.find((r) => OPEN_REDO.includes(r.state));
  if (booked) {
    const when = booked.scheduledDate && `${prettyDate(dateOnly(booked.scheduledDate))}${arrivalWords(booked, settings.arrivalWindows)}`;
    const change = when && booked.state === "SCHEDULED" ? await childToken(db, t.token!, "VISIT_CONFIRM", { clientId: v.job.clientId, visitId: booked.id }) : null;
    return (
      <>
        <Done page title={when ? `Your redo is booked for ${when.replace(/\.$/, "")}.` : "Got it. We’ll be in touch with a time."}>
          <p>{what} at {v.property.formatted}.</p>
          <p className="mt-1">There’s no charge. We’re sorry we missed it the first time.</p>
        </Done>
        {change && <p className="mt-5"><a href={`/c/${change}`} className={tap("secondary", "w-full sm:w-auto")}>Change the time</a></p>}
        {help}
      </>
    );
  }
  const no = settings.clientRedo ? redoRefusal(v, "client") : "Redos can’t be booked online right now";
  if (no) return <><LinkProblem title="Not happy with this visit?">{no}. Call or text us and we’ll sort it out.</LinkProblem>{help}</>;
  const { days, windows } = await redoTimes(v.businessId);
  const dayLabel = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-CA", { weekday: "long", month: "short", day: "numeric", timeZone: "UTC" });
  return (
    <>
      <PageTitle eyebrow={`${what} · ${prettyDate(dateOnly(v.scheduledDate))}`} title="We’ll come back and make it right" sub={`We’re sorry. Tell us what wasn’t right and pick a time. There’s no charge. You can book this up to ${REDO_HOURS} hours after the visit.`} />
      <KeepForm action={bookMyRedo} className="grid gap-5">
        <input type="hidden" name="t" value={token} />
        <Card title="What wasn’t right?">
          <textarea name="reason" required minLength={3} rows={3} maxLength={1000} aria-label="What wasn’t right?" placeholder="e.g. The walkway to the side door was missed" className={inputCls} />
        </Card>
        <Card title="When should we come back?">
          <fieldset className="space-y-1">
            <legend className="sr-only">When should we come back?</legend>
            {days.map((d) => (
              <details key={d.date} className="border-b border-line-soft last:border-b-0">
                <summary className="py-3.5 font-semibold tabular-nums">{dayLabel(d.date)}</summary>
                <div className="flex flex-wrap gap-2 pb-4">
                  {windows.filter((w) => d.windows.includes(w.key)).map((w) => (
                    <label key={w.key} className="inline-flex min-h-11 items-center gap-2 rounded-full border border-line bg-white px-4 font-semibold has-checked:border-blue has-checked:bg-blue/5">
                      <input type="radio" name="slot" value={`${d.date}|${w.key}`} className="size-5" /> {w.label} <span className="font-normal text-ink-soft tabular-nums">{windowHint(w)}</span>
                    </label>
                  ))}
                </div>
              </details>
            ))}
            <label className="flex min-h-11 items-center gap-2 font-semibold"><input type="radio" name="slot" value="|" defaultChecked={!days.length} className="size-5" /> {days.length ? "None of these work: contact me with a time" : "Contact me with a time"}</label>
          </fieldset>
        </Card>
        <Cta>Book my free redo</Cta>
      </KeepForm>
      {help}
    </>
  );
}
