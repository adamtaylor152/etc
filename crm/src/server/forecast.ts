// Calgary snow forecast from MET Norway (free, no key; credit "MET Norway", CC BY 4.0). Port of server.py's
// trim_forecast() + cache, plus a per-day snow total using the same 10:1 rule as the marketing site.
import { TZDate } from "@date-fns/tz";
import { format } from "date-fns";
import { TZ } from "./dates";

const URL_ = "https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=51.0447&lon=-114.0719";
const TTL = 30 * 60_000;
export type Period = { t: string; h: number; s: string; p: number; a: number | null };
type Raw = { properties: { timeseries: { time: string; data: Record<string, { summary?: { symbol_code: string }; details?: { precipitation_amount?: number; air_temperature?: number } }> }[] } };

/** Non-overlapping periods: hourly near-term, 6-hourly later. */
export function trimForecast(input: unknown): Period[] {
  const raw = input as Raw;
  const out: Period[] = [];
  let covered: number | null = null;
  for (const e of raw.properties.timeseries) {
    const t = Date.parse(e.time);
    if (covered && t < covered) continue;
    for (const [key, hrs] of [["next_1_hours", 1], ["next_6_hours", 6]] as const) {
      const d = e.data[key];
      if (d?.summary) {
        out.push({ t: e.time, h: hrs, s: d.summary.symbol_code, p: d.details?.precipitation_amount ?? 0, a: e.data.instant?.details?.air_temperature ?? null });
        covered = t + hrs * 3_600_000;
        break;
      }
    }
  }
  return out;
}

/** cm of snow per mm of water. Calgary's cold, dry snow runs well above the textbook 10:1, and forecasts
 *  under-call it, so we use 15:1. ponytail: one fixed ratio; the Reports forecast check says what the
 *  storms actually came in at. Keep public/forecast.js in step. */
export const SNOW_RATIO = 1.5;

/** Days ahead the dashboard and phone assistant look at: MET Norway's whole forecast, same as the homepage cards. */
export const FORECAST_DAYS = 10;

/** Snow cm per Calgary calendar day. */
export function snowByDay(periods: Period[]): { day: string; cm: number; lo: number | null; hi: number | null }[] {
  const days = new Map<string, { cm: number; lo: number | null; hi: number | null }>();
  for (const p of periods) {
    const day = format(new TZDate(Date.parse(p.t), TZ), "yyyy-MM-dd");
    const d = days.get(day) ?? { cm: 0, lo: null, hi: null };
    if (p.s.includes("snow") || p.s.includes("sleet")) d.cm += p.p * SNOW_RATIO;
    if (p.a != null) { d.lo = d.lo == null ? p.a : Math.min(d.lo, p.a); d.hi = d.hi == null ? p.a : Math.max(d.hi, p.a); }
    days.set(day, d);
  }
  return [...days].map(([day, d]) => ({ day, ...d, cm: Math.round(d.cm * 10) / 10 })).sort((a, b) => a.day.localeCompare(b.day));
}

/** The note the scheduler puts on storms it opens from the forecast: only those have a real forecast depth
 *  (a storm started by hand carries what the owner saw outside). */
export const AUTO_NOTE = "Created automatically from the forecast.";

/** How finished, forecast-opened storms measured against their forecast. ratio = the cm-per-mm that would have
 *  matched on the whole. ponytail: forecastCm is the snowiest forecast day, a storm can span two; fine as a trend.
 *  Only storms whose depth was set again after the start count: the depth at the start is snow so far, not the total. */
export function forecastCheck(storms: { id: string; status: string; notes: string | null; forecastCm: number | null; measuredCm: number | null }[], depthUpdated: ReadonlySet<string>) {
  const s = storms.filter((e) => e.status === "COMPLETED" && e.notes === AUTO_NOTE && e.forecastCm && e.measuredCm != null && depthUpdated.has(e.id));
  if (!s.length) return null;
  const f = s.reduce((a, e) => a + e.forecastCm!, 0), m = s.reduce((a, e) => a + e.measuredCm!, 0);
  return { n: s.length, under: s.filter((e) => e.measuredCm! > e.forecastCm!).length, avgDiffCm: Math.round(((m - f) / s.length) * 10) / 10, ratio: Math.round(SNOW_RATIO * (m / f) * 10) };
}

let cache: { at: number; periods: Period[] } | null = null;
export async function forecast(): Promise<Period[] | null> {
  if (cache && Date.now() - cache.at < TTL) return cache.periods;
  try {
    const r = await fetch(URL_, { headers: { "User-Agent": process.env.WEATHER_USER_AGENT ?? "etc-crm/1.0" }, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`MET ${r.status}`);
    cache = { at: Date.now(), periods: trimForecast(await r.json()) };
    return cache.periods;
  } catch (e) {
    console.error("forecast fetch failed", e);
    if (cache) { cache.at = Date.now() - TTL + 5 * 60_000; return cache.periods; } // serve stale, retry in 5 min
    return null;
  }
}
