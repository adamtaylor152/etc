// A day's communities go in that day's best drive, not the fixed city-wide order, and finishing a stop doesn't reshuffle the rest.
import { beforeAll, expect, it } from "vitest";
import { toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { routeVisits } from "@/server/routing";

const uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const DAY = "2031-02-03";
let bid: string, code: Record<"A" | "B" | "C", string>, visitA: string;
beforeAll(async () => {
  bid = (await db.business.create({ data: { slug: `dro-${uid()}`, name: "T" } })).id; // depot: the default, 50.913, -114.117
  const crew = await db.user.create({ data: { businessId: bid, email: `${uid()}@example.com`, name: "Sam", role: "CREW" } });
  const season = await db.season.create({ data: { businessId: bid, name: uid(), startsOn: toDbDate("2030-01-01"), endsOn: toDbDate("2032-01-01"), defaultTriggerCm: 2 } });
  const c = await db.client.create({ data: { businessId: bid, firstName: "Pat", lastName: "Lee", email: `${uid()}@example.com`, source: "PHONE" } });
  // A and C side by side east of the depot, B far west. The fixed order (A, B, C) would go east, west, then east again.
  const at = { A: -114.03, B: -114.4, C: -114.02 };
  code = { A: `A${uid()}`, B: `B${uid()}`, C: `C${uid()}` };
  for (const [i, k] of (["A", "B", "C"] as const).entries()) {
    await db.community.create({ data: { code: code[k], name: `Area ${k}`, geometry: { type: "Polygon", coordinates: [[[0, 0], [0, 0.001], [0.001, 0], [0, 0]]] }, /* Communities are shared by every test: a real shape, nowhere near Calgary */ centroidLat: 50.913, centroidLng: at[k], sourceDate: "test" } });
    await db.serviceCommunity.create({ data: { businessId: bid, communityCode: code[k], sortOrder: i } });
    const p = await db.property.create({ data: { businessId: bid, clientId: c.id, formatted: `${i} ${k} St`, normalized: uid(), lat: 50.913, lng: at[k], communityCode: code[k] } });
    const j = await db.job.create({ data: { businessId: bid, number: i + 1, clientId: c.id, propertyId: p.id, seasonId: season.id, kind: "SNOW_PLAN", title: "Snow", billingType: "PER_VISIT", invoiceSchedule: "PER_SNOW_EVENT", snowBillingMode: "PER_PUSH", pricePerPushCents: 3000 } });
    const v = await db.visit.create({ data: { businessId: bid, jobId: j.id, propertyId: p.id, scheduledDate: toDbDate(DAY), assignees: { create: { userId: crew.id } } } });
    if (k === "A") visitA = v.id;
  }
});

const order = async (where: object) => (await routeVisits(bid, { scheduledDate: toDbDate(DAY), ...where })).groups.map((g) => g.code);

it("drives the day's communities in the shortest order, not the fixed one", async () => {
  const got = await order({});
  expect(Math.abs(got.indexOf(code.A) - got.indexOf(code.C))).toBe(1); // the two neighbours back to back
  expect([0, 2]).toContain(got.indexOf(code.B)); // the far one first or last, not in between
});

it("keeps the same order once a stop is done and only open stops are shown", async () => {
  const before = await order({});
  await db.visit.update({ where: { id: visitA }, data: { state: "COMPLETED", completedAt: new Date() } });
  expect(await order({ state: "SCHEDULED" })).toEqual(before.filter((c) => c !== code.A));
});
