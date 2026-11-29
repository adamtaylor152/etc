// Starting a second storm and adding a push: refused unless they were shown what it does and agreed (the pages' tick and count).
import { describe, expect, it, vi } from "vitest";
import { itsSnowing } from "@/server/ops/app-owner";
import { addPush, createStorm, finishStorm, pushSize, startNewStorm, startStorm } from "@/server/ops/storms";
import { todayLocal, toDbDate } from "@/server/dates";
import { db } from "@/server/db";

vi.mock("@/server/forecast", async (orig) => ({ ...(await orig<typeof import("@/server/forecast")>()), forecast: async () => [] }));

let n = 0;
const uid = () => `${Date.now().toString(36)}${n++}${Math.random().toString(36).slice(2, 6)}`;

async function setup(plans = 2) {
  const b = await db.business.create({ data: { slug: `st-${uid()}`, name: "T", settings: { smsUpdates: true } } });
  const u = await db.user.create({ data: { businessId: b.id, email: `${uid()}@example.com`, role: "OWNER" } });
  const season = await db.season.create({ data: { businessId: b.id, name: uid(), startsOn: toDbDate(todayLocal()), endsOn: toDbDate(todayLocal()), defaultTriggerCm: 5 } });
  for (let i = 0; i < plans; i++) {
    const client = await db.client.create({ data: { businessId: b.id, firstName: "Pat", lastName: "Lee", email: `${uid()}@example.com`, source: "PHONE" } });
    const property = await db.property.create({ data: { businessId: b.id, clientId: client.id, formatted: "5 Elm St SW, Calgary", normalized: uid() } });
    await db.job.create({ data: { businessId: b.id, number: i + 1, clientId: client.id, propertyId: property.id, seasonId: season.id, kind: "SNOW_PLAN", title: "Snow", billingType: "PER_VISIT", invoiceSchedule: "PER_SNOW_EVENT", pricePerPushCents: 3000 } });
  }
  const visits = () => db.visit.count({ where: { businessId: b.id } });
  const storms = () => db.snowEvent.count({ where: { businessId: b.id } });
  const load = (id: string) => db.snowEvent.findUniqueOrThrow({ where: { id }, include: { season: true } });
  return { user: { id: u.id, businessId: b.id }, visits, storms, load };
}

describe("a second storm", () => {
  it("is refused while one is going, and leaves nothing behind; said yes to, it starts, with no second stop for a plan the first still has to do", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.user, { forecastCm: 8 }, 8);
    expect(await s.visits()).toBe(2);
    await expect(startNewStorm(s.user, { forecastCm: 8 }, 8)).rejects.toThrow(`${ev.name} is still going`);
    await expect(itsSnowing(s.user, 8)).rejects.toThrow("is still going"); // the phone app
    expect([await s.storms(), await s.visits()]).toEqual([1, 2]);
    expect((await itsSnowing(s.user, 8, undefined, true)).created).toBe(0);
    expect([await s.storms(), await s.visits()]).toEqual([2, 2]);
  });
  it("a forecast storm can't be started on top of one either, and can once that one is finished", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.user, { forecastCm: 8 }, 8);
    const waiting = await createStorm(s.user, { forecastCm: 10 });
    await expect(startStorm(s.user, waiting.id, 10)).rejects.toThrow("is still going");
    expect((await s.load(waiting.id)).status).toBe("FORECAST");
    await startStorm(s.user, ev.id, 8); // starting the one that is going again is still a no-op
    await db.visit.updateMany({ where: { snowEventId: ev.id }, data: { state: "COMPLETED" } });
    await finishStorm(s.user, ev.id);
    expect(await startStorm(s.user, waiting.id, 10)).toBe(2);
  });
  it("two taps at once start one storm", async () => {
    const s = await setup();
    const r = await Promise.allSettled([1, 2].map(() => startNewStorm(s.user, { forecastCm: 8 }, 8)));
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect([await s.storms(), await s.visits()]).toEqual([1, 2]);
  });
});

describe("another push", () => {
  it("adds exactly the visits they were shown, once", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.user, { forecastCm: 8 }, 8);
    await db.visit.updateMany({ where: { snowEventId: ev.id }, data: { state: "COMPLETED" } }); // a plan with a visit still to do gets no second one (tidy26.test.ts)
    expect(await pushSize(await s.load(ev.id))).toBe(2);
    for (const agreed of [{ push: 2, visits: 3 }, { push: 3, visits: 2 }, { push: NaN, visits: NaN }]) await expect(addPush(s.user, ev.id, agreed)).rejects.toThrow("changed since you looked");
    expect(await s.visits()).toBe(2);
    expect(await addPush(s.user, ev.id, { push: 2, visits: 2 })).toBe(2);
    await expect(addPush(s.user, ev.id, { push: 2, visits: 2 })).rejects.toThrow("changed since you looked"); // a second tap
    expect([(await s.load(ev.id)).pushCount, await s.visits()]).toEqual([2, 4]);
  });
  it("is refused when no plan's trigger is met", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.user, { forecastCm: 2 }, 2);
    await expect(addPush(s.user, ev.id, { push: 2, visits: 0 })).rejects.toThrow("would add no visits");
    expect((await s.load(ev.id)).pushCount).toBe(1);
  });
});
