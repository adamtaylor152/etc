// The phone assistant's bookings against our service area: the real database (the City's community boundaries, the
// seeded service area) with Google's answers stubbed. On our routes books as before; elsewhere in Calgary books with a
// warning and a task; outside Calgary isn't booked and goes on the waiting list.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { businessId, db } from "@/server/db";
import { tools } from "@/server/ops/voice";
import { booked } from "./phone-book";

vi.mock("@/server/forecast", async (orig) => ({ ...(await orig<typeof import("@/server/forecast")>()), forecast: async () => [] }));

const tag = String(Date.now()).slice(-6);
const phone = (n: number) => `+1403${n}${tag}`;
// What Google would answer, by a word in the street line it was sent.
const MAP: Record<string, [string, number, number, string?]> = {
  everwillow: [`${tag} Everwillow Park Southwest, Calgary, AB T2Y 5C6, Canada`, 50.9162, -114.1023],
  tuscany: [`${tag} Tuscany Way Northwest, Calgary, AB T3L 2H1, Canada`, 51.125, -114.245],
  elizabeth: [`${tag} Elizabeth Street, Okotoks, AB T1S 1J7, Canada`, 50.7258, -113.9754],
  zzyzx: ["", 0, 0, "OTHER"],
};
const sent: string[] = [];
const snow = { services: ["Snow shovelling"], plan: "One-time visit", payment: "Cash", cars: 2 };

beforeAll(() => {
  process.env.GOOGLE_MAPS_KEY = "test-key";
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    const line = JSON.parse(init.body).address.addressLines[0] as string;
    sent.push(line);
    const [formattedAddress, latitude, longitude, granularity = "PREMISE"] = Object.entries(MAP).find(([k]) => line.toLowerCase().includes(k))![1];
    return Response.json({ result: { verdict: { validationGranularity: granularity }, address: { formattedAddress, postalAddress: { postalCode: "T2Y 5C6" } }, geocode: { location: { latitude, longitude }, placeId: `place-${line}` } } });
  });
});
afterAll(async () => {
  delete process.env.GOOGLE_MAPS_KEY;
  vi.unstubAllGlobals();
  await db.rateLimit.deleteMany({ where: { key: { contains: tag } } });
});

describe("phone bookings and the service area", () => {
  it("books a townhouse on our routes, unit first, with a pin", async () => {
    const bid = await businessId(), caller = phone(1);
    const first = await tools.book(bid, caller, { ...snow, corner_lot: false, icemelt: false, clear_cars: 0, name: `Unit ${tag}`, address: `Unit 12, ${tag} Everwillow Park SW` });
    expect(first.read_back).toContain(`at 12-${tag} Everwillow Park Southwest`);
    expect(first.read_back).not.toContain("service area");
    expect(sent.at(-1)).toBe(`${tag} Everwillow Park SW`); // the map is asked about the building, not the door
    expect(await booked(bid, caller, { ...snow, name: `Unit ${tag}`, address: `12-${tag} Everwillow Park SW` })).toMatchObject({ ok: true });
    const p = await db.property.findFirstOrThrow({ where: { businessId: bid, formatted: { startsWith: `12-${tag} Everwillow Park Southwest` } }, include: { community: true } });
    expect(p).toMatchObject({ geocodeSource: "GOOGLE_GEOCODING", postalCode: "T2Y 5C6", community: { name: "Evergreen" } });
    expect(p.lat).toBeCloseTo(50.9162);
    expect(await db.task.count({ where: { businessId: bid, title: { contains: `Unit ${tag}` } } })).toBe(0);
  });

  it("books elsewhere in Calgary with the warning, and a task to call them", async () => {
    const bid = await businessId(), caller = phone(2), a = { ...snow, name: `Far ${tag}`, address: `${tag} Tuscany Way NW` };
    expect(await tools.check_address(bid, caller, a)).toMatchObject({ ok: true, address: `${tag} Tuscany Way Northwest`, say: expect.stringContaining("in an area we don't service") });
    const first = await tools.book(bid, caller, { ...a, corner_lot: false, icemelt: false, clear_cars: 0 });
    expect(first.read_back).toContain("It looks like you might be in an area we don't service. A team member will contact you to discuss your booking.");
    const res = await booked(bid, caller, a);
    expect(res).toMatchObject({ ok: true, area: expect.stringContaining("A team member will contact you") });
    const task = await db.task.findFirstOrThrow({ where: { businessId: bid, title: { contains: `call Far ${tag}` } } });
    expect(task.title).toBe(`Out-of-area booking #${res.booking_number}: call Far ${tag}`);
    const req = await db.request.findFirstOrThrow({ where: { businessId: bid, number: res.booking_number as number }, include: { property: { include: { community: true } } } });
    expect(req.property?.community?.name).toBe("Tuscany");
    expect(JSON.stringify(req)).toMatch(/Tuscany: in an area we don't service, about \d+ km from the nearest community we serve/);
  });

  it("turns down an address outside Calgary and puts them on the waiting list, once", async () => {
    const bid = await businessId(), caller = phone(3), a = { ...snow, name: `Out ${tag}`, address: `${tag} Elizabeth Street, Okotoks` };
    const early = await tools.check_address(bid, caller, a);
    expect(early).toMatchObject({ booked: false, outside_calgary: true, say: "I'm sorry, we don't have a route in Okotoks yet. I've put you on our list, and we'll let you know when we do." });
    expect(await booked(bid, caller, a)).toMatchObject({ booked: false, outside_calgary: true });
    expect(await db.task.count({ where: { businessId: bid, title: `Waiting list (Okotoks): Out ${tag}` } })).toBe(1);
    expect(await db.client.count({ where: { businessId: bid, firstName: "Out", lastName: tag } })).toBe(0);
    expect(await db.property.count({ where: { businessId: bid, formatted: { contains: `${tag} Elizabeth` } } })).toBe(0);
  });

  it("asks once for an address the map can't find, then books it for the team to check", async () => {
    const bid = await businessId(), caller = phone(4), a = { ...snow, name: `Lost ${tag}`, address: `${tag} Zzyzx Road SW` };
    expect((await booked(bid, caller, a)).error).toMatch(/isn't on the map.*spell the street name/);
    expect(await booked(bid, caller, a)).toMatchObject({ ok: true }); // a street newer than the map still gets booked
    const p = await db.property.findFirstOrThrow({ where: { businessId: bid, formatted: `${tag} Zzyzx Road SW` } });
    expect(p).toMatchObject({ lat: null, geocodeSource: "NONE" });
    expect(JSON.stringify(await db.request.findFirstOrThrow({ where: { propertyId: p.id } }))).toContain("Address not found on the map");
  });

  it("asks for the quadrant on a numbered street before looking it up", async () => {
    const before = sent.length;
    expect((await tools.book(await businessId(), phone(5), { ...snow, name: "Quad", address: "112-1200 6 Street" })).error).toMatch(/quadrant/);
    expect(sent.length).toBe(before);
  });
});
