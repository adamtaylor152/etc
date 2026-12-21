// Review 29. One rule (ops/storms.ts, ONE CLEARING): an address has one clearing a storm round, whichever job it is on,
// and a job has one storm stop still to do, whichever storm it is on. Then: a booking sent again with a correction, what a
// client is told when nobody is coming, "behind the crew" when the crew worked out of order, and when the emails may go.
import { describe, expect, it, vi } from "vitest";
import { createBooking, nextSteps } from "@/server/booking/create";
import type { Booking } from "@/server/booking/validate";
import { addDays, prettyDate, todayLocal, toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { setJobClosed, setPlanPaused } from "@/server/ops/jobs";
import { addPush, addStormDays, finishStorm, setStormDepth, startNewStorm } from "@/server/ops/storms";
import { setVisitDepth, transitionVisit } from "@/server/ops/visits";
import { smsTemplates } from "@/server/email/sms-templates";
import { smsText, type SmsKey } from "@/server/email/wording";
import { runStops } from "@/server/runner";

vi.mock("@/server/forecast", async (orig) => ({ ...(await orig<typeof import("@/server/forecast")>()), forecast: async () => [] }));
const me = { current: null as unknown };
vi.mock("@/server/auth", () => ({ currentUser: async () => me.current }));
// L2: what the route check sees of the booking's emails while it is looking (it asks for travel times on the way).
const during = { check: null as null | (() => Promise<void>) };
vi.mock("@/server/routing-matrix", async (orig) => {
  const real = await orig<typeof import("@/server/routing-matrix")>();
  return { ...real, travelMatrix: async (...a: Parameters<typeof real.travelMatrix>) => { await during.check?.(); return real.travelMatrix(...a); } };
});

let n = 0;
const uid = () => `${Date.now().toString(36)}${n++}${Math.random().toString(36).slice(2, 6)}`;
const today = todayLocal(), LNG = -114.1, MIN = 60_000, H = 60 * MIN;
const OPEN = ["SCHEDULED", "EN_ROUTE", "IN_PROGRESS"] as const;

async function setup() {
  const bid = (await db.business.create({ data: { slug: `r29-${uid()}`, name: "T" } })).id;
  const o = await db.user.create({ data: { businessId: bid, email: `${uid()}@example.com`, role: "OWNER" } });
  const owner = { id: o.id, businessId: bid };
  const season = await db.season.create({ data: { businessId: bid, name: uid(), startsOn: toDbDate(addDays(today, -60)), endsOn: toDbDate(addDays(today, 60)), defaultTriggerCm: 2 } });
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
  const open = () => db.visit.findMany({ where: { businessId: bid, state: { in: [...OPEN] }, job: { title: { not: "Gutters" } } }, include: { job: true, assignees: true }, orderBy: { createdAt: "asc" } });
  const billed = async () => (await db.visitCharge.findMany({ where: { businessId: bid } })).reduce((t, c) => t + c.totalCents, 0);
  const notices = async () => (await db.emailMessage.findMany({ where: { businessId: bid, template: "owner.notice" }, orderBy: { createdAt: "asc" } })).map((m) => m.props as { title: string; body: string; path: string });
  /** Every stop still to do is done, one after another: what the season would bill. */
  const doAll = async () => { for (let v = (await open())[0]; v; v = (await open())[0]) await transitionVisit(owner, v.id, "COMPLETED"); return billed(); };
  return { bid, owner, season, person, stop, book, open, billed, notices, doAll, meta, email };
}
const booking = (email: string, plan: "Every snowfall" | "One-time visit", lat = 51.02): Booking => ({
  name: "New Client", email, phone: "", address: "14 Elm St SW, Calgary, AB", access: "", notes: "", plan, payment: "Cash", date: "",
  services: ["Snow shovelling"], icemelt: false, estimate: "$35", clearCars: 0, size: "Standard", extraWalk: false, lat, lng: LNG, placeId: "", postalCode: "",
});
const send = async (body: object) => (await import("@/app/api/run/route")).POST(new Request("http://x/api/run", { method: "POST", body: JSON.stringify(body), headers: { "user-agent": "phone" } }));
const kinds = (vs: { job: { kind: string } }[]) => vs.map((v) => v.job.kind);

describe("M1: the same booking sent again with a corrected phone number or way to pay", () => {
  it("corrects the first booking: one request, one job, one stop (review 30: the client record is only changed for someone signed in)", async () => {
    const s = await setup(), raw = (phone: string) => ({ ...s.meta, sendEmails: true, raw: { phone } });
    const first = await createBooking({ ...booking(s.email, "One-time visit"), phone: "403-555-0100" }, raw("403-555-0100"));
    const phoned = await createBooking({ ...booking(s.email, "One-time visit"), phone: "403-555-0199" }, raw("403-555-0199"));
    const paid = await createBooking({ ...booking(s.email, "One-time visit"), phone: "403-555-0199", payment: "e-Transfer" }, raw("403-555-0199"));
    expect([phoned.requestId, paid.requestId, phoned.jobId, paid.jobId]).toEqual([first.requestId, first.requestId, first.jobId, first.jobId]);
    expect(await db.job.count({ where: { businessId: s.bid } })).toBe(1);
    expect(await db.visit.count({ where: { businessId: s.bid } })).toBe(1);
    const r = await db.request.findUniqueOrThrow({ where: { id: first.requestId }, include: { client: true } });
    expect([(r.rawPayload as { phone: string }).phone, r.preferredPayment, r.client.phone, r.client.preferredPayment]).toEqual(["403-555-0199", "ETRANSFER", "403-555-0100", "CASH"]);
    expect((await s.notices()).map((x) => x.body)).toEqual([expect.stringContaining("Phone: 403-555-0199 (was 403-555-0100)"), expect.stringContaining("Payment: ETRANSFER (was CASH)")]);
    // The next storm puts one stop on the one driveway: $35, not $70.
    await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    expect(await s.doAll()).toBe(3500);
  });

  it("from the public form for a client we already had, the request is corrected and their own record is left alone", async () => {
    const s = await setup(), raw = (phone: string) => ({ ...s.meta, raw: { phone } });
    await s.book("One-time visit", { phone: "403-555-0100", notes: "an earlier booking" }, { raw: { phone: "403-555-0100" } });
    await db.client.updateMany({ where: { businessId: s.bid }, data: { createdAt: new Date(Date.now() - H) } });
    await db.request.updateMany({ where: { businessId: s.bid }, data: { createdAt: new Date(Date.now() - H) } });
    const first = await createBooking({ ...booking(s.email, "One-time visit"), phone: "403-555-0100" }, raw("403-555-0100"));
    const again = await createBooking({ ...booking(s.email, "One-time visit"), phone: "403-555-0666" }, raw("403-555-0666")); // anyone can type an email
    expect(again.requestId).toBe(first.requestId);
    const r = await db.request.findUniqueOrThrow({ where: { id: first.requestId }, include: { client: true } });
    expect([(r.rawPayload as { phone: string }).phone, r.client.phone]).toEqual(["403-555-0666", "403-555-0100"]);
  });

  it("a twin whose job was closed since still books anew, corrected or not", async () => {
    const s = await setup(), raw = (phone: string) => ({ ...s.meta, raw: { phone } });
    const first = await createBooking({ ...booking(s.email, "One-time visit"), phone: "403-555-0100" }, raw("403-555-0100"));
    await setJobClosed(s.owner, first.jobId!, true);
    const again = await createBooking({ ...booking(s.email, "One-time visit"), phone: "403-555-0199" }, raw("403-555-0199"));
    expect(again.jobId).not.toBe(first.jobId);
    expect(kinds(await s.open())).toEqual(["ONE_OFF"]);
  });
});

describe("M2: a job has one storm stop to do, whichever storm it is on", () => {
  it("a plan bought behind the crew (its stop is tomorrow's, on today's storm): the next storm takes that stop over, $30", async () => {
    const s = await setup(), sam = await s.person("Sam", 51.0, 51.2);
    const { ev: one } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.stop(sam.id, "1 Oak St", 51.03, 10, { state: "IN_PROGRESS" }); await s.stop(sam.id, "3 Oak St", 51.2, 30);
    const res = await s.book("Every snowfall", { lat: 51.01 }); // on the way from Sam's start to where Sam already is
    expect(res.tomorrow).toBe(addDays(today, 1));
    expect((await s.open()).map((v) => [v.snowEventId, v.scheduledDate])).toEqual([[one.id, toDbDate(addDays(today, 1))]]);
    await finishStorm(s.owner, one.id);
    const { ev: two } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    expect((await s.open()).map((v) => [v.snowEventId, v.pushNumber, v.scheduledDate])).toEqual([[two.id, 1, toDbDate(today)]]);
    expect(await s.doAll()).toBe(3000);
  });

  it("a stop nobody got to before the storm was finished: the same, and a new depth or a push adds no second one", async () => {
    const s = await setup();
    const { ev: one } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("Every snowfall");
    await finishStorm(s.owner, one.id);
    const { ev: two } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await setStormDepth(s.owner, two.id, 12);
    expect((await s.open()).map((v) => v.snowEventId)).toEqual([two.id]);
    await expect(addPush(s.owner, two.id, { push: 2, visits: 0 })).rejects.toThrow(/still has a visit to do/);
    expect(await s.doAll()).toBe(3000);
  });

  it("two storms going at once: the second books nothing for a plan the first still has to do", async () => {
    const s = await setup();
    const { ev: one } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("Every snowfall");
    await startNewStorm(s.owner, { forecastCm: 10 }, 10, { another: true });
    expect((await s.open()).map((v) => v.snowEventId)).toEqual([one.id]);
    expect(await s.doAll()).toBe(3000);
  });

  it("a storm past a day adds no visit for a plan with a stop left on a storm that is over", async () => {
    const s = await setup(), now = new Date();
    const { ev: one } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    const plan = await s.book("Every snowfall");
    await finishStorm(s.owner, one.id);
    const snowLog = Array.from({ length: 30 }, (_, i) => ({ t: new Date(now.getTime() - (30 - i) * H).toISOString(), h: 1, cm: 4 / 24 }));
    const big = await db.snowEvent.create({ data: { businessId: s.bid, seasonId: s.season.id, number: 99, name: "Big storm", status: "ACTIVE", measuredCm: 12, activatedAt: new Date(now.getTime() - 30 * H), snowLog } });
    const at = (await s.open())[0].propertyId;
    await db.visit.create({ data: { businessId: s.bid, jobId: plan.jobId!, propertyId: at, snowEventId: big.id, pushNumber: 1, scheduledDate: toDbDate(addDays(today, -1)), source: "SNOW_EVENT", state: "COMPLETED", completedAt: new Date(now.getTime() - 25 * H) } });
    await addStormDays(now, [], s.bid);
    expect((await s.open()).map((v) => v.snowEventId)).toEqual([one.id]);
  });

  it("a one-time shovel's stop left on a storm that is over rides the next one, and a plan bought since adds no second stop", async () => {
    const s = await setup();
    const { ev: one } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("One-time visit");
    await db.visit.updateMany({ where: { businessId: s.bid }, data: { scheduledDate: toDbDate(addDays(today, 1)) } }); // behind the crew: tomorrow's
    await finishStorm(s.owner, one.id);
    await s.book("Every snowfall");
    const { ev: two } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    expect((await s.open()).map((v) => [v.job.kind, v.snowEventId, v.scheduledDate])).toEqual([["ONE_OFF", two.id, toDbDate(today)]]);
    expect(await s.doAll()).toBe(3500);
  });

  it("a one-time shovel cancelled mid-storm hands the driveway to a plan stop left on a storm that is over: taken over, not doubled", async () => {
    const s = await setup();
    const { ev: one } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    const plan = await s.book("Every snowfall");
    await finishStorm(s.owner, one.id);
    await setPlanPaused(s.owner, plan.jobId!, true); // its leftover stop comes off...
    const { ev: two } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    const once = await s.book("One-time visit");
    expect(kinds(await s.open())).toEqual(["ONE_OFF"]);
    await db.job.update({ where: { id: plan.jobId! }, data: { planPausedAt: null } });
    await db.visit.updateMany({ where: { jobId: plan.jobId! }, data: { state: "SCHEDULED" } }); // ...and is back, as a stop left behind is
    await setJobClosed(s.owner, once.jobId!, true);
    expect((await s.open()).map((v) => [v.job.kind, v.snowEventId])).toEqual([["SNOW_PLAN", two.id]]);
    expect(await db.visit.count({ where: { jobId: plan.jobId! } })).toBe(1);
  });
});

describe("M3: a one-time shovel booked after the plan's stop was done this round", () => {
  it("the client is told it waits for the next snowfall, the owner is asked about a return visit, and next storm the plan takes the stop at its price", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("Every snowfall");
    const [stop] = await s.open();
    await transitionVisit(s.owner, stop.id, "COMPLETED");
    const b = booking(s.email, "One-time visit"), res = await s.book("One-time visit", {}, { sendEmails: true });
    expect(res.waits).toBe(true);
    expect(nextSteps(b, { ...res, slot: null }, "")).toBe("Shovelling is booked for the next snowfall: we’ve already cleared your driveway for this one. To have us back sooner, call us at 403-656-8200.");
    const mail = await db.emailMessage.findFirstOrThrow({ where: { businessId: s.bid, entityId: res.requestId, template: "booking.confirmation" } });
    expect((mail.props as { when: string }).when).toBe("the next snowfall: we’ve already cleared your driveway for this one. To have us back sooner, call us at 403-656-8200");
    const task = await db.task.findFirstOrThrow({ where: { businessId: s.bid } });
    expect(task.title).toBe(`Booking #${res.number}: 14 Elm St SW was already cleared this snowfall`);
    expect(task.instructions).toContain("add a return visit");
    expect(await s.notices()).toEqual([expect.objectContaining({ title: task.title, path: `/visits/${stop.id}` })]);
    // A new depth in the same storm leaves it waiting, still booked.
    await setStormDepth(s.owner, ev.id, 11);
    expect((await s.open()).map((v) => [v.job.kind, v.snowEventId, v.scheduledDate])).toEqual([["ONE_OFF", null, null]]);
    // The next storm: the plan's stop, the plan's price; the one-time shovel is closed as replaced.
    await finishStorm(s.owner, ev.id);
    await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    expect(kinds(await s.open())).toEqual(["SNOW_PLAN"]);
    expect(await db.job.findUniqueOrThrow({ where: { id: res.jobId! }, select: { closeReason: true } })).toEqual({ closeReason: "Replaced by their every-snowfall plan" });
    expect(await s.doAll()).toBe(6000);
  });

  it("the client is told once that the plan covers their one-time booking: by email, and by text only if they opted in", async () => {
    const told = async (optIn: boolean) => {
      const s = await setup();
      await s.book("Every snowfall", { phone: "403-555-0100" });
      const once = await s.book("One-time visit");
      await db.client.updateMany({ where: { businessId: s.bid }, data: { smsOptIn: optIn } });
      const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
      await setStormDepth(s.owner, ev.id, 12);
      expect(kinds(await s.open())).toEqual(["SNOW_PLAN"]);
      const sent = await db.emailMessage.findMany({ where: { businessId: s.bid, template: { in: ["booking.replaced", "sms.booking_replaced"] } }, orderBy: { template: "asc" } });
      return { s, once, sent };
    };
    const { s, once, sent } = await told(true);
    expect(sent.map((m) => [m.template, m.to, m.dedupeKey])).toEqual([["booking.replaced", s.email, `job:${once.jobId}:replaced`], ["sms.booking_replaced", "+14035550100", `job:${once.jobId}:replaced:sms`]]);
    expect(sent[0].subject).toBe("Your one-time shovelling is covered by your plan");
    const w = await smsTemplates["sms.booking_replaced"]({ jobId: once.jobId! }) as { key: SmsKey; vars: Record<string, string> };
    expect(smsText(w.key, null, w.vars)).toBe("Hi New, your one-time shovelling booking for 14 Elm St SW is covered by your every-snowfall plan, so we've closed it. You won't be charged for the one-time booking. - etc.");
    const { renderMessage } = await import("@/server/email/outbox");
    expect((await renderMessage({ template: "booking.replaced", props: { jobId: once.jobId! }, businessId: s.bid, to: s.email })).text).toContain("Your one-time snow shovelling booking for 14 Elm St SW is covered by your every-snowfall plan, so we’ve closed it. You won’t be charged for the one-time booking.");
    expect((await told(false)).sent.map((m) => m.template)).toEqual(["booking.replaced"]);
  });

  it("with no storm on, or no plan there, a one-time shovel is told and treated as before", async () => {
    const s = await setup();
    const calm = await s.book("One-time visit");
    expect(calm.waits).toBe(false);
    await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    expect(kinds(await s.open())).toEqual(["ONE_OFF"]); // it rides
    expect(await db.task.count({ where: { businessId: s.bid } })).toBe(0);
  });

  it("a plan client's one-time shovel booked for a day of its own keeps that day's stop, and the plan adds none", async () => {
    const s = await setup();
    await s.book("Every snowfall");
    const dated = await s.book("One-time visit", { date: today });
    await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    expect((await s.open()).map((v) => v.jobId)).toEqual([dated.jobId]);
    expect(await s.doAll()).toBe(3500);
  });

  it("another round of the same storm: the plan takes it, not the waiting one-time shovel", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("Every snowfall");
    await transitionVisit(s.owner, (await s.open())[0].id, "COMPLETED");
    await s.book("One-time visit");
    await addPush(s.owner, ev.id, { push: 2, visits: 1 });
    expect(kinds(await s.open())).toEqual(["SNOW_PLAN"]);
    expect(await s.doAll()).toBe(6000);
  });
});

describe("M4: behind the crew only when they aren't coming back that way", () => {
  for (const state of ["COMPLETED", "IN_PROGRESS"] as const) it(`Sam did 3 Oak first (${state}) and still has 1 Oak and 2 Oak to do: a booking between those two is today's`, async () => {
    const s = await setup(), sam = await s.person("Sam", 51.0, 51.06);
    await s.stop(sam.id, "1 Oak St", 51.01, 10); await s.stop(sam.id, "2 Oak St", 51.03, 20);
    await s.stop(sam.id, "3 Oak St", 51.05, 30, state === "COMPLETED" ? { state, completedAt: new Date(), completedById: sam.id } : { state });
    const res = await s.book("One-time visit", { date: today, lat: 51.02 });
    expect(res.tomorrow).toBeNull();
    const [v] = await s.open();
    expect([v.scheduledDate, v.assignees.map((a) => a.userId)]).toEqual([toDbDate(today), [sam.id]]);
    expect((await runStops(s.bid, today, sam.id)).map((x) => x.address)).toContain("14 Elm St SW");
  });

  it("with nothing of that community left before it, it is still tomorrow's", async () => {
    const s = await setup(), sam = await s.person("Sam", 51.0, 51.2);
    await s.stop(sam.id, "1 Oak St", 51.03, 10, { state: "COMPLETED", completedAt: new Date(), completedById: sam.id }); await s.stop(sam.id, "3 Oak St", 51.2, 30);
    expect((await s.book("One-time visit", { date: today, lat: 51.01 })).tomorrow).toBe(addDays(today, 1));
  });
});

describe("L1: a late Done that is saved takes the stop that replaced it off the route", () => {
  it("the one-time job was closed and the plan took over: $35 once, and the owner is told the plan's stop came off", async () => {
    const s = await setup(), sam = await s.person("Sam", 51.0, 51.2);
    await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    const once = await s.book("One-time visit");
    await s.book("Every snowfall");
    const [stop] = await s.open();
    await db.visitAssignee.create({ data: { visitId: stop.id, userId: sam.id } });
    await setJobClosed(s.owner, once.jobId!, true);
    expect(kinds(await s.open())).toEqual(["SNOW_PLAN"]);
    me.current = sam;
    expect(await (await send({ visitId: stop.id, to: "COMPLETED", iceMeltApplied: false, agoMs: 20 * MIN })).json()).toEqual({ ok: true, state: "COMPLETED" });
    expect(await s.open()).toEqual([]);
    expect(await s.doAll()).toBe(3500);
    // One email for the late Done, saying both things; a retry from the phone adds none.
    expect(await (await send({ visitId: stop.id, to: "COMPLETED", iceMeltApplied: false, agoMs: 21 * MIN })).json()).toMatchObject({ ok: true, noop: true });
    expect(await s.notices()).toEqual([expect.objectContaining({
      title: "14 Elm St SW was done before its job was closed",
      body: "The crew’s phone had no signal, so its Done reached us after the job was closed. The work was done, so the visit is saved as done and billed as usual. The job stays closed. Their every-snowfall plan’s stop there for the same round was taken off the route, so the address isn’t cleared and billed a second time. If it does need a second visit, add a return visit to this one.",
    })]);
  });

  it("the plan's replacement stop was done first: the late Done is saved with no charge, $30 once, and one notice says which stop carries the charge", async () => {
    const s = await setup(), sam = await s.person("Sam", 51.0, 51.2);
    await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    const once = await s.book("One-time visit");
    const plan = await s.book("Every snowfall");
    const [stop] = await s.open();
    await db.visitAssignee.create({ data: { visitId: stop.id, userId: sam.id } });
    await setJobClosed(s.owner, once.jobId!, true);
    expect(await s.doAll()).toBe(3000); // the plan's stop that took its place
    me.current = sam;
    for (const agoMs of [20 * MIN, 21 * MIN]) expect((await send({ visitId: stop.id, to: "COMPLETED", iceMeltApplied: false, agoMs })).status).toBe(200); // and the phone's retry
    expect(await db.visit.findUniqueOrThrow({ where: { id: stop.id }, select: { state: true, completedById: true } })).toEqual({ state: "COMPLETED", completedById: sam.id });
    expect(await db.visitCharge.count({ where: { visitId: stop.id } })).toBe(0);
    expect(await s.billed()).toBe(3000);
    const number = (await db.job.findUniqueOrThrow({ where: { id: plan.jobId! } })).number;
    expect(await s.notices()).toEqual([expect.objectContaining({
      title: "14 Elm St SW was done before its job was closed",
      body: `The crew’s phone had no signal, so its Done reached us after the job was closed. The work was done, so the visit is saved as done. The job stays closed. Nothing was billed for this visit: the address was already cleared this round, and the charge is on their every-snowfall plan’s visit (job #${number}). One clearing, one charge.`,
    })]);
  });

  it("the other order (a paused plan's late Done after the one-time shovel booked since was done): $35 once, and a corrected depth doesn't bill it either", async () => {
    const s = await setup(), sam = await s.person("Sam", 51.0, 51.2);
    await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    const plan = await s.book("Every snowfall");
    const [stop] = await s.open();
    await db.visitAssignee.create({ data: { visitId: stop.id, userId: sam.id } });
    await setPlanPaused(s.owner, plan.jobId!, true);
    const once = await s.book("One-time visit");
    expect(await s.doAll()).toBe(3500);
    me.current = sam;
    for (const agoMs of [20 * MIN, 21 * MIN]) expect((await send({ visitId: stop.id, to: "COMPLETED", iceMeltApplied: false, agoMs })).status).toBe(200);
    await setVisitDepth(s.owner, stop.id, 12);
    expect([(await db.visit.findUniqueOrThrow({ where: { id: stop.id } })).state, await db.visitCharge.count({ where: { visitId: stop.id } }), await s.billed()]).toEqual(["COMPLETED", 0, 3500]);
    const number = (await db.job.findUniqueOrThrow({ where: { id: once.jobId! } })).number;
    expect(await s.notices()).toEqual([expect.objectContaining({
      title: "14 Elm St SW was done twice this round",
      body: `Nothing was billed for this visit: the address was already cleared this round, and the charge is on a one-time shovel’s visit (job #${number}). One clearing, one charge.`,
    })]);
  });

  it("a round later is a clearing of its own: the plan's next push is billed after a one-time shovel done the round before", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("One-time visit");
    await s.book("Every snowfall");
    expect(await s.doAll()).toBe(3500);
    await db.visit.updateMany({ where: { businessId: s.bid }, data: { completedAt: new Date(Date.now() - H) } });
    await addPush(s.owner, ev.id, { push: 2, visits: 1 });
    expect(await s.doAll()).toBe(6500);
  });

  it("the plan was paused and a one-time shovel booked: the plan's late Done is $30 once, and the owner is told", async () => {
    const s = await setup(), sam = await s.person("Sam", 51.0, 51.2);
    await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    const plan = await s.book("Every snowfall");
    const [stop] = await s.open();
    await db.visitAssignee.create({ data: { visitId: stop.id, userId: sam.id } });
    await setPlanPaused(s.owner, plan.jobId!, true);
    await s.book("One-time visit");
    expect(kinds(await s.open())).toEqual(["ONE_OFF"]);
    me.current = sam;
    expect(await (await send({ visitId: stop.id, to: "COMPLETED", iceMeltApplied: false, agoMs: 20 * MIN })).json()).toEqual({ ok: true, state: "COMPLETED" });
    expect(await s.open()).toEqual([]);
    expect(await s.billed()).toBe(3000);
    expect(await s.notices()).toEqual([expect.objectContaining({ title: "14 Elm St SW was on the route twice", body: expect.stringContaining("A one-time shovel’s stop there for the same round was taken off the route") })]);
  });

  it("any Done does it: two stops that got onto one driveway for a round are billed once", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    const plan = await s.book("Every snowfall");
    const [stop] = await s.open();
    const once = await db.job.create({ data: { businessId: s.bid, number: 7, clientId: plan.clientId, propertyId: stop.propertyId, kind: "ONE_OFF", title: "Snow shovelling", billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT" } });
    await db.visit.create({ data: { businessId: s.bid, jobId: once.id, propertyId: stop.propertyId, snowEventId: ev.id, scheduledDate: toDbDate(today), source: "BOOKING" } });
    expect(await s.doAll()).toBe(3000);
    expect(await db.visit.count({ where: { jobId: once.id, state: "CANCELLED" } })).toBe(1);
  });
});

describe("one clearing: a stop put back by hand", () => {
  it("a cancelled one-time stop isn't reopened beside the plan stop that took its place", async () => {
    const s = await setup();
    await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("One-time visit");
    await s.book("Every snowfall");
    const [stop] = await s.open();
    await transitionVisit(s.owner, stop.id, "CANCELLED");
    expect(kinds(await s.open())).toEqual(["SNOW_PLAN"]);
    await expect(transitionVisit(s.owner, stop.id, "SCHEDULED")).rejects.toThrow(/already covers this address/);
    expect(await s.doAll()).toBe(3000);
  });

  it("a plan stop someone skipped isn't put back beside a one-time shovel booked since; with that one cancelled, it is", async () => {
    const s = await setup();
    await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("Every snowfall");
    const [stop] = await s.open();
    await transitionVisit(s.owner, stop.id, "SKIPPED", { skipReason: "BLOCKED_BY_CAR" });
    await s.book("One-time visit");
    const [once] = await s.open();
    expect(once.job.kind).toBe("ONE_OFF");
    await expect(transitionVisit(s.owner, stop.id, "SCHEDULED")).rejects.toThrow(/already covers this address/);
    await db.visit.delete({ where: { id: once.id } });
    await transitionVisit(s.owner, stop.id, "SCHEDULED");
    expect((await s.open()).map((v) => v.id)).toEqual([stop.id]);
  });
});

describe("L2: the booking's emails wait for the route check", () => {
  it("neither can be sent while the route is being looked at, and both say tomorrow once it has been", async () => {
    const s = await setup(), sam = await s.person("Sam", 51.0, 51.2);
    await s.stop(sam.id, "1 Oak St", 51.03, 10, { state: "IN_PROGRESS" }); await s.stop(sam.id, "3 Oak St", 51.2, 30);
    const mails = () => db.emailMessage.findMany({ where: { businessId: s.bid, template: { in: ["booking.confirmation", "owner.new_booking"] } }, orderBy: { template: "asc" } });
    const sendable: boolean[] = [];
    during.check = async () => void sendable.push(...(await mails()).map((m) => m.status === "QUEUED" && m.nextAttemptAt <= new Date()));
    const res = await createBooking({ ...booking(s.email, "One-time visit", 51.01), date: today }, { ...s.meta, sendEmails: true }).finally(() => { during.check = null; });
    expect(res.tomorrow).toBe(addDays(today, 1));
    expect([sendable.length >= 2, sendable.every((x) => !x)]).toEqual([true, true]); // both emails, at every drive-time lookup of the check
    const after = await mails(), when = `tomorrow (${prettyDate(addDays(today, 1))}): the crew has already been through your area today`;
    expect(after.map((m) => (m.props as { when?: string; booking?: { when: string } }).booking?.when ?? (m.props as { when: string }).when)).toEqual([when, when]);
    expect(after.every((m) => m.nextAttemptAt <= new Date())).toBe(true); // let go as soon as it has been
  });
});

describe("L3: a booking with the out-of-area warning", () => {
  it("isn't put on today's route by itself: someone calls them first", async () => {
    const s = await setup(), sam = await s.person("Sam", 51.0, 51.06);
    await s.stop(sam.id, "1 Oak St", 51.01, 10); await s.stop(sam.id, "2 Oak St", 51.03, 20);
    await s.book("One-time visit", { date: today, lat: 51.3 }, { source: "PHONE", outOfArea: true });
    const [v] = await s.open();
    expect([v.scheduledDate, v.assignees]).toEqual([toDbDate(today), []]);
    // The same booking without the warning is.
    const near = await setup(), pat = await near.person("Pat", 51.0, 51.06);
    await near.stop(pat.id, "1 Oak St", 51.01, 10); await near.stop(pat.id, "2 Oak St", 51.03, 20);
    await near.book("One-time visit", { date: today, lat: 51.3 }, { source: "PHONE" });
    expect((await near.open())[0].assignees.map((a) => a.userId)).toEqual([pat.id]);
  });
});
