// An address someone said, before it's booked: found with Google's Address Validation API (the same key as the
// address box), then placed against the City's communities and the ones we serve. No key = no check, as before.
import { serviceAreaAt, type Area } from "../communities";

const UNIT = "(?:unit|suite|ste|apt|apartment|townhouse|#)";
const NUM = "[a-z]?\\d+[a-z]?";
const UNIT_FIRST = new RegExp(`^#?\\s*(${NUM})\\s*-\\s*(\\d+[a-z]?\\s.+)$`, "i"); // 112-1200 Main Street
const UNIT_WORD_FIRST = new RegExp(`^${UNIT}\\s*#?\\s*(${NUM})[\\s,-]+(\\d+[a-z]?\\s.+)$`, "i"); // Unit 112, 1200 Main Street
const UNIT_LAST = new RegExp(`^(\\d+[a-z]?\\s.+?)[\\s,]+${UNIT}\\s*#?\\s*(${NUM})\\s*(,.*)?$`, "i"); // 1200 Main Street unit 112, Calgary

/**
 * Townhouses, condos and commercial bays: "112-1200 Main Street", "Unit 112, 1200 Main Street" and "1200 Main Street
 * #112" are all unit 112 at 1200 Main Street. The unit comes off before the street is looked up (a map finds the
 * building, not the door). Pure, unit-tested.
 */
export function splitUnit(address: string): { unit: string; street: string } {
  const s = address.trim();
  const first = s.match(UNIT_FIRST) ?? s.match(UNIT_WORD_FIRST);
  if (first) return { unit: first[1].toUpperCase(), street: first[2].trim() };
  const last = s.match(UNIT_LAST);
  return last ? { unit: last[2].toUpperCase(), street: `${last[1]}${last[3] ?? ""}`.trim() } : { unit: "", street: s };
}
/** The one way we write a unit: before the house number, as Canada Post does. "112-1200 Main Street". Pure. */
export const withUnit = (unit: string, street: string) => (unit ? `${unit}-${street}` : street);

export type Located =
  | { found: false; why: "off" | "failed" | "not_found" } // off: no key. failed: Google didn't answer. not_found: no such house number and street
  | { found: true; address: string; lat: number; lng: number; placeId: string; postalCode: string; town: string; area: Area; community: string | null; km: number };

type Validated = { verdict?: { validationGranularity?: string }; address?: { formattedAddress?: string; postalAddress?: { postalCode?: string } }; geocode?: { location?: { latitude?: number; longitude?: number }; placeId?: string } };
// ponytail: answers kept in memory (a booking asks twice: the read-back, then the yes); emptied when it gets big.
const answers = new Map<string, Promise<Validated>>();

async function ask(street: string, key: string): Promise<Validated> {
  const res = await fetch("https://addressvalidation.googleapis.com/v1:validateAddress", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Goog-Api-Key": key }, signal: AbortSignal.timeout(4000),
    // Calgary unless they said another town: Google goes by the town in the line when there is one.
    body: JSON.stringify({ address: { regionCode: "CA", administrativeArea: "AB", locality: "Calgary", addressLines: [street] } }),
  });
  if (!res.ok) throw new Error(`address validation ${res.status}`);
  return ((await res.json()) as { result?: Validated }).result ?? {};
}

/** Find an address and say where it is against our service area. Never throws: a booking isn't lost because Google is down. */
export async function locate(businessId: string, address: string): Promise<Located> {
  const key = process.env.GOOGLE_MAPS_KEY;
  if (!key) return { found: false, why: "off" };
  const { unit, street } = splitUnit(address), id = street.toLowerCase();
  if (answers.size > 500) answers.clear();
  let v: Validated;
  try {
    if (!answers.has(id)) answers.set(id, ask(street, key));
    v = await answers.get(id)!;
  } catch (e) {
    answers.delete(id);
    console.error("address check", e);
    return { found: false, why: "failed" };
  }
  const lat = v.geocode?.location?.latitude, lng = v.geocode?.location?.longitude, formatted = v.address?.formattedAddress;
  // Down to a building (or right beside one). A street or a town alone is not an address we can go to.
  if (!["PREMISE", "SUB_PREMISE", "PREMISE_PROXIMITY"].includes(v.verdict?.validationGranularity ?? "") || lat == null || lng == null || !formatted) return { found: false, why: "not_found" };
  return {
    found: true, address: withUnit(unit, formatted), lat, lng, placeId: v.geocode?.placeId ?? "", postalCode: v.address?.postalAddress?.postalCode ?? "",
    town: formatted.split(",")[1]?.trim() ?? "", ...(await serviceAreaAt(businessId, lat, lng)),
  };
}
