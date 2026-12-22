// The crew's route: ice melt and cars that were ordered are on the stop, any number of cars can be reported done, and the
// work of someone who has left is open to whoever is on.
import { Prisma } from "@/generated/prisma/client";
import { transitionVisit } from "@/server/ops/visits";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { todayLocal, toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { setStormDepth } from "@/server/ops/storms";
import { saveAnswers } from "@/server/ops/checklists";
import { answerPrice } from "@/server/ops/drive-size";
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
  it("opening the route says what's left before Done, and starts no checklist", async () => {
    const tpl = await db.checklistTemplate.create({ data: { businessId: bid, name: "Walk", items: [{ id: "a", label: "Gate shut", type: "CHECKBOX", required: true }] } });
    const j = await db.job.create({ data: { businessId: bid, number: 77, clientId: (await db.job.findUniqueOrThrow({ where: { id: plan.id } })).clientId, propertyId: plan.propertyId, kind: "ONE_OFF", title: "Walk", billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT", checklistTemplateId: tpl.id, requireSignature: true } });
    const v = await db.visit.create({ data: { businessId: bid, jobId: j.id, propertyId: plan.propertyId, scheduledDate: toDbDate(todayLocal()), assignees: { create: { userId: crew.id } } } });
    const days = await Promise.all([1, 2, 3].map(() => runStops(bid, todayLocal(), crew.id)));
    for (const d of days) expect(d.find((s) => s.visitId === v.id)!.needs).toBe("the checklist and the client’s signature");
    expect(await db.visitChecklist.count({ where: { visitId: v.id } })).toBe(0);
    await saveAnswers(crew as never, v.id, { a: true });
    expect((await runStops(bid, todayLocal(), crew.id)).find((s) => s.visitId === v.id)!.needs).toBe("the client’s signature");
  });
  it("the crew confirm the driveway's size at the stop", async () => {
    me.current = crew;
    const { POST } = await import("@/app/api/run/route");
    const send = (visitId: string, size: string) => POST(new Request("http://x/api/run", { method: "POST", body: JSON.stringify({ visitId, to: "SIZE", size }) })).then((r) => r.json());
    const season = await db.season.findFirstOrThrow({ where: { businessId: bid } });
    const driveway = async (kind: "SNOW_PLAN" | "ONE_OFF", price: number, x: object = {}) => {
      const cl = await db.client.create({ data: { businessId: bid, firstName: "Size", lastName: "Check", email: `${uid()}@example.com`, source: "PHONE" } });
      const pr = await db.property.create({ data: { businessId: bid, clientId: cl.id, formatted: "7 Elm St SW", normalized: uid(), driveSize: "STANDARD" } });
      const ev = await db.snowEvent.create({ data: { businessId: bid, seasonId: season.id, number: 100 + Math.floor(Math.random() * 1e6), name: "S", status: "ACTIVE", measuredCm: 5 } });
      const j = await db.job.create({ data: { businessId: bid, number: 100 + Math.floor(Math.random() * 1e8), clientId: cl.id, propertyId: pr.id, seasonId: season.id, kind, title: "Snow shovelling", billingType: "PER_VISIT", invoiceSchedule: "PER_SNOW_EVENT", pricePerPushCents: price, ...(kind === "SNOW_PLAN" ? { snowBillingMode: "PER_PUSH" as const } : {}),
        lineItems: { create: [{ name: kind === "SNOW_PLAN" ? "Snow shovelling, every snowfall (per push)" : "Snow shovelling (one-time)", quantity: 1, unitPriceCents: price, totalCents: price, perVisit: true }] }, ...x } });
      const v = await db.visit.create({ data: { businessId: bid, jobId: j.id, propertyId: pr.id, snowEventId: ev.id, scheduledDate: toDbDate(todayLocal()), assignees: { create: { userId: crew.id } } } });
      return { v, j, pr, cl };
    };
    const stop = async (id: string) => (await runStops(bid, todayLocal(), crew.id)).find((s) => s.visitId === id);
    const job = (id: string) => db.job.findUniqueOrThrow({ where: { id } });

    // As booked: saved, nobody asked, the stop stays.
    const same = await driveway("SNOW_PLAN", 3000);
    expect((await stop(same.v.id))!.size).toEqual({ booked: "STANDARD", asks: true });
    expect(await send(same.v.id, "STANDARD")).toEqual({ ok: true, held: false });
    // As booked never touches the price, whatever the price book says now; nor does a bigger one a plan's own price covers.
    for (const price of [2500, 6000]) {
      const own = await driveway("SNOW_PLAN", price);
      expect(await send(own.v.id, "STANDARD")).toEqual({ ok: true, held: false });
      expect((await job(own.j.id)).pricePerPushCents).toBe(price);
    }
    const dear = await driveway("SNOW_PLAN", 6000);
    expect(await send(dear.v.id, "LARGE")).toEqual({ ok: true, held: false });
    expect((await job(dear.j.id)).pricePerPushCents).toBe(6000);
    // Smaller: the lower price, and the extra sidewalk stays.
    const small = await driveway("SNOW_PLAN", 4500);
    await db.property.update({ where: { id: small.pr.id }, data: { driveSize: "LARGE" } });
    await db.jobLineItem.create({ data: { jobId: small.j.id, name: "Extra sidewalk (corner lot / long walk)", unitPriceCents: 1000, totalCents: 1000, perVisit: true } });
    expect(await send(small.v.id, "STANDARD")).toEqual({ ok: true, held: false });
    expect(await job(small.j.id)).toMatchObject({ pricePerPushCents: 3000, sizeHoldAt: null });
    expect(await db.jobLineItem.count({ where: { jobId: small.j.id, name: { startsWith: "Extra sidewalk" } } })).toBe(1);
    expect((await stop(same.v.id))!.size).toBeNull();

    // Bigger: the client is asked, the stop waits off the route, and comes back when they say yes. Sent again: nothing more.
    const big = await driveway("SNOW_PLAN", 3000);
    await transitionVisit(crew, big.v.id, "IN_PROGRESS");
    expect(await send(big.v.id, "LARGE")).toEqual({ ok: true, held: true });
    expect(await stop(big.v.id)).toBeUndefined();
    expect(await db.emailMessage.count({ where: { template: "price.change", entityId: big.j.id } })).toBe(1);
    expect(await send(big.v.id, "STANDARD")).toEqual({ ok: true, held: false, checked: "LARGE" }); // checked: that stands
    expect((await db.property.findUniqueOrThrow({ where: { id: big.pr.id } })).driveSize).toBe("LARGE");
    await answerPrice(big.j.id, true);
    expect(await stop(big.v.id)).toMatchObject({ state: "SCHEDULED", size: null });

    // Cleared at the booked size first: charged as booked, then asked for next time (a plan), or just saved (one-time).
    const now = await driveway("SNOW_PLAN", 3000), once = await driveway("ONE_OFF", 3500);
    for (const d of [now, once]) {
      await transitionVisit(crew, d.v.id, "COMPLETED");
      await send(d.v.id, "LARGE");
    }
    expect((await db.visitCharge.findMany({ where: { visitId: now.v.id } })).map((x) => x.totalCents)).toEqual([3000]);
    expect((await job(now.j.id)).sizeHoldAt).not.toBeNull();
    expect((await job(once.j.id)).sizeHoldAt).toBeNull();
    // Agreed since, and the storm's depth changed: the clearing done at the booked size keeps its price (terms 3.6).
    await answerPrice(now.j.id, true);
    await setStormDepth(owner, now.v.snowEventId!, 9);
    expect((await db.visitCharge.findMany({ where: { visitId: now.v.id } })).map((x) => x.totalCents)).toEqual([3000]);
    // A free redo, or a return, asks nothing.
    const redo = await db.visit.create({ data: { businessId: bid, jobId: once.j.id, propertyId: once.pr.id, snowEventId: once.v.snowEventId, isRedo: true, scheduledDate: toDbDate(todayLocal()), assignees: { create: { userId: crew.id } } } });
    await db.property.update({ where: { id: once.pr.id }, data: { sizeCheckedAt: null, driveSize: "STANDARD" } });
    expect((await stop(redo.id))!.size).toBeNull();
    expect(await send(redo.id, "LARGE")).toEqual({ ok: true, held: false });
    expect((await job(once.j.id)).sizeHoldAt).toBeNull();
    // Two crew at once with different answers: the first stands.
    const two = await driveway("SNOW_PLAN", 3000);
    const both = await Promise.all([send(two.v.id, "LARGE"), send(two.v.id, "STANDARD")]);
    const size = (await db.property.findUniqueOrThrow({ where: { id: two.pr.id } })).driveSize;
    expect(both.filter((x) => x.checked)).toHaveLength(1);
    expect(!!(await job(two.j.id)).sizeHoldAt).toBe(size === "LARGE");
    // Declining cancels what's still to do; one being cleared is finished at the price booked.
    const no = await driveway("SNOW_PLAN", 3000);
    await send(no.v.id, "LARGE");
    await db.visit.update({ where: { id: no.v.id }, data: { state: "IN_PROGRESS" } });
    expect(await stop(no.v.id)).toMatchObject({ state: "IN_PROGRESS" }); // someone is there: it stays on their route
    const other = await db.visit.create({ data: { businessId: bid, jobId: no.j.id, propertyId: no.pr.id, scheduledDate: toDbDate(todayLocal()), state: "EN_ROUTE" } });
    await answerPrice(no.j.id, false);
    expect((await db.visit.findMany({ where: { id: { in: [no.v.id, other.id] } }, orderBy: { createdAt: "asc" } })).map((x) => x.state)).toEqual(["IN_PROGRESS", "CANCELLED"]);
    // Told on the phone, recorded by the owner.
    const ok = await driveway("SNOW_PLAN", 3000);
    await send(ok.v.id, "LARGE");
    await answerPrice(ok.j.id, true, owner);
    expect(await db.activityEvent.findFirst({ where: { entityId: ok.j.id, type: "job.price_accepted" } })).toMatchObject({ actorType: "USER", actorUserId: owner.id });
    // The same Done sent twice at once is one Done, not a refusal.
    const twice = await driveway("ONE_OFF", 3500);
    const done = () => POST(new Request("http://x/api/run", { method: "POST", body: JSON.stringify({ visitId: twice.v.id, to: "COMPLETED" }) })).then((x) => x.status);
    expect(await Promise.all([done(), done()])).toEqual([200, 200]);
    expect(await db.emailMessage.count({ where: { template: "price.change", entityId: once.j.id } })).toBe(0);
  });
  it("a one-off “Snow shovelling” outside any storm is a snow stop like a plan's: size, depth, ice melt", async () => {
    me.current = crew;
    const { POST } = await import("@/app/api/run/route");
    const cl = await db.client.create({ data: { businessId: bid, firstName: "One", lastName: "Off", email: `${uid()}@example.com`, source: "PHONE" } });
    const pr = await db.property.create({ data: { businessId: bid, clientId: cl.id, formatted: "9 Elm St SW", normalized: uid(), driveSize: "STANDARD" } });
    const j = await db.job.create({ data: { businessId: bid, number: 100 + Math.floor(Math.random() * 1e8), clientId: cl.id, propertyId: pr.id, kind: "ONE_OFF", title: "Snow shovelling", billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT",
      lineItems: { create: [{ name: "Snow shovelling (one-time)", quantity: 1, unitPriceCents: 3500, totalCents: 3500, perVisit: true }] } } });
    const v = await db.visit.create({ data: { businessId: bid, jobId: j.id, propertyId: pr.id, scheduledDate: toDbDate(todayLocal()), assignees: { create: { userId: crew.id } } } });
    expect((await runStops(bid, todayLocal(), crew.id)).find((s) => s.visitId === v.id)).toMatchObject({ snow: true, size: { booked: "STANDARD", asks: true } });
    // Bigger than booked: the client is asked to OK the new price, and the job waits, as on a plan.
    expect(await POST(new Request("http://x/api/run", { method: "POST", body: JSON.stringify({ visitId: v.id, to: "SIZE", size: "LARGE" }) })).then((r) => r.json())).toEqual({ ok: true, held: true });
    expect((await db.job.findUniqueOrThrow({ where: { id: j.id } })).sizeHoldAt).not.toBeNull();
  });

  it("a done visit keeps what it was priced with", async () => {
    me.current = crew;
    const { POST } = await import("@/app/api/run/route");
    const season = await db.season.findFirstOrThrow({ where: { businessId: bid } });
    const mk = async (x: object = {}) => {
      const cl = await db.client.create({ data: { businessId: bid, firstName: "Keep", lastName: "Price", email: `${uid()}@example.com`, source: "PHONE" } });
      const pr = await db.property.create({ data: { businessId: bid, clientId: cl.id, formatted: "9 Elm St SW", normalized: uid(), driveSize: "STANDARD" } });
      const ev = await db.snowEvent.create({ data: { businessId: bid, seasonId: season.id, number: 100 + Math.floor(Math.random() * 1e6), name: "S", status: "ACTIVE", measuredCm: 5 } });
      const j = await db.job.create({ data: { businessId: bid, number: 100 + Math.floor(Math.random() * 1e8), clientId: cl.id, propertyId: pr.id, seasonId: season.id, kind: "SNOW_PLAN", title: "Snow", billingType: "PER_VISIT", invoiceSchedule: "PER_SNOW_EVENT", snowBillingMode: "PER_PUSH", pricePerPushCents: 3000, triggerCm: 2,
        lineItems: { create: [{ name: "Snow shovelling, every snowfall (per push)", quantity: 1, unitPriceCents: 3000, totalCents: 3000, perVisit: true }] }, ...x } });
      const v = await db.visit.create({ data: { businessId: bid, jobId: j.id, propertyId: pr.id, snowEventId: ev.id, pushNumber: 1, scheduledDate: toDbDate(todayLocal()), assignees: { create: { userId: crew.id } } } });
      return { v, j, ev };
    };
    const sum = async (id: string) => (await db.visitCharge.findMany({ where: { visitId: id } })).reduce((n, c) => n + c.totalCents, 0);
    const bigger = (j: string) => db.job.update({ where: { id: j }, data: { sizeHoldAt: new Date(), pendingPrice: { size: "LARGE", extraWalk: true, base: 4500, walk: 1000 } } });

    // Sidewalk, cars, ice melt and tiers added since, and a new depth: the same charge.
    const a = await mk();
    await transitionVisit(owner, a.v.id, "COMPLETED");
    await bigger(a.j.id);
    await answerPrice(a.j.id, true, undefined, 5500);
    await updatePlan(owner, a.j.id, { iceMelt: true, clearCars: 2 });
    await db.job.update({ where: { id: a.j.id }, data: { depthTiers: [{ overCm: 5, addCents: 1500 }] } });
    await setStormDepth(owner, a.ev.id, 16);
    expect(await sum(a.v.id)).toBe(3000);
    // Reopened to correct it: the driveway's price it had.
    await transitionVisit(owner, a.v.id, "SCHEDULED");
    await db.job.update({ where: { id: a.j.id }, data: { depthTiers: Prisma.DbNull, iceMelt: false } });
    await updatePlan(owner, a.j.id, { clearCars: 0 });
    await transitionVisit(owner, a.v.id, "COMPLETED", { iceMeltApplied: false });
    expect(await sum(a.v.id)).toBe(3000);
    // Done with no signal before the client said yes, sent after.
    const b = await mk();
    await bigger(b.j.id);
    await answerPrice(b.j.id, true, undefined, 5500);
    expect((await POST(new Request("http://x/api/run", { method: "POST", body: JSON.stringify({ visitId: b.v.id, to: "COMPLETED", agoMs: 3 * 3_600_000, iceMeltApplied: false }) }))).status).toBe(200);
    expect(await sum(b.v.id)).toBe(3000);
    // The next one is at the new price, sidewalk and all.
    const b2 = await db.visit.create({ data: { businessId: bid, jobId: b.j.id, propertyId: b.v.propertyId, snowEventId: b.ev.id, pushNumber: 2, scheduledDate: toDbDate(todayLocal()) } });
    await transitionVisit(owner, b2.id, "COMPLETED", { iceMeltApplied: false });
    expect(await sum(b2.id)).toBe(5500);
    // A price page left open while the price changed agrees to nothing.
    const c = await mk();
    await bigger(c.j.id);
    await answerPrice(c.j.id, true, undefined, 4500);
    expect((await db.job.findUniqueOrThrow({ where: { id: c.j.id } })).sizeHoldAt).not.toBeNull();
    // A yes and a no at once: one answer.
    await Promise.all([answerPrice(c.j.id, true), answerPrice(c.j.id, false)]);
    const after = await db.job.findUniqueOrThrow({ where: { id: c.j.id } });
    expect([!!after.closedAt, after.pricePerPushCents]).toEqual(after.closedAt ? [true, 3000] : [false, 4500]);
    // Two pushes of a per-storm plan done at once: charged once.
    const e = await mk({ snowBillingMode: "PER_EVENT" });
    const e2 = await db.visit.create({ data: { businessId: bid, jobId: e.j.id, propertyId: e.v.propertyId, snowEventId: e.ev.id, pushNumber: 2, scheduledDate: toDbDate(todayLocal()) } });
    await Promise.all([transitionVisit(owner, e.v.id, "COMPLETED"), transitionVisit(owner, e2.id, "COMPLETED")]);
    expect((await sum(e.v.id)) + (await sum(e2.id))).toBe(3000);
    // The crew's size never touches a per-storm price.
    const big = await mk({ snowBillingMode: "PER_EVENT", pricePerPushCents: 9000 });
    await db.property.update({ where: { id: big.v.propertyId }, data: { driveSize: "LARGE" } });
    await POST(new Request("http://x/api/run", { method: "POST", body: JSON.stringify({ visitId: big.v.id, to: "SIZE", size: "STANDARD" }) }));
    expect((await db.job.findUniqueOrThrow({ where: { id: big.j.id } })).pricePerPushCents).toBe(9000);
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
