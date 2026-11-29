// The crew's route: ice melt and cars that were ordered are on the stop, any number of cars can be reported done, and the
// work of someone who has left is open to whoever is on.
import { transitionVisit } from "@/server/ops/visits";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { todayLocal, toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { updatePlan } from "@/server/ops/jobs";
import { dayProgress, runStops, visitScope } from "@/server/runner";

const me = { current: null as unknown };
vi.mock("@/server/auth", () => ({ currentUser: async () => me.current }));
const uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

let bid: string, owner: { id: string; businessId: string; role: string }, crew: typeof owner, left: typeof owner, plan: { id: string; propertyId: string };
beforeAll(async () => {
  bid = (await db.business.create({ data: { slug: `ca-${uid()}`, name: "T" } })).id;
  const user = (role: "OWNER" | "CREW", active = true) => db.user.create({ data: { businessId: bid, email: `${uid()}@example.com`, role, active } });
  [owner, crew, left] = [await user("OWNER"), await user("CREW"), await user("CREW", false)];
  const season = await db.season.create({ data: { businessId: bid, name: uid(), startsOn: toDbDate("2026-01-01"), endsOn: toDbDate("2030-01-01"), defaultTriggerCm: 2 } });
  const c = await db.client.create({ data: { businessId: bid, firstName: "Pat", lastName: "Lee", email: `${uid()}@example.com`, source: "PHONE" } });
  const p = await db.property.create({ data: { businessId: bid, clientId: c.id, formatted: "5 Elm St SW", normalized: uid() } });
  await db.service.create({ data: { businessId: bid, key: "clean_off_cars", name: "Clean off cars", category: "ADDON", pricingMode: "FIXED", unitPriceCents: 1500, isAddon: true, active: true } });
  plan = await db.job.create({ data: { businessId: bid, number: 1, clientId: c.id, propertyId: p.id, seasonId: season.id, kind: "SNOW_PLAN", title: "Snow", billingType: "PER_VISIT", invoiceSchedule: "PER_SNOW_EVENT", snowBillingMode: "PER_PUSH", pricePerPushCents: 3000, iceMelt: true,
    lineItems: { create: [{ name: "Clean off cars", quantity: 12, unitPriceCents: 1000, totalCents: 12000, perVisit: true }] } } });
});
afterAll(() => { vi.restoreAllMocks(); });
const visit = (x: object = {}) => db.visit.create({ data: { businessId: bid, jobId: plan.id, propertyId: plan.propertyId, scheduledDate: toDbDate(todayLocal()), ...x } });

describe("crew add-ons", () => {
  it("shows ice melt and cars, and takes 12 cars done", async () => {
    const v = await visit({ assignees: { create: { userId: crew.id } } });
    const stop = (await runStops(bid, todayLocal(), crew.id)).find((s) => s.visitId === v.id)!;
    expect(stop).toMatchObject({ iceMelt: true, cars: 12 });
    expect(stop.extras.slice(0, 2)).toEqual(["Ice melt", expect.stringContaining("12 cars")]);
    me.current = crew;
    const { POST } = await import("@/app/api/run/route");
    const r = await POST(new Request("http://x/api/run", { method: "POST", body: JSON.stringify({ visitId: v.id, to: "COMPLETED", iceMeltApplied: true, carsCleared: 12 }) }));
    expect(r.status).toBe(200);
    expect(await db.visit.findUniqueOrThrow({ where: { id: v.id }, include: { charges: true } })).toMatchObject({ state: "COMPLETED", charges: expect.arrayContaining([expect.objectContaining({ name: "Clean off cars", totalCents: 12000 })]) });
  });
  it("a Done from a phone with no signal is never thrown away without a word", async () => {
    me.current = crew;
    const { POST } = await import("@/app/api/run/route");
    const done = (visitId: string, agoMs: number) => POST(new Request("http://x/api/run", { method: "POST", body: JSON.stringify({ visitId, to: "COMPLETED", iceMeltApplied: false, agoMs }) }));
    const mine = (x: object = {}) => visit({ assignees: { create: { userId: crew.id } }, ...x });
    const state = async (id: string) => (await db.visit.findUniqueOrThrow({ where: { id } })).state;
    // Skipped by a lower depth: it was cleared all the same.
    const depth = await mine({ state: "SKIPPED", skipReason: "BELOW_TRIGGER", skippedAt: new Date() });
    expect((await done(depth.id, 60_000)).status).toBe(200);
    expect(await state(depth.id)).toBe("COMPLETED");
    // Not finished after all (its checklist isn't done): skipped as it was.
    const item = await mine({ state: "SKIPPED", skipReason: "BELOW_TRIGGER", skippedAt: new Date() });
    const need = vi.spyOn(await import("@/server/ops/visits"), "transitionVisit").mockRejectedValueOnce(new (await import("@/server/status/visit")).TransitionError("Finish the checklist"));
    expect((await done(item.id, 60_000)).status).toBe(409);
    need.mockRestore();
    expect(await db.visit.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ state: "SKIPPED", skipReason: "BELOW_TRIGGER" });
    // Taken off by a person: said so, and left.
    const off = await mine();
    await transitionVisit(owner, off.id, "SKIPPED", { skipReason: "BELOW_TRIGGER" });
    expect(await (await done(off.id, 60_000)).json()).toEqual({ error: "it was skipped" });
    expect((await done((await mine({ state: "CANCELLED" })).id, 60_000)).status).toBe(409);
    // Reopened since: the Done that was sent before is not applied again; one tapped after it is.
    const again = await mine();
    await transitionVisit(owner, again.id, "COMPLETED");
    await transitionVisit(owner, again.id, "SCHEDULED");
    expect((await done(again.id, 60_000)).status).toBe(409);
    expect(await state(again.id)).toBe("SCHEDULED");
    expect((await done(again.id, 0)).status).toBe(200);
  });
  it("says who had already finished a stop, and whose work it counts as", async () => {
    const v = await visit();
    await transitionVisit(owner, v.id, "COMPLETED");
    me.current = crew;
    const { POST } = await import("@/app/api/run/route");
    const r = await (await POST(new Request("http://x/api/run", { method: "POST", body: JSON.stringify({ visitId: v.id, to: "EN_ROUTE" }) }))).json();
    expect(r).toMatchObject({ ok: true, noop: true, state: "COMPLETED", by: expect.any(String) });
    expect((await dayProgress(bid, todayLocal())).find((p) => p.id === owner.id)).toBeTruthy();
  });
  it("a stop given only to someone who has left is open to the crew and the owner", async () => {
    const v = await visit({ assignees: { create: { userId: left.id } } });
    for (const u of [crew, owner]) expect((await runStops(bid, todayLocal(), u.id)).map((s) => s.visitId)).toContain(v.id);
    expect(await db.visit.count({ where: { id: v.id, ...visitScope(crew) } })).toBe(1);
  });
  it("one more car keeps the price the others were booked at", async () => {
    await db.jobLineItem.updateMany({ where: { jobId: plan.id }, data: { quantity: 1, totalCents: 1000 } });
    await updatePlan(owner, plan.id, { clearCars: 2 });
    expect(await db.jobLineItem.findFirstOrThrow({ where: { jobId: plan.id } })).toMatchObject({ unitPriceCents: 1000, totalCents: 2000 });
  });
});
