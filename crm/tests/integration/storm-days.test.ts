// Storms past 24 hours, against a real database: each plan's next visit is added once, priced by its own new snow.
import { expect, it, vi } from "vitest";
import { addDays, localDayStart, todayLocal, toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { addPush, addStormDays, pushSize, setStormDepth } from "@/server/ops/storms";
import { setJobClosed, updatePlan } from "@/server/ops/jobs";
import { runStops } from "@/server/runner";
import { deleteVisit, transitionVisit } from "@/server/ops/visits";

vi.mock("@/server/forecast", async (orig) => ({ ...(await orig<typeof import("@/server/forecast")>()), forecast: async () => [] }));

const H = 3_600_000, uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

async function setup(settings: object = {}) {
  const now = new Date();
  const b = await db.business.create({ data: { slug: `sd-${uid()}`, name: "T", settings } });
  const u = await db.user.create({ data: { businessId: b.id, email: `${uid()}@example.com`, role: "OWNER" } });
  const season = await db.season.create({ data: { businessId: b.id, name: uid(), startsOn: toDbDate("2026-01-01"), endsOn: toDbDate("2030-01-01"), defaultTriggerCm: 2 } });
  // 4 cm a day for the last 30 hours, after a 12 cm first day.
  const snowLog = Array.from({ length: 30 }, (_, i) => ({ t: new Date(now.getTime() - (30 - i) * H).toISOString(), h: 1, cm: 4 / 24 }));
  const ev = await db.snowEvent.create({ data: { businessId: b.id, seasonId: season.id, number: 1, name: "Big storm", status: "ACTIVE", measuredCm: 12, activatedAt: new Date(now.getTime() - 30 * H), snowLog } });
  let n = 0;
  const plan = async (job: object = {}, visit: object = {}) => {
    const c = await db.client.create({ data: { businessId: b.id, firstName: "Pat", lastName: "Lee", email: `${uid()}@example.com`, source: "PHONE" } });
    const p = await db.property.create({ data: { businessId: b.id, clientId: c.id, formatted: "5 Elm St SW", normalized: uid() } });
    const j = await db.job.create({ data: { businessId: b.id, number: ++n, clientId: c.id, propertyId: p.id, seasonId: season.id, kind: "SNOW_PLAN", title: "Snow", billingType: "PER_VISIT", invoiceSchedule: "PER_SNOW_EVENT", snowBillingMode: "PER_PUSH", pricePerPushCents: 3000, depthTiers: [{ overCm: 10, addCents: 1500 }], ...job } });
    await db.visit.create({ data: { businessId: b.id, jobId: j.id, propertyId: p.id, snowEventId: ev.id, pushNumber: 1, scheduledDate: toDbDate(todayLocal()), source: "SNOW_EVENT", state: "COMPLETED", completedAt: new Date(now.getTime() - 25 * H), ...visit } });
    return j;
  };
  const second = (jobId: string) => db.visit.findMany({ where: { jobId, pushNumber: { gt: 1 } } });
  return { user: { id: u.id, businessId: b.id }, ev, plan, second, now, storm: () => db.snowEvent.findUniqueOrThrow({ where: { id: ev.id }, include: { season: true } }) };
}

it("adds the next day's visit once, priced by the new snow, and leaves out whoever said one visit", async () => {
  const s = await setup();
  const a = await s.plan(), one = await s.plan({ oneVisitPerStorm: true }), paused = await s.plan({ planPausedAt: new Date() }), deep = await s.plan({ triggerCm: 6 });
  const open = await s.plan({}, { state: "SCHEDULED", completedAt: null }), later = await s.plan({}, { completedAt: new Date(s.now.getTime() - 5 * H) });
  await addStormDays(s.now, []);
  await addStormDays(s.now, []); // the next hour's run
  const [v, ...more] = await s.second(a.id);
  expect(more).toEqual([]);
  expect(v).toMatchObject({ state: "SCHEDULED", depthCm: 4, pushNumber: 2, source: "SNOW_EVENT" });
  for (const j of [one, paused, deep, open, later]) expect(await s.second(j.id)).toEqual([]);
  expect(await s.storm()).toMatchObject({ pushCount: 2, autoPushes: [2] });
  await transitionVisit(s.user, v.id, "COMPLETED");
  // 4 cm of new snow: the plain price, not the 12 cm storm's deeper tier.
  expect((await db.visitCharge.findMany({ where: { visitId: v.id } })).map((c) => c.totalCents)).toEqual([3000]);
  expect(await addStormDays(s.now, [])).toBe(0);
});

it("a new storm depth doesn't hand that day's round to anyone else, and a push by hand comes after it", async () => {
  const s = await setup();
  const a = await s.plan(), one = await s.plan({ oneVisitPerStorm: true }), deep = await s.plan({ triggerCm: 10 });
  await addStormDays(s.now, []);
  await setStormDepth(s.user, s.ev.id, 20);
  expect(await s.second(deep.id)).toEqual([]);
  expect(await s.second(a.id)).toHaveLength(1);
  const size = await pushSize(await s.storm());
  expect(size).toBe(1); // not the one-visit plan, nor the one whose visit for that day is still to do
  await addPush(s.user, s.ev.id, { push: 3, visits: size });
  expect((await s.second(deep.id)).map((v) => v.pushNumber)).toEqual([3]);
  expect(await s.second(one.id)).toEqual([]);
});

it("a driveway another storm has just cleared, or still has to do, isn't given a second visit", async () => {
  const s = await setup();
  const [cleared, waiting, free] = [await s.plan(), await s.plan(), await s.plan()];
  const two = await db.snowEvent.create({ data: { businessId: s.user.businessId, seasonId: s.ev.seasonId, number: 2, name: "Second storm", status: "ACTIVE", measuredCm: 5, activatedAt: new Date(s.now.getTime() - 10 * H) } });
  const visit = (j: typeof free, x: object) => db.visit.create({ data: { businessId: s.user.businessId, jobId: j.id, propertyId: j.propertyId, snowEventId: two.id, pushNumber: 1, scheduledDate: toDbDate(todayLocal()), source: "SNOW_EVENT", ...x } });
  await visit(cleared, { state: "COMPLETED", completedAt: new Date(s.now.getTime() - 5 * H) });
  await visit(waiting, {});
  expect(await addStormDays(s.now, [])).toBe(1);
  const extra = async (j: typeof free) => (await s.second(j.id)).length;
  expect([await extra(cleared), await extra(waiting), await extra(free)]).toEqual([0, 0, 1]);
  // 24 hours after the other storm's clearing, another visit is due, for the snow since that clearing only.
  const later = new Date(s.now.getTime() + 20 * H);
  const more = Array.from({ length: 20 }, (_, i) => ({ t: new Date(s.now.getTime() + i * H).toISOString(), h: 1, cm: 4 / 24 }));
  await db.snowEvent.update({ where: { id: s.ev.id }, data: { snowLog: [...(s.ev.snowLog as object[]), ...more] } });
  await addStormDays(later, []);
  expect(await s.second(cleared.id)).toMatchObject([{ depthCm: 4 }]); // 25 hours of it, not the 45 since this storm's own
});

it("a depth measured after an extra day doesn't reprice the rounds before it", async () => {
  const s = await setup();
  const j = await s.plan({ depthTiers: [{ overCm: 10, addCents: 1500 }] });
  await db.snowEvent.update({ where: { id: s.ev.id }, data: { measuredCm: 8 } });
  expect(await addStormDays(s.now, [])).toBe(1);
  await setStormDepth(s.user, s.ev.id, 12);
  expect((await db.visit.findMany({ where: { jobId: j.id }, orderBy: { pushNumber: "asc" } })).map((v) => v.depthCm)).toEqual([8, 4]);
});

it("a visit taken off the route isn't added again, by the hour or by a new depth", async () => {
  const s = await setup();
  const j = await s.plan();
  expect(await addStormDays(s.now, [])).toBe(1);
  await deleteVisit(s.user, (await s.second(j.id))[0].id);
  expect(await addStormDays(s.now, [])).toBe(0);
  await setStormDepth(s.user, s.ev.id, 14);
  expect((await s.second(j.id)).map((v) => v.state)).toEqual(["CANCELLED"]);
});

it("a stop the client waved off for the other storm an hour ago isn't added for this one", async () => {
  const s = await setup();
  const j = await s.plan();
  const two = await db.snowEvent.create({ data: { businessId: s.user.businessId, seasonId: s.ev.seasonId, number: 2, name: "Second storm", status: "ACTIVE", measuredCm: 5, activatedAt: new Date(s.now.getTime() - 10 * H) } });
  await db.visit.create({ data: { businessId: s.user.businessId, jobId: j.id, propertyId: j.propertyId, snowEventId: two.id, pushNumber: 1, scheduledDate: toDbDate(todayLocal()), source: "SNOW_EVENT", state: "SKIPPED", skippedAt: new Date(s.now.getTime() - H), skipReason: "CLIENT_CANCELLED" } });
  expect(await addStormDays(s.now, [])).toBe(0);
});

it("an extra day leaves a per-storm charge to the whole storm, and prices a late round by what it cleared", async () => {
  const s = await setup();
  const once = await s.plan({ snowBillingMode: "PER_EVENT", depthTiers: [{ overCm: 10, addCents: 1500 }] });
  const late = await s.plan({}, { state: "SCHEDULED", completedAt: null });
  await s.plan();
  await db.snowEvent.update({ where: { id: s.ev.id }, data: { measuredCm: 8 } });
  expect(await addStormDays(s.now, [])).toBe(2); // the late one has its first round open
  const first = (jobId: string) => db.visit.findFirstOrThrow({ where: { jobId, pushNumber: 1 } });
  expect((await first(once.id)).depthCm).toBeNull();
  // Cleared a day after the rest, long enough ago for its own next day: its depth is kept too.
  await db.visit.update({ where: { id: (await first(late.id)).id }, data: { state: "COMPLETED", completedAt: new Date(s.now.getTime() - 25 * H) } });
  expect(await addStormDays(s.now, [])).toBe(1);
  expect((await first(late.id)).depthCm).toBe(8);
});

it("a clearing of a plan that gets no extra day isn't repriced by that day's snow either", async () => {
  const s = await setup();
  await s.plan();
  const tiers = { depthTiers: [{ overCm: 10, addCents: 1500 }] };
  const one = await s.plan({ oneVisitPerStorm: true, ...tiers }), deep = await s.plan({ triggerCm: 5, ...tiers });
  await db.snowEvent.update({ where: { id: s.ev.id }, data: { measuredCm: 8 } });
  expect(await addStormDays(s.now, [])).toBe(1);
  await setStormDepth(s.user, s.ev.id, 14);
  for (const j of [one, deep]) expect((await db.visit.findFirstOrThrow({ where: { jobId: j.id, pushNumber: 1 } })).depthCm).toBe(8);
});

it("a per-storm charge that lands on the extra day's visit goes by the whole storm", async () => {
  const s = await setup();
  const j = await s.plan({ snowBillingMode: "PER_EVENT", depthTiers: [{ overCm: 10, addCents: 1500 }] }, { state: "SKIPPED", completedAt: null, skippedAt: new Date(s.now.getTime() - 25 * H), skipReason: "BLOCKED_BY_CAR" });
  expect(await addStormDays(s.now, [])).toBe(1);
  await transitionVisit(s.user, (await s.second(j.id))[0].id, "COMPLETED");
  const base = await db.job.findUniqueOrThrow({ where: { id: j.id } });
  expect((await db.visitCharge.findMany({ where: { visit: { jobId: j.id } } })).reduce((n, c) => n + c.totalCents, 0)).toBe((base.pricePerPushCents ?? 0) + 1500);
});

it("a Done sent late, from a phone with no signal, is timed when it was tapped", async () => {
  const s = await setup();
  const j = await s.plan({}, { state: "SCHEDULED", completedAt: null });
  const v = await db.visit.findFirstOrThrow({ where: { jobId: j.id } });
  const ago = async () => { const x = await db.visit.findUniqueOrThrow({ where: { id: v.id } }); return [x.arrivedAt, x.completedAt].map((d) => Math.round((Date.now() - d!.getTime()) / 60_000)); };
  await transitionVisit(s.user, v.id, "IN_PROGRESS", { agoMs: 5 * H });
  await transitionVisit(s.user, v.id, "COMPLETED", { agoMs: 5 * H - 12 * 60_000 });
  expect(await ago()).toEqual([300, 288]);
});

it("taking a visit off the route at the moment the crew finish it leaves it done", async () => {
  const s = await setup();
  const j = await s.plan({}, { state: "SCHEDULED", completedAt: null });
  const v = await db.visit.findFirstOrThrow({ where: { jobId: j.id } });
  const [del] = await Promise.allSettled([deleteVisit(s.user, v.id), transitionVisit(s.user, v.id, "COMPLETED")]);
  const after = await db.visit.findUniqueOrThrow({ where: { id: v.id }, include: { charges: true } });
  expect(after.state === "CANCELLED" && after.charges.length > 0).toBe(false);
  if (del.status === "rejected") expect(after.state).toBe("COMPLETED");
});

it("a person who looked and skipped it as too shallow counts, in either storm", async () => {
  const s = await setup();
  const j = await s.plan();
  const two = await db.snowEvent.create({ data: { businessId: s.user.businessId, seasonId: s.ev.seasonId, number: 2, name: "Second storm", status: "ACTIVE", measuredCm: 5, activatedAt: new Date(s.now.getTime() - 10 * H) } });
  const v = await db.visit.create({ data: { businessId: s.user.businessId, jobId: j.id, propertyId: j.propertyId, snowEventId: two.id, pushNumber: 1, scheduledDate: toDbDate(todayLocal()), source: "SNOW_EVENT" } });
  await transitionVisit(s.user, v.id, "SKIPPED", { skipReason: "BELOW_TRIGGER" });
  expect(await addStormDays(new Date(), [])).toBe(0);
});

it("a depth lowered by mistake and put back brings the stop back, once; one a person skipped stays skipped", async () => {
  const s = await setup();
  await db.snowEvent.update({ where: { id: s.ev.id }, data: { measuredCm: 10 } });
  await s.plan(); // low trigger: keeps the storm's rounds going
  const j = await s.plan({ triggerCm: 8 }, { state: "SCHEDULED", completedAt: null }), p = await s.plan({ triggerCm: 8 }, { state: "SCHEDULED", completedAt: null });
  await transitionVisit(s.user, (await db.visit.findFirstOrThrow({ where: { jobId: p.id } })).id, "SKIPPED", { skipReason: "BELOW_TRIGGER" });
  const open = async (jobId: string) => (await db.visit.findMany({ where: { jobId, state: "SCHEDULED" } })).map((v) => v.pushNumber);
  await setStormDepth(s.user, s.ev.id, 4);
  expect(await open(j.id)).toEqual([]);
  await setStormDepth(s.user, s.ev.id, 10);
  expect([await open(j.id), await open(p.id)]).toEqual([[1], []]);
  // Lowered, a push added meanwhile, put back: one visit, on the round that's on.
  await setStormDepth(s.user, s.ev.id, 4);
  await addPush(s.user, s.ev.id, { push: 2, visits: await pushSize(await s.storm()) });
  await setStormDepth(s.user, s.ev.id, 10);
  expect(await open(j.id)).toEqual([2]);
});

it("after midnight, what a storm still going left to do is on today's route; a finished storm's isn't", async () => {
  const s = await setup();
  const yesterday = toDbDate(addDays(todayLocal(), -1));
  const j = await s.plan({}, { state: "SCHEDULED", completedAt: null, scheduledDate: yesterday }), done = await s.plan({}, { scheduledDate: yesterday, completedAt: new Date(localDayStart(todayLocal()).getTime() - H) });
  const mine = async () => (await runStops(s.user.businessId, todayLocal(), s.user.id)).map((x) => x.visitId);
  const id = async (job: string) => (await db.visit.findFirstOrThrow({ where: { jobId: job } })).id;
  expect(await mine()).toEqual([await id(j.id)]);
  expect(await mine()).not.toContain(await id(done.id)); // done before midnight: last night's
  await transitionVisit(s.user, await id(j.id), "COMPLETED");
  expect(await mine()).toEqual([await id(j.id)]); // done since: still on tonight's list, so the count is right
  await db.snowEvent.update({ where: { id: s.ev.id }, data: { status: "COMPLETED" } });
  expect(await mine()).toEqual([]);
});

it("a stop a person skipped and the office reopened comes back after a depth takes it off", async () => {
  const s = await setup();
  await db.snowEvent.update({ where: { id: s.ev.id }, data: { measuredCm: 10 } });
  const j = await s.plan({ triggerCm: 8 }, { state: "SCHEDULED", completedAt: null });
  const v = await db.visit.findFirstOrThrow({ where: { jobId: j.id } });
  await transitionVisit(s.user, v.id, "SKIPPED", { skipReason: "BELOW_TRIGGER" });
  await transitionVisit(s.user, v.id, "SCHEDULED");
  await setStormDepth(s.user, s.ev.id, 4);
  await setStormDepth(s.user, s.ev.id, 10);
  expect((await db.visit.findUniqueOrThrow({ where: { id: v.id } })).state).toBe("SCHEDULED");
});

it("Done and Skip at once: one of them, and a skipped stop charges nothing", async () => {
  const s = await setup();
  for (let i = 0; i < 6; i++) {
    const j = await s.plan({}, { state: "SCHEDULED", completedAt: null });
    const v = await db.visit.findFirstOrThrow({ where: { jobId: j.id } });
    const r = await Promise.allSettled([transitionVisit(s.user, v.id, "COMPLETED"), transitionVisit(s.user, v.id, "SKIPPED", { skipReason: "NO_ACCESS" })]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const after = await db.visit.findUniqueOrThrow({ where: { id: v.id }, include: { charges: true } });
    expect(after.charges.length > 0).toBe(after.state === "COMPLETED");
  }
});

it("reopening a plan doesn't bring back a finished storm's return visit", async () => {
  const s = await setup();
  const j = await s.plan();
  const ret = await db.visit.create({ data: { businessId: s.user.businessId, jobId: j.id, propertyId: j.propertyId, snowEventId: s.ev.id, pushNumber: 9, isReturn: true, returnPriceCents: 1500, scheduledDate: toDbDate(todayLocal()) } });
  await setJobClosed(s.user, j.id, true);
  await db.snowEvent.update({ where: { id: s.ev.id }, data: { status: "COMPLETED" } });
  await setJobClosed(s.user, j.id, false);
  expect((await db.visit.findUniqueOrThrow({ where: { id: ret.id } })).state).toBe("CANCELLED");
});

it("deeper snow puts a plan that now qualifies on the round that's on, not on the earlier ones too", async () => {
  const s = await setup();
  await s.plan();
  await db.snowEvent.update({ where: { id: s.ev.id }, data: { measuredCm: 4 } });
  const size = await pushSize(await s.storm());
  await addPush(s.user, s.ev.id, { push: 2, visits: size });
  const mk = async (job: object) => { const j = await s.plan({ triggerCm: 8, ...job }); await db.visit.deleteMany({ where: { jobId: j.id } }); return j; };
  const deep = await mk({}), one = await mk({ oneVisitPerStorm: true });
  await setStormDepth(s.user, s.ev.id, 10);
  const pushes = async (jobId: string) => (await db.visit.findMany({ where: { jobId } })).map((v) => v.pushNumber);
  expect(await pushes(deep.id)).toEqual([2]);
  expect(await pushes(one.id)).toEqual([1]);
});

it("a stop skipped as too shallow in another storm doesn't hold back this one's next day", async () => {
  const s = await setup();
  const j = await s.plan();
  const two = await db.snowEvent.create({ data: { businessId: s.user.businessId, seasonId: s.ev.seasonId, number: 2, name: "Second storm", status: "ACTIVE", measuredCm: 1, activatedAt: new Date(s.now.getTime() - 10 * H) } });
  await db.visit.create({ data: { businessId: s.user.businessId, jobId: j.id, propertyId: j.propertyId, snowEventId: two.id, pushNumber: 1, scheduledDate: toDbDate(todayLocal()), source: "SNOW_EVENT", state: "SKIPPED", skippedAt: new Date(s.now.getTime() - H), skipReason: "BELOW_TRIGGER" } });
  expect(await addStormDays(s.now, [])).toBe(1);
});

it("ice melt turned off reaches the visits still to do", async () => {
  const s = await setup();
  const j = await s.plan({ iceMelt: true });
  expect(await addStormDays(s.now, [])).toBe(1);
  expect((await s.second(j.id))[0].iceMeltApplied).toBe(true);
  await transitionVisit(s.user, (await s.second(j.id))[0].id, "EN_ROUTE"); // already on their way
  await updatePlan(s.user, j.id, { iceMelt: false });
  expect((await s.second(j.id))[0].iceMeltApplied).toBeNull();
  expect((await db.visit.findFirstOrThrow({ where: { jobId: j.id, pushNumber: 1 } })).state).toBe("COMPLETED");
});

it("does nothing when it's switched off or the storm is finished", async () => {
  const off = await setup({ stormDays: false }), over = await setup();
  const a = await off.plan(), b = await over.plan();
  await db.snowEvent.update({ where: { id: over.ev.id }, data: { status: "COMPLETED" } });
  await addStormDays(off.now, []);
  expect([...await off.second(a.id), ...await over.second(b.id)]).toEqual([]);
});
