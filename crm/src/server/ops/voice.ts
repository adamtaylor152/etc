// Phone line: ring the owner's cell first; nobody picks up -> Telnyx's AI Assistant answers. The assistant's tools
// (/api/telnyx/assistant/[tool]) call into here. Off until TELNYX_ASSISTANT_ID is set (see crm/docs/voice-assistant.md).
// The caller's number comes from the assistant config (a preset, not the model), and every request is Telnyx-signed.
// ponytail: caller ID is trusted as the account (owner's call: $35 jobs, nobody spoofs a number for snow shovelling).
// A caller on a number we don't have says their account phone or address once (identify), then passes `account`.
import { bookingMenu, bookingPrices, normalizeAddress, placeBooking } from "../booking/create";
import { claimReschedule, clientMovesVisit, publicTimes, redoTimes, rescheduleTimes, slotText } from "../booking/slots";
import { CARS_KEY, carsOn, MAX_CARS } from "../billing/charges";
import { BookingError, bookingLabels, serviceLines, sizeFromCars, validate, whenText, type EstimatePrices } from "../booking/validate";
import { fmtMin, localParts } from "../availability";
import { addDays, dateOnly, dayWord, prettyDate, prettyDateTime, todayLocal, toDbDate } from "../dates";
import { claimConversation, openRecord } from "../conversations";
import { businessId, db } from "../db";
import { enqueue, enqueueSms, kickOutbox } from "../email/outbox";
import { arrival } from "../email/sms-templates";
import { FORECAST_DAYS, forecast, snowByDay } from "../forecast";
import { env } from "../env";
import { limited } from "../http";
import { money } from "../money";
import { clientName } from "../queries";
import { GREET_KNOWN, GREET_NEW, getSettings } from "../settings";
import { TransitionError } from "../status/visit";
import { smsFrom, toE164 } from "../sms";
import { windowHint } from "../windows";
import { logActivity, nextNumber } from "../records";
import { textStopped } from "./calls";
import { callById } from "./call-summary";
import { SIZES, currentCharge } from "./drive-size";
import { updatePlan } from "./jobs";
import { draftFrom, noteAssistant, officeFromAssistant } from "./softphone";
import { bookRedo, REDO_HOURS, redoRefusal } from "./redo";
import { snowAnswer, snowWeek, snowWords, spokenDay } from "./snow-answer";
import { stormStatus } from "./storm-status";
import { adoptTexts, clientByPhone } from "./texts";
import { addOnServices, addVisitExtra } from "./visits";

export const voiceEnabled = () => !!process.env.TELNYX_ASSISTANT_ID;
/** Does the phone line (TeXML) run at all: for the assistant, the browser phone, or both. */
export const phoneLineEnabled = () => voiceEnabled() || !!process.env.TELNYX_SOFTPHONE_CONNECTION_ID;

// ---------- TeXML (pure, unit-tested) ----------
export const esc = (s: string) => s.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]!);
// The AI assistant's own voice (its Telnyx voice settings), for the few things said without it: the default one is robotic.
const VOICE = "Telnyx.Ultra.f786b574-daa5-4673-aa0c-cbe3e8534c02";
export const say = (text: string) => `<Say voice="${VOICE}">${esc(text)}</Say>`;
export const doc = (body: string) => `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`;
export const assistant = (id: string) => doc(`<Connect><AIAssistant id="${esc(id)}"/></Connect>`);

/** After the ring: someone answered, or the caller hung up first -> done. Otherwise `unanswered` (the assistant, or a sorry). */
export function afterDial(dialStatus: string, unanswered: string) {
  return dialStatus === "completed" || dialStatus === "answered" || dialStatus === "canceled" ? doc("<Hangup/>") : unanswered;
}

/** CallLog status for a Dial outcome: answered by us, missed (caller hung up while it rang, or nobody could take it), or the assistant took it. */
export const callStatus = (dialStatus: string, toAssistant = true) => (dialStatus === "completed" || dialStatus === "answered" ? "answered" : dialStatus === "canceled" || !toAssistant ? "missed" : "assistant");

/** Log an inbound call once per CallSid (Telnyx retries callbacks, sometimes at once). Returns the row, new or existing. */
export async function recordCall(form: URLSearchParams, status: string) {
  const sid = form.get("CallSid");
  if (!sid) return null;
  const bid = await businessId(), from = toE164(form.get("From")) ?? form.get("From") ?? "";
  const client = from ? await clientByPhone(bid, from) : null, durationSec = Number(form.get("DialCallDuration")) || null;
  const at = Date.parse(form.get("CallInitiatedAt") ?? ""); // when it started, not when this callback came (after the ring)
  const startedAt = Number.isFinite(at) ? new Date(at) : new Date(Date.now() - (durationSec ?? 0) * 1000);
  const about = await openRecord(db, { businessId: bid, clientId: client?.id, number: toE164(from) });
  const data = { businessId: bid, clientId: client?.id, ...about, providerId: sid, assistantCallId: form.get("CallSidLegacy"), direction: "IN" as const, from, to: smsFrom(), status, durationSec, startedAt };
  // Two deliveries at once both miss the read; the loser's unique-key conflict (P2002) means the row is there: read it.
  return (await db.callLog.findUnique({ where: { providerId: sid } }))
    ?? db.callLog.create({ data }).catch(async (e) => {
      if ((e as { code?: string }).code !== "P2002") throw e;
      return db.callLog.findUniqueOrThrow({ where: { providerId: sid } });
    });
}

// ---------- who's calling ----------
const TYPES: Record<string, string> = {
  st: "street", street: "street", ave: "avenue", av: "avenue", avenue: "avenue", rd: "road", road: "road", blvd: "boulevard", boulevard: "boulevard",
  dr: "drive", drive: "drive", cres: "crescent", crescent: "crescent", ct: "court", court: "court", pl: "place", place: "place", ln: "lane", lane: "lane",
  way: "way", pk: "park", park: "park", gate: "gate", gt: "gate", cir: "circle", circle: "circle", ter: "terrace", terr: "terrace", terrace: "terrace",
  cl: "close", close: "close", mews: "mews", bay: "bay", rise: "rise", grn: "green", green: "green", gr: "grove", grove: "grove", mnr: "manor", manor: "manor",
  ldg: "landing", landing: "landing", pt: "point", point: "point", vw: "view", view: "view", hl: "hill", hill: "hill", hts: "heights", heights: "heights",
  sq: "square", square: "square", tr: "trail", trl: "trail", trail: "trail", link: "link", row: "row", cmn: "common", common: "common", hwy: "highway", highway: "highway",
};
const QUADS: Record<string, string> = { sw: "sw", nw: "nw", ne: "ne", se: "se", southwest: "sw", northwest: "nw", northeast: "ne", southeast: "se" };
const CITY = new Set(["calgary", "ab", "alberta", "canada"]);

const ONES = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const upTo99 = (n: number) => (n < 20 ? ONES[n] : TENS[Math.floor(n / 10)] + (n % 10 ? `-${ONES[n % 10]}` : ""));
/** A house number as people say it: 128 "one twenty-eight", 105 "one oh five", 1204 "twelve oh four", 1200 "twelve hundred". Pure. */
export function sayNumber(d: string): string {
  const n = Number(d);
  if (d[0] === "0" || d.length > 5) return [...d].map((x) => (x === "0" ? "oh" : ONES[Number(x)])).join(" ");
  if (d.length <= 2) return upTo99(n);
  if (d.length === 5) return `${sayNumber(d.slice(0, 3))} ${sayPair(d.slice(3))}`;
  return n % 1000 === 0 ? `${ONES[n / 1000]} thousand` : `${upTo99(Math.floor(n / 100))} ${sayPair(d.slice(-2))}`;
}
const sayPair = (d: string) => (d === "00" ? "hundred" : d[0] === "0" ? `oh ${ONES[Number(d[1])]}` : upTo99(Number(d)));
/**
 * A house number however it was said ("one twenty-eight", "twelve oh four", "1 2 8") back as it's written, so a booking is
 * saved as 128. Anything else is left alone. Pure, unit-tested.
 */
export function writtenNumber(address: string) {
  const s = address.trim().replace(/^(?:\d\s+)+\d(?=[a-z]?\b)/i, (m) => m.replace(/\s+/g, ""));
  const words = s.split(/\s+/), bits: string[] = [];
  let i = 0;
  for (; i < words.length - 1; i++) {
    const parts = words[i].toLowerCase().replace(/,$/, "").split("-");
    const got = parts.map((w) => (w === "oh" || w === "o" ? "0" : w === "hundred" ? "00" : w === "thousand" ? "000" : ONES.includes(w) ? String(ONES.indexOf(w)) : TENS.includes(w) && w ? `${TENS.indexOf(w)}0` : null));
    if (got.some((x) => x === null)) break;
    const n = got as string[], last = bits[bits.length - 1];
    if (n.length === 2 && n[0].length === 2 && n[1].length === 1) bits.push(n[0][0] + n[1]); // twenty-eight
    else if (n.length !== 1) break;
    else if (n[0].length === 1 && n[0] !== "0" && last && /^[2-9]0$/.test(last)) bits[bits.length - 1] = last[0] + n[0]; // twenty eight
    else bits.push(n[0]);
  }
  return i > 0 && bits.length && !["oh", "o", "hundred", "thousand"].includes(words[0].toLowerCase()) ? [bits.join(""), ...words.slice(i)].join(" ") : s;
}
const nth = (n: number) => `${n}${n % 100 > 10 && n % 100 < 14 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
const cap = (w: string) => w[0].toUpperCase() + w.slice(1);
/**
 * An address as people say it: "128 Everwillow Pk SW" is "one twenty-eight Everwillow Park Southwest", and "640 17 Ave NW" is "six
 * forty 17th Avenue Northwest". In a text (not `aloud`) it's "128 Everwillow Park Southwest". Pure, unit-tested.
 */
export function sayAddress(formatted: string, aloud: boolean) {
  const t = formatted.split(",")[0].trim().split(/\s+/);
  const quad = t.length > 2 ? { sw: "Southwest", nw: "Northwest", ne: "Northeast", se: "Southeast" }[t[t.length - 1].toLowerCase().replace(/\W/g, "")] : undefined;
  if (quad) t[t.length - 1] = quad;
  const at = t.length - (QUADS[t[t.length - 1].toLowerCase()] ? 2 : 1), type = at > 1 ? TYPES[t[at].toLowerCase().replace(/\W/g, "")] : undefined;
  if (type) {
    t[at] = cap(type);
    if (at === 2 && /^\d{1,3}$/.test(t[1])) t[1] = nth(Number(t[1])); // a numbered street or avenue
  }
  if (aloud && /^\d+(-\d+)?[A-Za-z]?$/.test(t[0])) t[0] = t[0].split("-").map((d) => d.replace(/^(\d+)([A-Za-z]?)$/, (_, n: string, l: string) => sayNumber(n) + (l && ` ${l.toUpperCase()}`))).join(", ");
  return t.join(" ");
}

/** "123 Everwillow Pk SW, Calgary" -> number, street name words, street type and quadrant (null when not said). Pure. */
function streetParts(addr: string) {
  const t = normalizeAddress(writtenNumber(addr.split(",")[0])).split(" ").map((w) => w.replace(/^(\d+)(?:st|nd|rd|th)$/, "$1")); // "17th Avenue" is 17 Ave
  while (t.length > 1 && CITY.has(t[t.length - 1])) t.pop();
  const quad = t.length > 2 && QUADS[t[t.length - 1]] ? QUADS[t.pop()!] : null;
  const type = t.length > 2 && TYPES[t[t.length - 1]] ? TYPES[t.pop()!] : null;
  return { num: t[0] ?? "", name: t.slice(1).join(" "), type, quad };
}

/** "123 Everwillow Park" said on the phone vs "123 Everwillow Pk SW, Calgary" on file: same house number and the whole
 *  street name; the street type and quadrant too when both have one (Main St is not Main Ave, NE is not NW). Pure, unit-tested. */
export function sameAddress(said: string, onFile: string) {
  const a = streetParts(said), b = streetParts(onFile);
  const agree = (x: string | null, y: string | null) => !x || !y || x === y;
  return /\d/.test(a.num) && a.num === b.num && !!a.name && a.name === b.name && agree(a.type, b.type) && agree(a.quad, b.quad);
}

const HOUR = 3_600_000;
const str = (v: unknown, max = 300) => (typeof v === "string" ? v.trim().slice(0, max) : "");
/** A yes/no the model passed (sometimes as text); undefined when it didn't say. */
const bool = (v: unknown) => (v === true || v === "true" ? true : v === false || v === "false" ? false : undefined);
/** Addresses for the assistant to say: on a call (it has a call id; a text conversation doesn't) the house number is in words. */
const onCall = (callId: string) => callId.startsWith("v3:");
const place = (formatted: string, callId: string) => sayAddress(formatted, onCall(callId));

/** The account: one `identify` handed out (a caller on another number), else the client this number belongs to. */
async function whoIs(businessId: string, caller: string, a: Args) {
  const id = str(a.account, 40);
  return id ? db.client.findFirst({ where: { id, businessId, archivedAt: null } }) : clientByPhone(businessId, caller);
}
const addressesOf = async (clientId: string) =>
  (await db.property.findMany({ where: { clientId }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }], select: { id: true, formatted: true, driveSize: true, extraWalk: true, sizeCheckedAt: true } }));

/** Their every-snowfall plans still running. */
const plansOf = (businessId: string, clientId: string) => db.job.findMany({
  where: { businessId, clientId, kind: "SNOW_PLAN", closedAt: null, season: { endsOn: { gte: toDbDate(todayLocal()) } } }, include: { property: true, lineItems: true },
});
const openPlan = async (businessId: string, clientId: string, propertyId: string) => (await plansOf(businessId, clientId)).some((p) => p.propertyId === propertyId);

// ---------- the greeting (call start) ----------
// ponytail: 10 cm is "a big storm"; tune if callers hear it too often (snowByDay's 1 mm water ≈ 1.5 cm is rough).
export const SNOW_DAYS = FORECAST_DAYS, SOME_CM = 0.5, BIG_CM = 10;
type Outlook = { first: string; big: string | null } | null;

/** The first snowy day in the forecast, and a later big-storm day if one is coming. Pure, unit-tested. */
export function snowOutlook(days: { day: string; cm: number }[], today: string): Outlook {
  const week = days.filter((d) => d.day >= today && d.day <= addDays(today, SNOW_DAYS - 1));
  const first = week.find((d) => d.cm >= SOME_CM);
  if (!first) return null;
  return { first: first.day, big: week.find((d) => d.day > first.day && d.cm >= BIG_CM)?.day ?? null };
}

/** The first big-storm day in the forecast after `after` (a booked one-time visit's day), or null. Pure, unit-tested. */
export function bigStormAfter(days: { day: string; cm: number }[], today: string, after: string) {
  return days.find((d) => d.day > after && d.day >= today && d.day <= addDays(today, SNOW_DAYS - 1) && d.cm >= BIG_CM) ?? null;
}

/** "tomorrow, and it looks like a big storm on Saturday" (or just "tomorrow"). Pure, unit-tested. */
export const snowWhen = (o: NonNullable<Outlook>, today: string) =>
  `${spokenDay(o.first, today)}${o.big ? `, and it looks like a big storm ${spokenDay(o.big, today)}` : ""}`;

/** What the assistant says first: hello, any snow or storm news, the owner's words, and how to reach a person. Pure, unit-tested. */
export function greeting(o: { firstName: string | null; snow: Outlook; storm?: string | null; today: string; city: string; known?: string; fresh?: string; office?: "ring" | "message"; tried?: boolean }) {
  if (o.tried) return "Sorry, nobody could pick up just now. I can take a message and have someone call you back, or help with something else. What would you like?";
  const snow = o.storm ? ` ${o.storm}` : o.snow ? ` Just a heads up, there's snow in the forecast for ${o.city} ${snowWhen(o.snow, o.today)}.` : "";
  const office = o.office === "message" ? " To leave a message for the team, just say \"message\"." : " If you'd prefer to speak to the office, just say \"office\".";
  return o.firstName ? `Hi ${o.firstName}.${snow} ${o.known ?? GREET_KNOWN}${office}` : `Hi, thanks for calling etc.${snow} ${o.fresh ?? GREET_NEW}${office}`;
}

/** Forecast, but never slower than `ms` (Telnyx waits 1.5 s for the whole answer); a slow fetch still warms the cache. */
const quickForecast = (ms: number) => Promise.race([forecast(), new Promise<null>((r) => setTimeout(() => r(null), ms))]);

// The model turns an address back into digits when it repeats one (even one the caller said), and the voice reads 128 as "one
// hundred and twenty-eight". No tool is called before that, so the rule rides along with the call's instructions.
export const HOUSE_NUMBERS = `House numbers: you are on a voice call and the voice reads digits as "one hundred and twenty-eight". So never write a house number in digits, even if the caller or a tool did: write it in words, in pairs, never with "hundred and". `
  + `${["128", "129", "255", "105", "640", "1204"].map((n) => `${n} is "${sayNumber(n)}"`).join(", ")}. Only tool arguments use digits.`;

/** The snow prices in words, for the call's instructions: the model quoted a made-up ice melt price when it had to look them up. Pure, unit-tested. */
export const snowPriceWords = (p: EstimatePrices) =>
  `One-time shovel: ${money(p.once.STANDARD)} for 1 or 2 cars, ${money(p.once.LARGE)} for 3 or more. Every snowfall: ${money(p.push.STANDARD)} for 1 or 2 cars, ${money(p.push.LARGE)} for 3 or more, each time. `
  + `Extras, on top of that, each visit: ice melt ${money(p.iceMelt)}, corner lot or extra sidewalk ${money(p.walk)}${p.cars != null ? `, cleaning the snow off cars ${money(p.cars)} for each car` : ""}. When you offer an extra, say its own price (ice melt is ${money(p.iceMelt)}), never the total with it.`;

/** Telnyx's dynamic variables at call start: {{greeting}} and what the instructions use. Values must be strings. */
export async function callStart(businessId: string, caller: string | null, aloud = true, callId = "") {
  const today = todayLocal();
  const [client, periods, prices] = await Promise.all([caller ? clientByPhone(businessId, caller) : null, quickForecast(600), bookingPrices(db, businessId)]);
  const props = client ? await addressesOf(client.id) : [];
  // Same budget as the forecast: a slow answer is left out rather than holding up the greeting.
  const storm = await Promise.race([stormStatus(businessId, client?.id ?? null, new Date(), (a) => sayAddress(a, aloud)).catch((e) => { console.error("storm status", e); return null; }), new Promise<null>((r) => setTimeout(() => r(null), 600))]);
  const set = await getSettings(db, businessId);
  const snow = periods && set.aiSnow === "on" ? snowOutlook(snowByDay(periods), today) : null;
  // Back from trying the office: nobody picked up (ops/softphone.ts officeFromAssistant).
  const live = callId ? await db.liveCall.findFirst({ where: { businessId, customerSid: callId }, select: { officeTriedAt: true, answeredAt: true } }) : null;
  const tried = !!live?.officeTriedAt && !live.answeredAt && Date.now() - live.officeTriedAt.getTime() < HOUR / 4;
  const city = (props[0] && (await db.property.findUnique({ where: { id: props[0].id }, select: { city: true } }))?.city) || "Calgary";
  return {
    greeting: greeting({ firstName: client?.firstName.trim() || null, snow, storm, today, city, known: set.aiGreetKnown, fresh: set.aiGreetNew, office: set.callOffice, tried }),
    caller_status: client ? "existing client" : "unknown number",
    first_name: client?.firstName.trim() ?? "",
    addresses: props.map((p) => sayAddress(p.formatted, aloud)).join("; "),
    next_snow: periods ? snowWords(snowWeek(periods, today), today) : "not known right now; call snow_forecast",
    storm: storm ?? "no storm being worked right now",
    prices: snowPriceWords(prices),
    office: tried ? "already tried on this call and nobody picked up: offer request_callback" : set.callOffice === "ring" ? "call ring_office" : "not taking calls: offer to take a message with request_callback",
    extra_instructions: [set.aiExtra, TERMS_RULE, aloud && HOUSE_NUMBERS].filter(Boolean).join("\n"),
  };
}

/** Sent with every conversation, so it holds whatever the instructions in Telnyx say. */
export const TERMS_LINE = "Confirming means you accept our standard terms, available on our website.";
const TERMS_RULE = `Booking: when you sum up a booking before calling book, always end the summary with exactly: "${TERMS_LINE}" Call book only after they confirm.`;

// ---------- tools ----------
/** A count the model passed as a number or digits; null when it isn't one. */
const carCount = (v: unknown) => { const n = typeof v === "number" ? v : /^\s*\d{1,3}\s*$/.test(String(v ?? "")) ? Number(v) : NaN; return Number.isFinite(n) ? Math.round(n) : null; };
type Args = Record<string, unknown>;
type Tool = (businessId: string, caller: string, a: Args, callId?: string) => Promise<Record<string, unknown>>;
type Visit = Awaited<ReturnType<typeof upcoming>>[number];
const upcoming = (clientId: string) => db.visit.findMany({
  where: { job: { clientId }, state: { in: ["SCHEDULED", "EN_ROUTE"] }, OR: [{ scheduledDate: null }, { scheduledDate: { gte: toDbDate(todayLocal()) } }] },
  orderBy: { scheduledDate: { sort: "asc", nulls: "last" } }, take: 5, include: { job: true, property: true, assignees: { select: { userId: true } } },
});

/** "On the way now, arriving around 9:00–9:30 a.m." / "between 6:00 a.m. and 11:00 a.m." / snow-plan and anytime wording. */
async function arrivalText(v: Visit) {
  if (v.state === "EN_ROUTE") return `The crew is on the way now${await arrival(v).catch(() => "")}.`;
  if (v.job.kind === "SNOW_PLAN" && !v.isRedo) return "After the snowfall, in route order. They get a text when the crew is on the way, if they're signed up for texts.";
  if (!v.scheduledDate) return "Not on the calendar yet; one-time snow shovelling comes after the next snowfall.";
  if (!v.anytime && v.startAt && v.endAt) return `Between ${fmtMin(localParts(v.startAt).min)} and ${fmtMin(localParts(v.endAt).min)}.`;
  return "Any time that day.";
}

export const tools: Record<string, Tool> = {
  /** Who's calling (the greeting already has this; for when it didn't load). */
  async lookup_caller(bid, caller, _a, callId = "") {
    const c = await clientByPhone(bid, caller);
    return c ? { known: true, first_name: c.firstName, addresses: (await addressesOf(c.id)).map((p) => place(p.formatted, callId)) } : { known: false };
  },

  /** An existing client calling from a number we don't have: find them by their account phone or their address. */
  async identify(bid, caller, a, callId = "") {
    // The one limit here: it stops someone guessing addresses to see other people's accounts. They can still book.
    if (await limited(`voice-identify:${caller}`, 10, HOUR)) return { error: "Too many tries. Book them as a new client." };
    const phone = toE164(str(a.phone, 40)), said = writtenNumber(str(a.address));
    let client: { id: string; firstName: string } | null = phone ? await clientByPhone(bid, phone) : null;
    if (!client && said) {
      const hits = (await db.property.findMany({ where: { businessId: bid, client: { archivedAt: null } }, select: { formatted: true, client: true } })).filter((p) => sameAddress(said, p.formatted));
      const ids = [...new Set(hits.map((h) => h.client.id))];
      const name = str(a.name, 100).toLowerCase();
      const pick = ids.length === 1 ? ids : hits.filter((h) => name && h.client.firstName.toLowerCase() === name.split(" ")[0]).map((h) => h.client.id);
      if (new Set(pick).size === 1) client = hits.find((h) => h.client.id === pick[0])!.client;
      else if (ids.length > 1) return { error: "More than one client at that address. Ask for their first name and call identify again with it." };
    }
    if (!client) return { error: "No account found. Ask for the phone number or address on their account, or offer to book them as a new client." };
    // So this call (and its summary) shows on their timeline.
    const call = await callById(db, bid, callId);
    if (call && !call.clientId) await db.callLog.update({ where: { id: call.id }, data: { clientId: client.id } });
    return { account: client.id, first_name: client.firstName, addresses: (await addressesOf(client.id)).map((p) => place(p.formatted, callId)), note: "Pass this account to every other tool on this call." };
  },

  /** What we do and what it costs (the price book), plus the arrival windows. */
  async services(bid) {
    const [{ list, prices }, s] = await Promise.all([bookingMenu(bid), getSettings(db, bid)]);
    return {
      services: list.map((x) => ({ name: x.label, price: x.price ?? "quoted after a look", about: x.description ?? "" })),
      // By cars, never by size name: "Standard" and "Large" mean nothing to a caller.
      snow_shovelling: {
        ask: ["How many cars fit in your driveway?", "Is it a corner lot, or is there a long stretch of sidewalk?", `Would you like ice melt for ${money(prices.iceMelt)} a visit?`, ...(prices.cars != null ? [`Would you like us to clean the snow off any cars, for ${money(prices.cars)} a car? How many?`] : [])],
        one_time: { "1 or 2 cars": money(prices.once.STANDARD), "3 or more cars": money(prices.once.LARGE) },
        every_snowfall: { "1 or 2 cars": money(prices.push.STANDARD), "3 or more cars": money(prices.push.LARGE) },
        "acreage, back lane, shared or commercial": "quoted after a look",
        add_ons_each_visit: { "corner lot or extra sidewalk": `+${money(prices.walk)}`, "ice melt": `+${money(prices.iceMelt)}`, ...(prices.cars != null ? { "clean the snow off cars": `+${money(prices.cars)} for each car` } : {}) },
      },
      arrival_windows: s.arrivalWindows.map((w) => `${w.label} (${windowHint(w)})`),
    };
  },

  /** What we may say about the business (Settings › Phone assistant). Short enough to hand over whole. */
  async business_info(bid) {
    return { answers: (await getSettings(db, bid)).assistantFacts, note: "Answer only from these. If it isn't covered, say you're not sure and offer request_callback; never guess." };
  },

  /** Open days and arrival windows for the on-site look (any service but snow shovelling). */
  async open_times(bid) {
    const days = await publicTimes(bid);
    const wins = (await getSettings(db, bid)).arrivalWindows;
    return { days: days.filter((d) => d.windows.length).map((d) => ({ date: d.date, day: prettyDate(d.date), windows: d.windows.flatMap((k) => { const w = wins.find((x) => x.key === k); return w ? [{ key: k, label: `${w.label} (${windowHint(w)})` }] : []; }) })).filter((d) => d.windows.length) };
  },

  /** Book a service, same rules as the website form, as often and for as many addresses as they like; the team confirms. Existing clients:
   *  the email on file, if any, and their saved address when it's one of theirs. */
  async book(bid, caller, a, callId = "") {
    const known = await whoIs(bid, caller, a);
    const said = writtenNumber(str(a.address)), matches = known && said ? (await addressesOf(known.id)).filter((p) => sameAddress(said, p.formatted)) : [];
    if (matches.length > 1) return { error: `That could be ${matches.map((p) => place(p.formatted, callId)).join(" or ")}. Ask which one, then call book with that address.` };
    const saved = matches[0];
    const picked = Array.isArray(a.services) ? a.services.map((s) => str(s, 80)) : [];
    // Booking a plan they already have would change nothing, add-ons included.
    if (saved && picked.includes("Snow shovelling") && str(a.plan, 40) === "Every snowfall" && await openPlan(bid, known!.id, saved.id)) {
      return { error: "They already have an every-snowfall plan there. To add ice melt, extra sidewalk or cleaning off cars to it, call add_on. For anything else, call book without Snow shovelling." };
    }
    // Their place: a size checked on the map beats what they say; otherwise their answer, then what we have. Same as the client page.
    const said_size = str(a.size, 20) === "Oversized" ? "Oversized" : sizeFromCars(a.cars) || str(a.size, 20);
    const ours = saved?.driveSize ? SIZES[saved.driveSize].short : "", checked = !!saved?.sizeCheckedAt;
    const size = checked ? ours : said_size || ours;
    const extraWalk = checked ? saved!.extraWalk : bool(a.corner_lot) ?? saved?.extraWalk ?? false;
    const services = await db.service.findMany({ where: { businessId: bid, active: true, bookable: true }, select: { name: true, bookingLabel: true } });
    // Someone who identified as a client from another number: that number isn't saved as the client's, or it could be texted their account link.
    const theirs = !known || (await clientByPhone(bid, caller))?.id === known.id;
    const slot = a.date && a.window ? { date: str(a.date, 10), window: str(a.window, 40) } : null;
    let b;
    try {
      b = validate({
        name: str(a.name, 100) || (known ? clientName(known) : ""), email: known?.email || str(a.email, 200), phone: theirs ? caller : "", address: saved?.formatted ?? said, access: str(a.access),
        notes: `${str(a.notes, 1800)}\n(Booked with the assistant${theirs ? "" : `, from ${caller}`}.)`.trim(), plan: str(a.plan, 40), payment: str(a.payment, 20),
        date: str(a.date, 10), size, extraWalk, services: picked, icemelt: bool(a.icemelt) ?? false, clearCars: carCount(a.clear_cars) ?? 0,
      }, todayLocal(), bookingLabels(services), await bookingPrices(db, bid), !!known || !!toE164(caller)); // the price book, like the website form; no email needed when there's a number to reach them on
    } catch (e) {
      if (e instanceof BookingError) await noteAssistant(bid, callId, { reason: `Booking failed: ${e.message}`, draft: draftFrom(a) }); // for the card, if they end up with a person
      if (e instanceof BookingError) return { error: `${e.message}. Allowed services: ${bookingLabels(services).join(", ")}. Payment: Cash or e-Transfer. Plan (snow): One-time visit or Every snowfall. Snow: ask how many cars fit in the driveway (cars); size only for "Oversized" (acreage, back lane, shared or commercial).` };
      throw e;
    }
    const res = await placeBooking(b, slot, { businessId: bid, source: "PHONE", clientId: known?.id, propertyId: saved?.id, raw: { ...a, via: "phone assistant", caller } });
    if (!res) {
      await noteAssistant(bid, callId, { reason: "Booking failed: that time just filled up", draft: draftFrom(a) });
      return { error: "That time just filled up. Call open_times and offer another." };
    }
    await noteAssistant(bid, callId, { reason: null, draft: null, requestId: res.requestId });
    await keepConversation(bid, caller, res.clientId, res.requestId);
    return { ok: true, booking_number: res.number, estimate: b.estimate, booked: serviceLines(b), where: place(b.address, callId), when: res.slot ? `On-site look ${slotText(res.slot)}` : whenText(b), confirmation: b.email ? `Emailed to ${b.email}.` : "Not emailed (no email given). Say the team will confirm it.", ...(await stormOffer(b)) };
  },

  /** Their upcoming visits (with when we'll arrive) and what they owe. */
  async my_account(bid, caller, a, callId = "") {
    const c = await whoIs(bid, caller, a);
    if (!c) return { error: "This number isn't on file. Ask if they're an existing client and call identify, or book them as new." };
    const [visits, invoices, props] = await Promise.all([
      upcoming(c.id), db.invoice.findMany({ where: { clientId: c.id, status: "AWAITING_PAYMENT" }, select: { number: true, totalCents: true, amountPaidCents: true } }), addressesOf(c.id),
    ]);
    const owing = invoices.reduce((s, i) => s + i.totalCents - i.amountPaidCents, 0);
    return {
      name: clientName(c), addresses: props.map((p) => place(p.formatted, callId)),
      visits: await Promise.all(visits.map(async (x) => ({ visit_id: x.id, what: x.isRedo ? `Free redo: ${x.job.title}` : x.job.title, where: place(x.property.formatted, callId), date: x.scheduledDate ? dayWord(dateOnly(x.scheduledDate)!) : "not scheduled yet (snow work goes on the next snowfall)", arrival: await arrivalText(x), snow_plan: x.job.kind === "SNOW_PLAN" }))),
      // Finished visits they can still have redone for free (redo_times, then book_redo).
      redo: (await redoable(c)).map((x) => ({ visit_id: x.id, what: x.job.title, where: place(x.property.formatted, callId), finished: prettyDateTime(x.completedAt) })),
      balance: money(owing), open_invoices: invoices.map((i) => i.number),
      pay: owing > 0 ? "Offer text_link: their page takes card payments. e-Transfer also works." : "Nothing owing.",
    };
  },

  /** Ice melt or extra sidewalk: on one visit (visit_id), or on every visit of their snow plan. Same rules as the client page. */
  async add_on(bid, caller, a, callId = "") {
    const c = await whoIs(bid, caller, a);
    if (!c) return { error: "This number isn't on file. Ask if they're an existing client and call identify." };
    const what = str(a.add_on, 20), on = bool(a.on) ?? true, visitId = str(a.visit_id, 40);
    if (what !== "ice_melt" && what !== "extra_walk" && what !== CARS_KEY) return { error: "add_on must be ice_melt, extra_walk (corner lot or extra sidewalk) or clean_off_cars." };
    const cars = what === CARS_KEY ? (on ? carCount(a.cars) ?? 0 : 0) : 0;
    if (what === CARS_KEY && on && (cars < 1 || cars > MAX_CARS)) return { error: `Ask how many cars to clean off (1 to ${MAX_CARS}) and pass cars.` };
    const label = what === "ice_melt" ? "Ice melt" : what === "extra_walk" ? "Extra sidewalk" : cars ? `Cleaning off ${cars} car${cars === 1 ? "" : "s"}` : "Cleaning off cars";
    const tell = async (where: string, path: string) => {
      for (const to of env.ownerEmails) await enqueue(db, { businessId: bid, template: "owner.notice", to, priority: 2, props: { title: `${clientName(c)} turned ${label.toLowerCase()} ${on ? "on" : "off"}`, body: `With the assistant, for ${where}.`, path } });
      kickOutbox();
    };
    try {
      if (visitId) {
        if (!on) return { error: "Taking it off one visit is for the office. Offer request_callback." };
        const service = (await addOnServices(bid)).find((s) => s.key === what);
        if (!service) return { error: "That add-on isn't offered right now. Offer request_callback." };
        const e = await addVisitExtra(c, visitId, service.id, cars || 1);
        await tell("one upcoming visit", `/visits/${visitId}`);
        return { ok: true, added: what === CARS_KEY ? label : e.name, price: `+${money(e.cents)}`, when: "that visit only" };
      }
      const said = writtenNumber(str(a.address)), at = said ? (await addressesOf(c.id)).filter((p) => sameAddress(said, p.formatted)).map((p) => p.id) : null;
      const plans = (await plansOf(bid, c.id)).filter((p) => !at || at.includes(p.propertyId));
      if (plans.length > 1) return { error: `Ask which address: ${plans.map((p) => place(p.property.formatted, callId)).join(" or ")}. Then call add_on with it.` };
      const plan = plans[0];
      if (!plan) return { error: "No every-snowfall plan found. For a one-time visit, get its visit_id from my_account and call add_on with it." };
      const each = `each ${plan.snowBillingMode === "PER_EVENT" ? "storm" : "visit"}`, where = place(plan.property.formatted, callId);
      const prices = await bookingPrices(db, bid), price = what === "ice_melt" ? prices.iceMelt : what === "extra_walk" ? prices.walk : (prices.cars ?? 0) * cars;
      const isOn = what === "ice_melt" ? plan.iceMelt : currentCharge(plan.lineItems).walk > 0;
      if (what === CARS_KEY ? carsOn(plan.lineItems) === cars : isOn === on) return { ok: true, where, say: `${label} is already ${on ? "on" : "off"}; nothing changed.` };
      if (plan.sizeHoldAt) return { error: "That plan is waiting on a price OK, so it can't be changed yet. Offer request_callback." };
      await updatePlan({ businessId: bid, clientId: c.id }, plan.id, what === "ice_melt" ? { iceMelt: on } : what === "extra_walk" ? { extraWalk: on } : { clearCars: cars });
      await tell(plan.property.formatted, `/jobs/${plan.id}`);
      return { ok: true, where, now: `${label} is ${on ? `on, +${money(price)} ${each}` : "off"}, from the next visit.` };
    } catch (e) {
      if (e instanceof TransitionError) return { error: `${e.message}. If they still want it, use request_callback.` };
      throw e;
    }
  },

  /** Open days and windows to move one of their visits to. */
  async reschedule_times(bid, caller, a) {
    const m = await movable(bid, caller, a);
    if ("error" in m) return m;
    const { days, windows } = await rescheduleTimes(bid, m.visit);
    return { days: days.map((d) => ({ date: d.date, day: prettyDate(d.date), windows: d.windows.map((k) => { const w = windows.find((x) => x.key === k)!; return { key: k, label: `${w.label} (${windowHint(w)})` }; }) })) };
  },

  /** Move the visit. Re-checks the time is still free. */
  async move_visit(bid, caller, a) {
    const m = await movable(bid, caller, a);
    if ("error" in m) return m;
    const date = str(a.date, 10), w = await claimReschedule(bid, m.visit, date, str(a.window, 40));
    if (!w) return { error: "That time is no longer open. Call reschedule_times and offer another." };
    await clientMovesVisit(m.visit, date, w, "phone");
    return { ok: true, now: `${prettyDate(date)}, ${w.label} (${windowHint(w)})`, confirmation: "Emailed to them; the crew is told." };
  },

  /** Not happy with a visit: open days and windows for a free redo. */
  async redo_times(bid, caller, a, callId = "") {
    const c = await whoIs(bid, caller, a);
    if (!c) return { error: "This number isn't on file. Ask if they're an existing client and call identify." };
    const list = await redoable(c), id = str(a.visit_id, 40), v = id ? list.find((x) => x.id === id) : list.length === 1 ? list[0] : null;
    if (!v) return { error: list.length ? `Ask which visit: ${list.map((x) => `${x.job.title} at ${place(x.property.formatted, callId)} (visit_id ${x.id})`).join("; ")}.` : `Nothing finished in the last ${REDO_HOURS} hours that can be redone. Say sorry and use request_callback with the details.` };
    const { days, windows } = await redoTimes(bid);
    return { visit_id: v.id, what: v.job.title, charge: "none", days: days.map((d) => ({ date: d.date, day: prettyDate(d.date), windows: d.windows.flatMap((k) => { const w = windows.find((x) => x.key === k); return w ? [{ key: k, label: `${w.label} (${windowHint(w)})` }] : []; }) })) };
  },

  /** Book the free redo. No date and window = the team finds a time. */
  async book_redo(bid, caller, a) {
    const c = await whoIs(bid, caller, a);
    if (!c) return { error: "This number isn't on file. Ask if they're an existing client and call identify." };
    const date = str(a.date, 10), window = str(a.window, 40);
    if (!!date !== !!window) return { error: "Give both date and window from redo_times, or neither if no time works." };
    try {
      const { when } = await bookRedo({ businessId: bid, visitId: str(a.visit_id, 40), reason: str(a.reason, 1000), date: date || null, window, by: "client", clientId: c.id, via: "assistant" });
      return { ok: true, when: when ?? "Someone will be in touch with a time", charge: "none", say: "Say sorry, and that there's no charge." };
    } catch (e) {
      if (e instanceof TransitionError) return { error: `${e.message}. If it can't be booked, use request_callback with the details.` };
      throw e;
    }
  },

  /** Text the caller a link to their client page: visits, invoices (pay by card), booking more. */
  async text_link(bid, caller, a) {
    const c = await whoIs(bid, caller, a);
    if (!c) return { error: "Not a client yet. Book them with book, or tell them to visit etccrew.ca." };
    if (c.smsOptOutAt) return { error: "They texted STOP, so we can't text them. Their page link is in every email from us." };
    // The link opens their whole account, so it only goes to a number on the account: this one if it's theirs, else the
    // phone on file (a caller who identified from another phone). No "text me" opt-in needed: they asked on this call.
    const ours = (await clientByPhone(bid, caller))?.id === c.id, to = ours ? caller : toE164(c.phone);
    if (!to) return { error: "No mobile number on their account to text. Their page link is in every email from us." };
    const sent = await enqueueSms(db, { businessId: bid, template: "sms.hub_link", client: { id: c.id, phone: to, smsOptIn: true, smsOptOutAt: c.smsOptOutAt }, props: { clientId: c.id }, dedupeKey: `voice-link:${c.id}:${to}:${Math.floor(Date.now() / 600_000)}` });
    kickOutbox();
    return sent ? { ok: true, sent_to: ours ? "the number they're calling from" : "the mobile number on their account" } : { error: "Couldn't text that number." };
  },

  /** How the snow route is going right now, and roughly when we'll reach them. */
  async storm_status(bid, caller, a, callId = "") {
    const c = await whoIs(bid, caller, a), said = await stormStatus(bid, c?.id ?? null, new Date(), (x) => place(x, callId));
    return { status: said ?? "No storm is being worked right now.", note: "Say stops ahead only as given (\"up to\"). Times are rough, never a promise." };
  },

  /** They want a person: ring the office's phones (Settings › Calls). */
  async ring_office(bid, _caller, a, callId = "") {
    // Why, and any booking it was partway through, for the card of whoever picks up. A failed booking's reason stays unless it gives one.
    const reason = str(a.reason, 300), draft = draftFrom(a);
    await noteAssistant(bid, callId, { ...(reason ? { reason } : {}), ...(draft ? { draft } : {}) });
    return officeFromAssistant(bid, callId);
  },

  /** How much snow is coming, and whether we'd come: their plan if they have one. */
  async snow_forecast(bid, caller, a, callId = "") {
    const periods = await quickForecast(4000);
    if (!periods) return { error: "The forecast isn't available right now. Say so, and don't guess." };
    const c = await whoIs(bid, caller, a);
    return snowAnswer(bid, c?.id ?? null, periods, (f) => place(f, callId));
  },

  /** Text a link to send photos, so an odd job can be quoted without a visit. Makes the quote request when there isn't one yet. */
  async photo_link(bid, caller, a) {
    const known = await whoIs(bid, caller, a), name = str(a.name, 100), what = str(a.what, 500);
    if (!known && !name) return { error: "Ask for their name, then call photo_link again with it." };
    if (await textStopped(bid, caller, known)) return { error: "They texted STOP, so we can't text them. They can email photos to " + env.helpEmail + "." };
    const said = writtenNumber(str(a.address));
    const request = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`photos:${bid}:${caller}`}))`; // two at once take turns
      const existing = known ?? await whoIs(bid, caller, a);
      // The quote they asked for on this call, if they just booked one.
      const recent = existing && await tx.request.findFirst({ where: { businessId: bid, clientId: existing.id, source: "PHONE", status: { in: ["NEW", "ASSESSMENT_SCHEDULED"] }, createdAt: { gt: new Date(Date.now() - 2 * HOUR) }, NOT: { services: { equals: ["Snow shovelling"] } } }, orderBy: { createdAt: "desc" } });
      if (recent || !what) return recent;
      const matches = existing && said ? (await addressesOf(existing.id)).filter((p) => sameAddress(said, p.formatted)) : [];
      const [first, ...rest] = name.split(" ");
      const client = existing ?? await tx.client.create({ data: { businessId: bid, firstName: first, lastName: rest.join(" "), email: "", phone: caller, source: "PHONE" } });
      const r = await tx.request.create({
        data: {
          businessId: bid, number: await nextNumber(tx, bid, "REQUEST"), clientId: client.id, propertyId: matches.length === 1 ? matches[0].id : null, source: "PHONE",
          title: what.slice(0, 140), services: ["Something else"], notes: [what, said && matches.length !== 1 ? `Address given: ${said}` : "", "(Asked for by phone or text with the assistant; photos on the way.)"].filter(Boolean).join("\n"),
        },
      });
      await logActivity(tx, { businessId: bid, type: "request.created", entityType: "Request", entityId: r.id, actorType: "CLIENT", actorClientId: client.id, clientId: client.id, data: { via: "assistant" } });
      for (const to of env.ownerEmails) await enqueue(tx, { businessId: bid, template: "owner.notice", to, priority: 2, props: { title: `Quote request #${r.number} from ${clientName(client)}`, body: `${what}. The assistant texted them a photo link.`, path: `/requests/${r.id}` } });
      return r;
    });
    if (!request) return { error: "Ask what the job is, then call photo_link again with it as what." };
    await keepConversation(bid, caller, request.clientId, request.id);
    const sent = await enqueueSms(db, { businessId: bid, template: "sms.photo_link", client: { id: request.clientId, phone: caller, smsOptIn: true, smsOptOutAt: known?.smsOptOutAt }, props: { requestId: request.id }, entityType: "Request", entityId: request.id, dedupeKey: `photo-link:${request.id}:${caller}:${Math.floor(Date.now() / 600_000)}` });
    kickOutbox();
    return sent ? { ok: true, request_number: request.number, sent_to: "the number they're on now", say: "We'll price it from the photos; no visit needed." } : { error: "Couldn't text that number." };
  },

  /** Anything the assistant can't do: a task on today's list and a notice to the owner. */
  async request_callback(bid, caller, a) {
    const c = await whoIs(bid, caller, a);
    const who = c ? clientName(c) : caller, reason = str(a.reason, 500) || "Asked for a call back.";
    const title = `Call back ${who}`, date = toDbDate(todayLocal());
    await db.$transaction(async (tx) => { // the task and its notices together, so a failed try leaves nothing to skip next time
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`callback:${bid}:${title}`}))`; // two at once take turns
      if (await tx.task.count({ where: { businessId: bid, title, date, clientId: c?.id ?? null, completedAt: null } })) return; // one open per caller per day
      await tx.task.create({ data: { businessId: bid, title, date, clientId: c?.id, instructions: `Phone assistant, ${caller}: ${reason}` } });
      for (const to of env.ownerEmails) await enqueue(tx, { businessId: bid, template: "owner.notice", to, priority: 2, props: { title, body: `${caller}: ${reason}`, path: "/tasks" } });
    });
    kickOutbox();
    return { ok: true, say: "Someone from etc. will call them back, usually the same day." };
  },
};

/** What was said to get here (this call, or the texts) goes on the request; texts from before they were a client become theirs. */
async function keepConversation(businessId: string, caller: string, clientId: string, requestId: string) {
  if ((await clientByPhone(businessId, caller))?.id === clientId) await adoptTexts(businessId, clientId, caller); // never a number that isn't on their account
  await claimConversation(db, { businessId, clientId, number: caller }, { requestId });
}

/** A one-time shovel booked ahead of a big storm this week: suggest booking that day too (a second call to book). */
async function stormOffer(b: { services: string[]; plan: string; date: string }) {
  if (!b.services.includes("Snow shovelling") || b.plan !== "One-time visit") return {};
  const periods = await quickForecast(2000);
  if (!periods) return {};
  const today = todayLocal(), days = snowByDay(periods);
  const after = b.date || snowOutlook(days, today)?.first || today; // no date = the next snowfall
  const storm = bigStormAfter(days, today, after);
  if (!storm) return {};
  return { offer: `A big storm (about ${Math.round(storm.cm)} cm) looks likely ${spokenDay(storm.day, today)}. Offer to book a second one-time visit for that day too. If they say yes, call book again with the same details and date ${storm.day}.` };
}

/** This client's finished visits they can still book a free redo of. */
async function redoable(c: { id: string; businessId: string }) {
  if (!(await getSettings(db, c.businessId)).clientRedo) return [];
  const done = await db.visit.findMany({ where: { job: { clientId: c.id }, state: "COMPLETED", completedAt: { gt: new Date(Date.now() - REDO_HOURS * HOUR) } }, include: { job: true, property: true, redos: { where: { state: { not: "CANCELLED" } } } }, orderBy: { completedAt: "desc" }, take: 5 });
  return done.filter((v) => !redoRefusal(v, "client"));
}

/** One of the caller's own scheduled visits that they may move by phone. */
async function movable(bid: string, caller: string, a: Args) {
  const c = await whoIs(bid, caller, a);
  if (!c) return { error: "This number isn't on file. Ask if they're an existing client and call identify." };
  const visit = await db.visit.findFirst({ where: { id: str(a.visit_id, 40), job: { clientId: c.id } }, include: { job: { include: { client: true } }, assignees: true } });
  if (!visit || visit.state !== "SCHEDULED") return { error: "No such upcoming visit. Call my_account for the list." };
  if (visit.job.kind === "SNOW_PLAN" && !visit.isRedo) return { error: "Snow plan visits follow the snowfall and can't be moved. Offer request_callback." };
  if (!(await getSettings(db, bid)).clientReschedule) return { error: "Visits can't be moved by phone right now. Offer request_callback." };
  return { visit };
}
