// Review 30. ONE CLEARING (ops/storms.ts) one path further: a one-time shovel with a day of its own booked while the plan's
// stop is still to do, what the client ordered on a one-time shovel the plan takes over, whose round "this round" is, and
// a job's two rounds. Then the same booking sent again: the first one's emails, the day it says, and who may change what.
import { describe, expect, it, vi } from "vitest";
import { createBooking } from "@/server/booking/create";
import type { Booking } from "@/server/booking/validate";
import { addDays, todayLocal, toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { addPush, setStormDepth, startNewStorm } from "@/server/ops/storms";
import { transitionVisit } from "@/server/ops/visits";

vi.mock("@/server/forecast", async (orig) => ({ ...(await orig<typeof import("@/server/forecast")>()), forecast: async () => [] }));
// L3: what happens while the first booking's route is being looked at (it asks for travel times on the way).
const during = { check: null as null | (() => Promise<void>) };
vi.mock("@/server/routing-matrix", async (orig) => {
  const real = await orig<typeof import("@/server/routing-matrix")>();
  return { ...real, travelMatrix: async (...a: Parameters<typeof real.travelMatrix>) => { await during.check?.(); return real.travelMatrix(...a); } };
});

let n = 0;
const uid = () => `${Date.now().toString(36)}${n++}${Math.random().toString(36).slice(2, 6)}`;
const today = todayLocal(), LNG = -114.1, MIN = 60_000;
const OPEN = ["SCHEDULED", "EN_ROUTE", "IN_PROGRESS"] as const;

async function setup() {
  const bid = (await db.business.create({ data: { slug: `r30-${uid()}`, name: "T" } })).id;
  const o = await db.user.create({ data: { businessId: bid, email: `${uid()}@example.com`, role: "OWNER" } });
  const owner = { id: o.id, businessId: bid };
  await db.season.create({ data: { businessId: bid, name: uid(), startsOn: toDbDate(addDays(today, -60)), endsOn: toDbDate(addDays(today, 60)), defaultTriggerCm: 2 } });
  const person = async (name: string, start: number, end: number) => db.user.create({ data: { businessId: bid, email: `${uid()}@example.com`, name, role: "CREW", startLat: start, startLng: LNG, endLat: end, endLng: LNG } });
  /** A stop already on someone's route today (a job of another client). */
  const stop = async (who: string, street: string, lat: number, sort: number, x: object = {}) => {
    const c = await db.client.create({ data: { businessId: bid, firstName: "Pat", lastName: "Lee", email: `${uid()}@example.com`, source: "PHONE" } });
    const p = await db.property.create({ data: { businessId: bid, clientId: c.id, formatted: `${street}, Calgary, AB`, normalized: uid(), lat, lng: LNG, routeSort: sort } });
    const j = await db.job.create({ data: { businessId: bid, number: 1000 + n++, clientId: c.id, propertyId: p.id, kind: "ONE_OFF", title: "Gutters", billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT" } });
    return db.visit.create({ data: { businessId: bid, jobId: j.id, propertyId: p.id, scheduledDate: toDbDate(today), assignees: { create: [{ userId: who }] }, ...x } });
  };
  const email = `${uid()}@example.com`, meta = { businessId: bid, source: "BOOKING_FORM" as const, sendEmails: false };
  /** The same person at the same address books again, a while after the last time. */
  const book = async (plan: "Every snowfall" | "One-time visit", x: Partial<Booking> = {}, m: object = {}) => {
    await db.request.updateMany({ where: { businessId: bid }, data: { createdAt: new Date(Date.now() - 30 * MIN) } });
    return createBooking({ ...booking(email, plan), ...x }, { ...meta, ...m });
  };
  /** Stops still to do, at every address, whichever storm. */
  const open = () => db.visit.findMany({ where: { businessId: bid, state: { in: [...OPEN] }, job: { title: { not: "Gutters" } } }, include: { job: true, extras: true }, orderBy: { createdAt: "asc" } });
  const billed = async () => (await db.visitCharge.findMany({ where: { businessId: bid } })).reduce((t, c) => t + c.totalCents, 0);
  const notices = async () => (await db.emailMessage.findMany({ where: { businessId: bid, template: "owner.notice" }, orderBy: { createdAt: "asc" } })).map((m) => m.props as { title: string; body: string; path: string });
  /** Every stop still to do is done, one after another: what the season would bill. */
  const doAll = async () => { for (let v = (await open())[0]; v; v = (await open())[0]) await transitionVisit(owner, v.id, "COMPLETED"); return billed(); };
  return { bid, owner, person, stop, book, open, billed, notices, doAll, meta, email };
}
const booking = (email: string, plan: "Every snowfall" | "One-time visit", lat = 51.02): Booking => ({
  name: "New Client", email, phone: "", address: "14 Elm St SW, Calgary, AB", access: "", notes: "", plan, payment: "Cash", date: "",
  services: ["Snow shovelling"], icemelt: false, estimate: "$35", clearCars: 0, size: "Standard", extraWalk: false, lat, lng: LNG, placeId: "", postalCode: "",
});
const stops = (vs: { job: { kind: string }; snowEventId: string | null }[]) => vs.map((v) => [v.job.kind, v.snowEventId]);

describe("M2: a plan client's one-time shovel for today, booked while the plan's storm stop is still to do", () => {
  it("rides the storm and the plan's untouched stop comes off: one stop, $35 (not two, $65)", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    const plan = await s.book("Every snowfall");
    expect(stops(await s.open())).toEqual([["SNOW_PLAN", ev.id]]);
    await s.book("One-time visit", { date: today });
    expect(stops(await s.open())).toEqual([["ONE_OFF", ev.id]]);
    expect(await db.visit.count({ where: { jobId: plan.jobId!, state: "CANCELLED" } })).toBe(1);
    expect(await s.doAll()).toBe(3500);
    expect(await db.visit.count({ where: { businessId: s.bid, state: "COMPLETED" } })).toBe(1);
  });

  it("with the one-time shovel cancelled before anyone went, the plan's stop goes back: one stop, $30", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    const plan = await s.book("Every snowfall");
    const [planStop] = await s.open();
    await s.book("One-time visit", { date: today });
    const [once] = await s.open();
    await transitionVisit(s.owner, once.id, "CANCELLED");
    expect((await s.open()).map((v) => [v.id, v.jobId, v.snowEventId])).toEqual([[planStop.id, plan.jobId, ev.id]]);
    expect(await db.visit.count({ where: { jobId: plan.jobId! } })).toBe(1);
    expect(await s.doAll()).toBe(3000);
  });

  it("someone is already on the way to the plan's stop: both are the storm's, and the first Done takes the other off ($30 once)", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("Every snowfall");
    const [planStop] = await s.open();
    await transitionVisit(s.owner, planStop.id, "EN_ROUTE");
    await s.book("One-time visit", { date: today });
    expect(stops(await s.open())).toEqual([["SNOW_PLAN", ev.id], ["ONE_OFF", ev.id]]);
    await transitionVisit(s.owner, planStop.id, "COMPLETED");
    expect(await s.open()).toEqual([]);
    expect(await s.billed()).toBe(3000);
  });

  it("unchanged: one dated today after the plan's stop was done is an extra visit (terms 7.4), and one for the next snowfall waits beside the plan's open stop", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("Every snowfall");
    await s.book("One-time visit");
    expect((await s.open()).map((v) => [v.job.kind, v.snowEventId, v.scheduledDate])).toEqual([["SNOW_PLAN", ev.id, toDbDate(today)], ["ONE_OFF", null, null]]);
    await transitionVisit(s.owner, (await s.open())[0].id, "COMPLETED");
    await s.book("One-time visit", { date: today, notes: "again, please" });
    expect((await s.open()).map((v) => [v.job.kind, v.snowEventId, v.scheduledDate])).toEqual([["ONE_OFF", null, null], ["ONE_OFF", null, toDbDate(today)]]);
  });
});

describe("L1: what the client ordered on a one-time shovel the plan takes over", () => {
  it("goes on the plan's visit for that storm at the price they booked it at, and the owner is told", async () => {
    const s = await setup();
    await s.book("Every snowfall");
    const once = await s.book("One-time visit", { icemelt: true, estimate: "$40" });
    const waiting = await db.visit.findFirstOrThrow({ where: { jobId: once.jobId! } });
    await db.visitExtra.create({ data: { businessId: s.bid, visitId: waiting.id, serviceKey: "salt_steps", name: "Salt the steps", unitPriceCents: 700 } }); // added from their page
    const number = (await db.job.findUniqueOrThrow({ where: { id: once.jobId! } })).number;
    await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    const [stop, ...rest] = await s.open();
    expect([stop.job.kind, rest.length]).toEqual(["SNOW_PLAN", 0]);
    expect((await db.job.findUniqueOrThrow({ where: { id: once.jobId! } })).closeReason).toBe("Replaced by their every-snowfall plan");
    expect(stop.extras.map((e) => [e.serviceKey, e.name, e.quantity, e.unitPriceCents]).sort()).toEqual([["ice_melt", "Ice melt", 1, 500], ["salt_steps", "Salt the steps", 1, 700]]);
    expect(await s.notices()).toEqual([{
      title: "14 Elm St SW: the plan took over a one-time shovel that had add-ons",
      body: `Their one-time shovel (job #${number}) was waiting for snow with this on it: Ice melt, Salt the steps. This storm their every-snowfall plan’s visit is the one on the route, so the one-time job was closed as replaced. Added to the plan’s visit for this storm only, at the price they booked it at: Ice melt, Salt the steps.`,
      path: `/visits/${stop.id}`,
    }]);
    expect(await s.doAll()).toBe(3000 + 500 + 700);
  });

  it("nothing is added twice where the plan already has it, and nothing is said when there was nothing on top", async () => {
    const s = await setup();
    await s.book("Every snowfall", { icemelt: true });
    await s.book("One-time visit", { icemelt: true, estimate: "$40" });
    await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    const [stop] = await s.open();
    expect(stop.extras).toEqual([]);
    expect((await s.notices()).map((x) => x.body)).toEqual([expect.stringContaining("Already part of their plan: Ice melt.")]);
    expect(await s.doAll()).toBe(3500); // the plan's $30 and its own ice melt, once
    const plain = await setup();
    await plain.book("Every snowfall");
    await plain.book("One-time visit");
    await startNewStorm(plain.owner, { forecastCm: 10 }, 10);
    expect(await plain.notices()).toEqual([]);
  });
});

describe("L2: “this round” is the address's own", () => {
  it("a plan cleared this round is still cleared when another plan's extra day begins: the one-time shovel waits, whenever it is booked", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("Every snowfall");
    const [stop] = await s.open();
    await transitionVisit(s.owner, stop.id, "COMPLETED");
    // Another plan's extra day: round 2 of the storm begins, after this address was cleared. This address got no stop in it.
    await db.snowEvent.update({ where: { id: ev.id }, data: { pushCount: 2, autoPushes: [2] } });
    await db.activityEvent.create({ data: { businessId: s.bid, actorType: "SYSTEM", type: "storm.push", entityType: "SnowEvent", entityId: ev.id, snowEventId: ev.id, data: { push: 2, created: 1, automatic: true } } });
    const res = await s.book("One-time visit");
    expect(res.waits).toBe(true);
    expect((await s.open()).map((v) => [v.job.kind, v.snowEventId, v.scheduledDate])).toEqual([["ONE_OFF", null, null]]);
    await setStormDepth(s.owner, ev.id, 11); // nor does a new depth take it
    expect((await s.open()).map((v) => [v.job.kind, v.snowEventId, v.scheduledDate])).toEqual([["ONE_OFF", null, null]]);
    expect(await s.billed()).toBe(3000);
  });
});

describe("L4: a job has one storm stop to do, whichever round it is from", () => {
  it("a skipped round-1 stop isn't put back beside the same job's round-2 stop", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("Every snowfall");
    const [one] = await s.open();
    await transitionVisit(s.owner, one.id, "SKIPPED", { skipReason: "BLOCKED_BY_CAR" });
    await addPush(s.owner, ev.id, { push: 2, visits: 1 });
    expect((await s.open()).map((v) => v.pushNumber)).toEqual([2]);
    await expect(transitionVisit(s.owner, one.id, "SCHEDULED")).rejects.toThrow("Another stop already covers this address for this storm (or this job already has a storm stop to do). Cancel that one first, or add a return visit");
    expect(await s.doAll()).toBe(3000);
  });
});

describe("L3: the same booking sent again while the first one's route is still being looked at", () => {
  it("leaves the first one's held emails alone, and once the visit is tomorrow's a resend says tomorrow", async () => {
    const s = await setup(), sam = await s.person("Sam", 51.0, 51.2);
    await s.stop(sam.id, "1 Oak St", 51.03, 10, { state: "IN_PROGRESS" }); await s.stop(sam.id, "3 Oak St", 51.2, 30);
    const b = { ...booking(s.email, "One-time visit", 51.01), date: today }, meta = { ...s.meta, sendEmails: true };
    const mails = () => db.emailMessage.findMany({ where: { businessId: s.bid, template: { in: ["booking.confirmation", "owner.new_booking"] } } });
    const retry: Awaited<ReturnType<typeof createBooking>>[] = [], sendable: boolean[] = [];
    let sent = false;
    during.check = async () => {
      if (sent) return;
      sent = true;
      retry.push(await createBooking(b, meta)); // the answer to the first never came: the browser sends it again
      sendable.push(...(await mails()).map((m) => m.status === "QUEUED" && m.nextAttemptAt <= new Date()));
    };
    const first = await createBooking(b, meta).finally(() => { during.check = null; });
    expect(retry.map((r) => r.requestId)).toEqual([first.requestId]);
    expect(sendable).toEqual([false, false]); // still held: they don't say tomorrow yet
    expect(first.tomorrow).toBe(addDays(today, 1));
    const after = await mails();
    expect([...after.map((m) => JSON.stringify(m.props).includes("tomorrow (")), ...after.map((m) => m.nextAttemptAt <= new Date())]).toEqual([true, true, true, true]);
    const again = await createBooking(b, meta);
    expect([again.requestId, again.jobId, again.tomorrow]).toEqual([first.requestId, first.jobId, addDays(today, 1)]);
    expect(await db.visit.count({ where: { businessId: s.bid, job: { title: { not: "Gutters" } } } })).toBe(1);
  });
});

describe("L5: a corrected resend from someone who isn't signed in", () => {
  it("corrects the request and tells the owner, and never touches the client record, even one made minutes ago", async () => {
    const s = await setup(), raw = (phone: string) => ({ ...s.meta, sendEmails: true, raw: { phone } });
    const first = await createBooking({ ...booking(s.email, "One-time visit"), phone: "403-555-0100" }, raw("403-555-0100"));
    const again = await createBooking({ ...booking(s.email, "One-time visit"), phone: "403-555-0666", payment: "e-Transfer" }, raw("403-555-0666"));
    expect([again.requestId, again.jobId]).toEqual([first.requestId, first.jobId]);
    const r = await db.request.findUniqueOrThrow({ where: { id: first.requestId }, include: { client: true } });
    expect([(r.rawPayload as { phone: string }).phone, r.preferredPayment]).toEqual(["403-555-0666", "ETRANSFER"]);
    expect([r.client.phone, r.client.preferredPayment]).toEqual(["403-555-0100", "CASH"]);
    expect((await s.notices()).map((x) => x.body)).toEqual(["Phone: 403-555-0666 (was 403-555-0100). Payment: ETRANSFER (was CASH). The booking itself is unchanged. Their client record was left as it was: they weren’t signed in."]);
  });

  it("the answer to it carries no photo-upload link; signed in on their own page, it does, and their record is corrected", async () => {
    const s = await setup(), quote = { ...booking(s.email, "One-time visit"), services: ["Snow shovelling", "Gutter cleaning"], phone: "403-555-0100" }, meta = { ...s.meta, sendEmails: true };
    const first = await createBooking(quote, { ...meta, raw: { phone: "403-555-0100" } });
    expect(first.uploadUrl).toMatch(/\/u\//);
    const again = await createBooking(quote, { ...meta, raw: { phone: "403-555-0100" } });
    expect([again.requestId, again.number, again.uploadUrl]).toEqual([first.requestId, first.number, null]);
    const hub = { ...meta, source: "CLIENT_HUB" as const, clientId: first.clientId };
    const mine = await createBooking(quote, { ...hub, raw: { phone: "403-555-0100" } }); // their own booking, from their page
    const fixed = await createBooking({ ...quote, phone: "403-555-0199" }, { ...hub, raw: { phone: "403-555-0199" } });
    expect(fixed.requestId).toBe(mine.requestId);
    expect(fixed.uploadUrl).toMatch(/\/u\//);
    expect((await db.client.findUniqueOrThrow({ where: { id: first.clientId } })).phone).toBe("403-555-0199");
  });
});
