// Port of validate() / estimate() / service_lines() from the Python site's server.py, except that the services a
// booking may name now come from the price book (passed in, so this file stays pure).
// tests/unit/booking.test.ts pins the same cases as tests/test_server.py.
import { MAX_CARS } from "../billing/charges";
import { money } from "../money";

export const OTHER = "Something else"; // the catch-all: always accepted, always quoted
/** Labels a booking may send: each active + bookable service's booking label (or its name), plus the catch-all. */
export const bookingLabels = (services: { name: string; bookingLabel: string | null }[]) => [...new Set([...services.map((s) => s.bookingLabel || s.name), OTHER])];
export const PLANS = ["One-time visit", "Every snowfall"] as const;
export const PAYMENTS = ["Cash", "e-Transfer"] as const;
export const DRIVE_SIZES = ["Standard", "Large", "Oversized"] as const; // missing = Standard (older forms)
/** "How many cars fit?" as a size: 1–2 Standard, 3 or more Large, "" when they didn't say. Oversized (acreage, lane, shared,
 *  commercial) isn't a car count. The owner's check on the map corrects it before the first visit. Pure, unit-tested. */
export const sizeFromCars = (cars: unknown) => { const n = Math.round(Number(cars)); return n >= 3 ? "Large" : n >= 1 ? "Standard" : ""; };

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const CTRL = /[\x00-\x09\x0b-\x1f\x7f]/g; // everything but \n

export type Booking = {
  name: string; email: string; phone: string; address: string; access: string; notes: string;
  plan: string; payment: string; date: string; services: string[]; icemelt: boolean; estimate: string;
  clearCars: number; // snow shovelling only: cars to clean the snow off, each visit
  size: string; extraWalk: boolean; // snow shovelling only: driveway size and corner lot / long sidewalk
  // optional geo from Places autocomplete (new; ignored if absent or outside Calgary)
  lat: number | null; lng: number | null; placeId: string; postalCode: string;
};

export class BookingError extends Error {}

/** Booking forms only (the phone assistant says the terms line instead). Kept with the request: rawPayload holds the tick, its time and IP. */
export function requireTerms(d: Record<string, unknown>) {
  if (d.acceptTerms !== true) throw new BookingError("please accept our terms to book (if you don't see the box, reload the page)");
}

function text(d: Record<string, unknown>, key: string, limit: number, required = false, multiline = false) {
  let v = d[key] ?? "";
  if (typeof v !== "string") throw new BookingError(`${key} must be text`);
  v = v.replace(CTRL, "").trim();
  if (!multiline) v = (v as string).split(/\s+/).filter(Boolean).join(" ");
  if (required && !v) throw new BookingError(`${key} is required`);
  if ((v as string).length > limit) throw new BookingError(`${key} is too long`);
  return v as string;
}

// Calgary-ish bounding box: reject geo that's obviously wrong rather than trusting the client.
const inCalgary = (lat: number, lng: number) => lat > 50.7 && lat < 51.4 && lng > -114.5 && lng < -113.7;

/** todayLocal = Calgary's YYYY-MM-DD. Python allowed 1 day of slack for timezones; we keep it. allowed = bookingLabels(...),
 *  prices = bookingPrices(...) (the price book), so the estimate says what the job will charge.
 *  known = we can already reach them (a client on their own page, or a caller): they may have no email. */
export function validate(d: Record<string, unknown>, todayLocal: string, allowed: readonly string[], prices: EstimatePrices = SEED_PRICES, known = false): Booking {
  const b = {
    name: text(d, "name", 100, true),
    email: text(d, "email", 200, !known),
    phone: text(d, "phone", 40),
    address: text(d, "address", 300, true),
    access: text(d, "access", 300),
    notes: text(d, "notes", 2000, false, true),
    plan: text(d, "plan", 40),
    payment: text(d, "payment", 20, true),
    date: text(d, "date", 10),
    placeId: text(d, "placeId", 300),
    postalCode: text(d, "postalCode", 10),
  };
  if ((b.email || !known) && !EMAIL_RE.test(b.email)) throw new BookingError("email doesn't look right");
  const services = d.services;
  if (!Array.isArray(services) || !services.length || !services.every((s) => (allowed as readonly unknown[]).includes(s)))
    throw new BookingError("pick at least one service");
  if (!(PAYMENTS as readonly string[]).includes(b.payment)) throw new BookingError("payment must be cash or e-Transfer");
  const uniq = [...new Set(services as string[])];
  const shovel = uniq.includes("Snow shovelling");
  if (shovel && !(PLANS as readonly string[]).includes(b.plan)) throw new BookingError("pick one-time or every snowfall");
  if (!shovel) b.plan = "";
  if (b.date) {
    const parsed = new Date(b.date + "T00:00:00Z");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== b.date)
      throw new BookingError("date doesn't look right");
    const yesterday = new Date(Date.parse(todayLocal + "T00:00:00Z") - 86_400_000).toISOString().slice(0, 10);
    if (b.date < yesterday) throw new BookingError("date is in the past");
  }
  const size = !shovel ? "" : d.size == null || d.size === "" ? "Standard" : String(d.size);
  if (shovel && !(DRIVE_SIZES as readonly string[]).includes(size)) throw new BookingError("pick a driveway size");
  // Not offered (no price for it) = ignored, so a page opened before it was turned off still books.
  const clearCars = !shovel || prices.cars == null || d.clearCars == null || d.clearCars === "" ? 0 : Number(d.clearCars);
  if (!Number.isInteger(clearCars) || clearCars < 0 || clearCars > MAX_CARS) throw new BookingError(`cars to clean off must be 0 to ${MAX_CARS}`);
  const lat = typeof d.lat === "number" ? d.lat : null;
  const lng = typeof d.lng === "number" ? d.lng : null;
  const geoOk = lat != null && lng != null && inCalgary(lat, lng);
  const out: Booking = {
    ...b, services: uniq, icemelt: shovel && d.icemelt === true, clearCars, estimate: "", size, extraWalk: shovel && size !== "Oversized" && d.extraWalk === true,
    lat: geoOk ? lat : null, lng: geoOk ? lng : null,
  };
  out.estimate = estimate(out, prices);
  return out;
}

/** What a booking estimate is built from, in cents: the price book's snow rows (snowPrices) and ice melt. */
export type EstimatePrices = { once: Record<"STANDARD" | "LARGE", number>; push: Record<"STANDARD" | "LARGE", number>; walk: number; iceMelt: number; cars?: number | null }; // cars: per car; none = not offered
/** The price book as first seeded (and snowPrices' fallbacks): only for callers with no price book to hand. */
export const SEED_PRICES: EstimatePrices = { once: { STANDARD: 3500, LARGE: 5000 }, push: { STANDARD: 3000, LARGE: 4500 }, walk: 1000, iceMelt: 500 };

/** Prices are tax included. Shovelling has a fixed price by driveway size (oversized is quoted); everything else is quoted. Pure, unit-tested. */
export function estimate(b: Pick<Booking, "services" | "plan" | "icemelt"> & Partial<Pick<Booking, "size" | "extraWalk" | "clearCars">>, prices: EstimatePrices = SEED_PRICES): string {
  const quoted = b.services.filter((s) => s !== "Snow shovelling");
  if (!b.services.includes("Snow shovelling") || b.size === "Oversized") return "Quote";
  const plan = b.plan === "Every snowfall";
  const base = (plan ? prices.push : prices.once)[b.size === "Large" ? "LARGE" : "STANDARD"];
  return money(base + (b.icemelt ? prices.iceMelt : 0) + (b.extraWalk ? prices.walk : 0) + (b.clearCars ?? 0) * (prices.cars ?? 0)) + (plan ? " / snowfall" : "") + (quoted.length ? " + quote" : "");
}

/** The price words the booking forms show beside each choice, from the same prices as the estimate. Pure, unit-tested. */
export function priceLabels(p: EstimatePrices, plan: boolean) {
  const off = p.once.STANDARD - p.push.STANDARD, rate = plan ? p.push : p.once;
  return {
    from: `from ${money(Math.min(p.once.STANDARD, p.push.STANDARD))}`,
    planOff: off > 0 ? `${money(off)} off every time` : null,
    large: rate.LARGE > rate.STANDARD ? ` (+${money(rate.LARGE - rate.STANDARD)})` : "",
    walk: `+${money(p.walk)}`, iceMelt: `+${money(p.iceMelt)}`, cars: p.cars != null ? `+${money(p.cars)} a car` : null,
  };
}

/** For the crew: what to do at the stop. */
export const carsWords = (n: number) => `clean off ${n} car${n === 1 ? "" : "s"}`;
/** The same as an add-on in a list a client reads ("ice melt, 2 cars cleaned off"): the words the price-change page and the hub use. */
export const carsAddOn = (n: number) => `${n} car${n === 1 ? "" : "s"} cleaned off`;
/** The shovelling add-ons on a booking, in words. Pure, unit-tested. */
export const addOnWords = (b: Partial<Pick<Booking, "icemelt" | "extraWalk" | "clearCars">>) =>
  [b.extraWalk && "extra sidewalk", b.icemelt && "ice melt", b.clearCars && carsAddOn(b.clearCars)].filter((w): w is string => !!w);
export function serviceLines(b: Pick<Booking, "services" | "plan" | "icemelt"> & Partial<Pick<Booking, "size" | "extraWalk" | "clearCars">>): string[] {
  const size = b.size && b.size !== "Standard" ? `, ${b.size.toLowerCase()} driveway` : "";
  return b.services.map((s) => (s === "Snow shovelling" ? `${s} (${b.plan}${size}${addOnWords(b).map((w) => `, + ${w}`).join("")})` : s));
}

export function whenText(b: Pick<Booking, "date" | "plan">): string {
  return b.date || (b.plan === "Every snowfall" ? "after every snowfall" : "as soon as possible");
}

/** The same when the crew has already passed the address today, so the first visit is the next day (ops/auto-insert.ts). `day`: "Mon, Nov 30". */
export function tomorrowText(b: Pick<Booking, "plan">, day: string): string {
  return `${b.plan === "Every snowfall" ? "after every snowfall. First visit " : ""}tomorrow (${day}): the crew has already been through your area today`;
}

/** The same when the address's every-snowfall plan stop was already done this round, so a one-time shovel waits (ops/storms.ts stillCleared). */
export function waitText(phone: string): string {
  return `the next snowfall: we’ve already cleared your driveway for this one. To have us back sooner, call us at ${phone}`;
}

/** "Book this again": a past job's services as labels that can still be booked (the catch-all when none can).
 *  services = the active + bookable price book, as for bookingLabels. */
export function reorderLabels(job: { requested: string[]; lines: string[]; title: string }, services: { name: string; bookingLabel: string | null }[]): string[] {
  const allowed = bookingLabels(services);
  const label = (s: string) => {
    if (allowed.includes(s)) return s;
    if (s.startsWith("Snow shovelling")) return "Snow shovelling"; // the size and plan variants all book as one service
    const sv = services.find((x) => x.name === s);
    return sv ? sv.bookingLabel || sv.name : null;
  };
  const out = [...new Set((job.requested.length ? job.requested : [...job.lines, job.title]).map(label))].filter((l): l is string => !!l && l !== OTHER && allowed.includes(l));
  return out.length ? out : [OTHER];
}
