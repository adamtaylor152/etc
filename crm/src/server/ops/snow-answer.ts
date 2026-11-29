// "How much snow are we getting, and will you come?": the forecast in centimetres, and what it means for this caller's plan.
// Visits come from the depth measured when the owner starts a storm, not from the forecast, so the answer is always "if it
// comes in as forecast". Same forecast and the same trigger rule as the owner's snow alert.
import { localParts } from "../availability";
import { addDays, dateOnly, prettyDate, todayLocal, toDbDate } from "../dates";
import { db } from "../db";
import { FORECAST_DAYS, snowByDay, SNOW_RATIO, type Period } from "../forecast";
import { plansTriggered } from "../snow/select";

const SOME_CM = 0.5, DAYS = FORECAST_DAYS;
/** "less than a centimetre", "about 1 centimetre", "about 4 centimetres". Pure. */
export const sayCm = (cm: number) => (Math.round(cm) < 1 ? "less than a centimetre" : `about ${Math.round(cm)} centimetre${Math.round(cm) === 1 ? "" : "s"}`);
/** "today", "tomorrow", "on Saturday", or "on Sunday, December 6" a week or more out (the weekday alone would mean this week). Pure. */
export const spokenDay = (date: string, today: string) =>
  date === today ? "today" : date === addDays(today, 1) ? "tomorrow"
    : `on ${new Date(`${date}T12:00:00Z`).toLocaleDateString("en-CA", date > addDays(today, 6) ? { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" } : { weekday: "long", timeZone: "UTC" })}`;

const PARTS: [string, number, number][] = [["overnight", 0, 6], ["in the morning", 6, 12], ["in the afternoon", 12, 18], ["in the evening", 18, 24]];
/** When most of a day's snow falls, if it's mostly in one part of it. Pure. */
function whenMost(periods: Period[], day: string) {
  const by = new Map<string, number>();
  let all = 0;
  for (const p of periods) {
    if (!p.s.includes("snow") && !p.s.includes("sleet")) continue;
    const l = localParts(new Date(p.t));
    if (l.date !== day || p.h > 6) continue;
    const part = PARTS.find(([, from, to]) => l.min / 60 >= from && l.min / 60 < to)![0];
    by.set(part, (by.get(part) ?? 0) + p.p * SNOW_RATIO);
    all += p.p * SNOW_RATIO;
  }
  const [top] = [...by].sort((a, b) => b[1] - a[1]);
  return top && top[1] >= all * 0.6 ? top[0] : null;
}

/** The coming days' snow (the whole forecast): each snowy day, and runs of snowy days added up (a storm is measured as a whole). Pure, unit-tested. */
export function snowWeek(periods: Period[], today: string) {
  const days = snowByDay(periods).filter((d) => d.day >= today && d.day <= addDays(today, DAYS - 1) && d.cm >= SOME_CM);
  const runs: { from: string; to: string; cm: number; peak: number }[] = [];
  for (const d of days) {
    const last = runs[runs.length - 1];
    if (last && addDays(last.to, 1) === d.day) { last.to = d.day; last.cm += d.cm; last.peak = Math.max(last.peak, d.cm); }
    else runs.push({ from: d.day, to: d.day, cm: d.cm, peak: d.cm });
  }
  return { days: days.map((d) => ({ ...d, most: whenMost(periods, d.day) })), runs };
}
type Week = ReturnType<typeof snowWeek>;

/** "about 4 centimetres on Monday, mostly overnight, and less than a centimetre on Thursday". Pure, unit-tested. */
export function snowWords(w: Week, today: string) {
  const each = w.days.map((d) => `${sayCm(d.cm)} ${d.day === today ? "still to come today" : spokenDay(d.day, today)}${d.most ? `, mostly ${d.most}` : ""}`);
  if (!each.length) return "No snow in the forecast for Calgary for the next 10 days.";
  const list = each.length === 1 ? each[0] : `${each.slice(0, -1).join("; ")}; and ${each[each.length - 1]}`;
  const longest = w.runs.filter((r) => r.from !== r.to).map((r) => `${sayCm(r.cm)} in all ${spokenDay(r.from, today)} to ${spokenDay(r.to, today).replace(/^on /, "")}`);
  return `Forecast for Calgary: ${list}.${longest.length ? ` That's ${longest.join(", and ")}.` : ""}`;
}

/** Would the plan come? One day is enough, a run of days might be, or not. Pure, unit-tested. */
export function planWords(w: Week, trigger: number, today: string) {
  const at = `${trigger} centimetre${trigger === 1 ? "" : "s"}`;
  if (trigger <= 0) return w.days.length ? `comes after any snowfall, so yes, if it snows as forecast ${spokenDay(w.days[0].day, today)}` : "comes after any snowfall; none is in the forecast";
  const day = w.days.find((d) => Math.floor(d.cm) >= trigger);
  if (day) return `comes at ${at}, so yes, if it comes in as forecast ${spokenDay(day.day, today)}`;
  const run = w.runs.find((r) => Math.floor(r.cm) >= trigger);
  if (run) return `comes at ${at}; no single day is forecast to reach that, but together it might, so it depends on what falls`;
  return w.days.length ? `comes at ${at}; the forecast doesn't reach that, so not unless more falls` : `comes at ${at}; no snow is in the forecast`;
}

/** The whole answer for this caller (or the general one). `place` words an address. */
export async function snowAnswer(businessId: string, clientId: string | null, periods: Period[], place: (formatted: string) => string, today = todayLocal()) {
  const week = snowWeek(periods, today);
  const now = toDbDate(today);
  const season = await db.season.findFirst({ where: { businessId, startsOn: { lte: now }, endsOn: { gte: now } }, orderBy: { startsOn: "desc" } });
  const storm = await db.snowEvent.findFirst({ where: { businessId, status: "ACTIVE" }, orderBy: { activatedAt: "desc" }, select: { measuredCm: true } });
  const [plans, waiting] = clientId ? await Promise.all([
    db.job.findMany({ where: { businessId, clientId, kind: "SNOW_PLAN", closedAt: null, ...(season ? { seasonId: season.id } : {}) }, include: { property: { select: { formatted: true } } } }),
    // One-time shovels waiting for snow: they go with the first storm on or after their day.
    db.visit.findMany({ where: { businessId, snowEventId: null, state: "SCHEDULED", isRedo: false, job: { clientId, kind: "ONE_OFF", closedAt: null, title: { startsWith: "Snow" } } }, include: { property: { select: { formatted: true } }, job: { select: { sizeHoldAt: true } } } }),
  ]) : [[], []];
  const dflt = season?.defaultTriggerCm ?? 2;
  return {
    forecast: snowWords(week, today),
    ...(storm?.measuredCm != null ? { fallen: `${sayCm(storm.measuredCm)} measured in the storm we're working now.` } : {}),
    // The general rule, for someone with no plan.
    every_snowfall_plan: season ? planWords(week, dflt, today) : "isn't running right now: the season is over or hasn't started",
    ...(clientId ? {
      theirs: [
        ...plans.map((p) => {
          const where = `Every-snowfall plan at ${place(p.property.formatted)}`;
          if (p.planPausedAt) return `${where} is paused, so it won't come until it's turned back on. Offer to start it again (change_plan, resume).`;
          if (p.sizeHoldAt) return `${where} is waiting on their OK of a new price, so it won't come yet. Offer request_callback.`;
          const on = !season || plansTriggered([p], 1000, dflt).length > 0;
          return `${where} ${on ? planWords(week, p.triggerCm ?? dflt, today) : "isn't running"}. It's automatic: they don't need to book.`;
        }),
        ...waiting.map((v) => `One-time shovel at ${place(v.property.formatted)} ${v.job.sizeHoldAt ? "is waiting on their OK of a new price" : v.scheduledDate ? `is booked for ${prettyDate(dateOnly(v.scheduledDate))}` : "is booked for the next snowfall we go out for"}.`),
      ],
    } : {}),
    note: "Say amounts as \"about\". It's a forecast: we go by what actually falls, so say \"if it comes in as forecast\" and never promise a visit. No plan or booking in theirs: offer to book.",
  };
}
