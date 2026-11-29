// Against a real database: renewals go by property, pausing a plan takes its stop off the route, and a done clearing
// keeps the depth it was done at (terms 4.4: snow that falls after we leave counts toward the next visit).
import { beforeAll, describe, expect, it } from "vitest";
import { todayLocal, toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { AutoConfig, renewalList } from "@/server/ops/automations";
import { invoiceUnbilled } from "@/server/ops/invoices";
import { renewable, renewalCandidates, renewPlan, setPlanPaused } from "@/server/ops/jobs";
import { finishStorm, setStormDepth } from "@/server/ops/storms";
import { setVisitDepth, transitionVisit } from "@/server/ops/visits";
import { runStops } from "@/server/runner";

const uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const tiers = [{ overCm: 10, addCents: 1500 }, { overCm: 15, addCents: 3000 }];
const year = Number(todayLocal().slice(0, 4));

let bid: string, owner: { id: string; businessId: string }, crew: typeof owner, now: { id: string }, next: { id: string };
let n = 0;
const client = () => db.client.create({ data: { businessId: bid, firstName: "Pat", lastName: uid(), email: `${uid()}@example.com`, source: "PHONE" } });
const property = (clientId: string) => db.property.create({ data: { businessId: bid, clientId, formatted: `${++n} Elm St SW, Calgary`, normalized: uid() } });
const plan = async (seasonId: string, x: object = {}, at?: { clientId: string; propertyId: string }) => {
  const clientId = at?.clientId ?? (await client()).id, propertyId = at?.propertyId ?? (await property(clientId)).id;
  return db.job.create({ data: { businessId: bid, number: ++n, clientId, propertyId, seasonId, kind: "SNOW_PLAN", title: "Every snowfall", billingType: "PER_VISIT", invoiceSchedule: "PER_SNOW_EVENT", snowBillingMode: "PER_PUSH", pricePerPushCents: 3000, triggerCm: 2,
    lineItems: { create: [{ name: "Snow shovelling, every snowfall (per push)", quantity: 1, unitPriceCents: 3000, totalCents: 3000, perVisit: true }] }, ...x } });
};
const storm = (measuredCm: number) => db.snowEvent.create({ data: { businessId: bid, seasonId: now.id, number: ++n, name: "S", status: "ACTIVE", measuredCm, activatedAt: new Date() } });
const stop = (j: { id: string; propertyId: string }, snowEventId: string, x: object = {}) =>
  db.visit.create({ data: { businessId: bid, jobId: j.id, propertyId: j.propertyId, snowEventId, pushNumber: 1, scheduledDate: toDbDate(todayLocal()), source: "SNOW_EVENT", assignees: { create: { userId: crew.id } }, ...x } });
const charges = async (visitId: string) => (await db.visitCharge.findMany({ where: { visitId } })).map((c) => [c.name, c.totalCents]);

beforeAll(async () => {
  bid = (await db.business.create({ data: { slug: `od-${uid()}`, name: "T" } })).id;
  const user = (role: "OWNER" | "CREW") => db.user.create({ data: { businessId: bid, email: `${uid()}@example.com`, role } });
  [owner, crew] = [await user("OWNER"), await user("CREW")];
  const season = (from: number) => db.season.create({ data: { businessId: bid, name: `Winter ${from}`, startsOn: toDbDate(`${from}-01-01`), endsOn: toDbDate(`${from}-12-31`), defaultTriggerCm: 2 } });
  [now, next] = [await season(year), await season(year + 1)];
});

describe("renewals", () => {
  it("are one per property: renewing one driveway leaves the client's other one on the list", async () => {
    const c = await client(), [a, b] = [await property(c.id), await property(c.id)];
    for (const p of [a, b]) await plan(now.id, {}, { clientId: c.id, propertyId: p.id });
    const listed = async () => [await renewalCandidates(bid, next.id), (await renewalList(bid, AutoConfig.parse({}))).list.map((d) => d.client.id)];
    expect(await listed()).toEqual([[c.id], [c.id]]);

    expect(await renewPlan(bid, c.id, { clientId: c.id }, a.id)).toMatchObject({ propertyId: a.id, seasonId: next.id });
    expect(await listed()).toEqual([[c.id], [c.id]]);
    expect((await renewable(bid, next.id, c.id)).map((p) => p.propertyId)).toEqual([b.id]);

    const second = await renewPlan(bid, c.id, { clientId: c.id }, b.id);
    expect(second).toMatchObject({ propertyId: b.id, seasonId: next.id });
    expect(await listed()).toEqual([[], []]);
    // Asked again (a second tap, or no property named): nothing new.
    expect((await renewPlan(bid, c.id, { clientId: c.id }, b.id)).id).toBe(second.id);
    await renewPlan(bid, c.id, { clientId: c.id });
    expect(await db.job.count({ where: { clientId: c.id, seasonId: next.id } })).toBe(2);
    // Somebody else's driveway can't be named.
    const other = await plan(now.id);
    await expect(renewPlan(bid, c.id, { clientId: c.id }, other.propertyId)).rejects.toThrow(/No previous plan/);
  });
});

describe("pausing a plan in a storm", () => {
  it("takes its stop off the route, leaves one being cleared, and resuming puts it back while the storm is on", async () => {
    const ev = await storm(5);
    const [open, onWay, there] = [await plan(now.id), await plan(now.id), await plan(now.id)];
    const [v, w, x] = [await stop(open, ev.id), await stop(onWay, ev.id, { state: "EN_ROUTE", enRouteAt: new Date() }), await stop(there, ev.id, { state: "IN_PROGRESS" })];
    const route = async () => (await runStops(bid, todayLocal(), crew.id)).map((s) => s.visitId);
    const state = async (id: string) => (await db.visit.findUniqueOrThrow({ where: { id } })).state;
    expect(await route()).toEqual(expect.arrayContaining([v.id, w.id, x.id]));

    for (const j of [open, onWay, there]) await setPlanPaused(owner, j.id, true);
    expect(await route()).toEqual([x.id]); // someone is there
    expect([await state(v.id), await state(w.id), await state(x.id)]).toEqual(["CANCELLED", "CANCELLED", "IN_PROGRESS"]);
    await setPlanPaused(owner, open.id, true); // twice: still the one pause to undo

    await setPlanPaused(owner, open.id, false);
    expect(await route()).toEqual(expect.arrayContaining([v.id, x.id]));
    expect(await state(v.id)).toBe("SCHEDULED");
    // Resumed after the storm is over: that stop is not coming back.
    await transitionVisit(owner, v.id, "COMPLETED");
    await transitionVisit(owner, x.id, "COMPLETED");
    await finishStorm(owner, ev.id);
    await setPlanPaused(owner, onWay.id, false);
    expect(await state(w.id)).toBe("CANCELLED");
    expect((await db.job.findUniqueOrThrow({ where: { id: onWay.id } })).planPausedAt).toBeNull();
  });
});

describe("a done clearing's depth", () => {
  it("is the storm's when it was done: a storm depth changed later doesn't re-price it", async () => {
    const ev = await storm(12);
    const [a, b, own, per] = [await plan(now.id, { depthTiers: tiers }), await plan(now.id, { depthTiers: tiers }), await plan(now.id, { depthTiers: tiers }), await plan(now.id, { depthTiers: tiers, snowBillingMode: "PER_EVENT" })];
    const [va, vb, vo, vp] = [await stop(a, ev.id), await stop(b, ev.id), await stop(own, ev.id), await stop(per, ev.id)];
    for (const v of [va, vb, vp]) await transitionVisit(crew, v.id, "COMPLETED");
    await transitionVisit(crew, vo.id, "COMPLETED", { depthCm: 4 }); // the crew's own measurement
    const at12 = [["Snow clearing (per push), 11–15 cm", 4500]];
    expect(await charges(va.id)).toEqual(at12);
    expect(await charges(vo.id)).toEqual([["Snow clearing (per push), up to 10 cm", 3000]]);

    // More fell after we left: that is the next visit's snow.
    await setStormDepth(owner, ev.id, 20);
    expect(await charges(va.id)).toEqual(at12);
    expect(await charges(vo.id)).toEqual([["Snow clearing (per push), up to 10 cm", 3000]]);
    expect(await charges(vp.id)).toEqual([["Snow clearing (storm), 11–15 cm", 4500]]);
    // Nor does a lower storm depth lower it by itself...
    await setStormDepth(owner, ev.id, 8);
    expect(await charges(vb.id)).toEqual(at12);
    // ...and reopening it to fix something else, then Done again, keeps the depth it was first done at.
    await setStormDepth(owner, ev.id, 20);
    await transitionVisit(owner, va.id, "SCHEDULED");
    await transitionVisit(owner, va.id, "COMPLETED");
    expect(await charges(va.id)).toEqual(at12);
    // A stop done now is at today's depth.
    const late = await stop(await plan(now.id, { depthTiers: tiers }), ev.id);
    await transitionVisit(crew, late.id, "COMPLETED");
    expect(await charges(late.id)).toEqual([["Snow clearing (per push), over 15 cm", 6000]]);

    // The owner corrects one visit's depth: that visit is re-priced, and it shows the new depth.
    await setVisitDepth(owner, vb.id, 8);
    expect(await charges(vb.id)).toEqual([["Snow clearing (per push), up to 10 cm", 3000]]);
    expect((await db.visit.findUniqueOrThrow({ where: { id: vb.id } })).depthCm).toBe(8);
    await setStormDepth(owner, ev.id, 30);
    expect(await charges(vb.id)).toEqual([["Snow clearing (per push), up to 10 cm", 3000]]);
    // Not one still to do, and not one already on an invoice.
    const todo = await stop(await plan(now.id, { depthTiers: tiers }), ev.id);
    await expect(setVisitDepth(owner, todo.id, 8)).rejects.toThrow(/done/);
    await invoiceUnbilled(owner, { clientId: a.clientId, visitId: va.id });
    await expect(setVisitDepth(owner, va.id, 8)).rejects.toThrow(/invoice/);
    expect(await charges(va.id)).toEqual(at12);
  });
});
