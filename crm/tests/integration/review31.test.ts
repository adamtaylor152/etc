// Review 31. ONE CLEARING (ops/storms.ts) where a plan's stop and a one-time shovel's meet at one address:
// M2 the one-time that took the plan's stop off stays today (it is not "behind the crew": it has that stop's place);
// L2 the plan's Done taking a one-time's stop off closes that job and tells the owner what was ordered on it (nothing is billed for it);
// L3 carried cars go by how many, and a seasonal plan only includes what it lists.
// Review 32 (at the end): two Dones at once, an assigned one-time riding, a plan stop set off to mid-booking.
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { carsPlanned, chargesForVisit } from "@/server/billing/charges";
import { createBooking } from "@/server/booking/create";
import type { Booking } from "@/server/booking/validate";
import { addDays, todayLocal, toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { createOneOffJob } from "@/server/ops/jobs";
import { setStormDepth, startNewStorm, tookPlace } from "@/server/ops/storms";
import { transitionVisit } from "@/server/ops/visits";
import { onDay, routeVisits } from "@/server/routing";

vi.mock("@/server/forecast", async (orig) => ({ ...(await orig<typeof import("@/server/forecast")>()), forecast: async () => [] }));

let n = 0;
const uid = () => `${Date.now().toString(36)}${n++}${Math.random().toString(36).slice(2, 6)}`;
const today = todayLocal(), LNG = -114.1, MIN = 60_000;
const OPEN = ["SCHEDULED", "EN_ROUTE", "IN_PROGRESS"] as const;

async function setup() {
  const bid = (await db.business.create({ data: { slug: `r31-${uid()}`, name: "T" } })).id;
  const o = await db.user.create({ data: { businessId: bid, email: `${uid()}@example.com`, role: "OWNER" } });
  const owner = { id: o.id, businessId: bid };
  await db.season.create({ data: { businessId: bid, name: uid(), startsOn: toDbDate(addDays(today, -60)), endsOn: toDbDate(addDays(today, 60)), defaultTriggerCm: 2 } });
  const cars = await db.service.create({ data: { businessId: bid, key: "clean_off_cars", name: "Clean off cars", category: "ADDON", pricingMode: "FIXED", unitPriceCents: 800, isAddon: true, active: true } });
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
  const book = async (plan: "Every snowfall" | "One-time visit", x: Partial<Booking> = {}) => {
    await db.request.updateMany({ where: { businessId: bid }, data: { createdAt: new Date(Date.now() - 30 * MIN) } });
    return createBooking({ ...booking(email, plan), ...x }, meta);
  };
  /** Stops still to do at the client's address, whichever storm. */
  const open = () => db.visit.findMany({ where: { businessId: bid, state: { in: [...OPEN] }, job: { title: { not: "Gutters" } } }, include: { job: true, extras: true, assignees: true }, orderBy: { createdAt: "asc" } });
  const billed = async () => (await db.visitCharge.findMany({ where: { businessId: bid } })).reduce((t, c) => t + c.totalCents, 0);
  const notices = async () => (await db.emailMessage.findMany({ where: { businessId: bid, template: "owner.notice" }, orderBy: { createdAt: "asc" } })).map((m) => m.props as { title: string; body: string; path: string });
  const doAll = async () => { for (let v = (await open())[0]; v; v = (await open())[0]) await transitionVisit(owner, v.id, "COMPLETED"); return billed(); };
  /** What that person's route shows at an address today (what the crew see: routing.ts). */
  const onRoute = async (userId: string, propertyId: string) => (await routeVisits(bid, { AND: [onDay(today)], state: { in: [...OPEN] }, assignees: { some: { userId } } })).visits.filter((v) => v.propertyId === propertyId);
  return { bid, owner, cars, person, stop, book, open, billed, notices, doAll, onRoute };
}
const booking = (email: string, plan: "Every snowfall" | "One-time visit"): Booking => ({
  name: "New Client", email, phone: "", address: "14 Elm St SW, Calgary, AB", access: "", notes: "", plan, payment: "Cash", date: "",
  services: ["Snow shovelling"], icemelt: false, estimate: "$35", clearCars: 0, size: "Standard", extraWalk: false, lat: 51.02, lng: LNG, placeId: "", postalCode: "",
});

describe("M2: a one-time shovel for today that takes the plan's stop off the route", () => {
  // Sam is at 1 Oak St (51.03) and heading north: 14 Elm St (51.02) is behind him. A NEW address there would be tomorrow's.
  for (const assigned of [true, false]) {
    it(`stays today, in the plan stop's place${assigned ? " on Sam's route" : " (the plan's stop was nobody's yet: it goes on the end of Sam's)"}: not moved to tomorrow`, async () => {
      const s = await setup(), sam = await s.person("Sam", 51.0, 51.2);
      const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
      const plan = await s.book("Every snowfall"); // nobody is out yet: today's, for the owner to give out
      const [planStop] = await s.open();
      expect([planStop.job.kind, planStop.scheduledDate]).toEqual(["SNOW_PLAN", toDbDate(today)]);
      if (assigned) await db.visitAssignee.create({ data: { visitId: planStop.id, userId: sam.id } });
      await s.stop(sam.id, "1 Oak St", 51.03, 10, { state: "IN_PROGRESS" }); await s.stop(sam.id, "3 Oak St", 51.2, 30);
      if (assigned) expect((await s.onRoute(sam.id, planStop.propertyId)).map((v) => v.id)).toEqual([planStop.id]);

      const res = await s.book("One-time visit", { date: today });
      expect(res.tomorrow ?? null).toBeNull(); // the client is told today, not "the crew has already been through"
      const left = await s.open();
      expect(left.map((v) => [v.job.kind, v.snowEventId, v.scheduledDate, v.assignees.map((a) => a.userId)])).toEqual([["ONE_OFF", ev.id, toDbDate(today), [sam.id]]]);
      expect(await db.visit.count({ where: { jobId: plan.jobId!, state: "CANCELLED" } })).toBe(1);
      expect(await db.activityEvent.count({ where: { businessId: s.bid, type: "visit.behind_crew" } })).toBe(0);
      // The crew still see one stop at that address today: the one-time's.
      expect((await s.onRoute(sam.id, planStop.propertyId)).map((v) => v.id)).toEqual([left[0].id]);
      expect(await s.doAll()).toBe(3500); // one stop, today, the one-time's price (review 30)
    });
  }

  it("unchanged: a one-time shovel at an address with no stop today, behind the crew, is still tomorrow's", async () => {
    const s = await setup(), sam = await s.person("Sam", 51.0, 51.2);
    await s.stop(sam.id, "1 Oak St", 51.03, 10, { state: "IN_PROGRESS" }); await s.stop(sam.id, "3 Oak St", 51.2, 30);
    const res = await s.book("One-time visit", { date: today });
    expect(res.tomorrow).toBe(addDays(today, 1));
  });
});

describe("L2: the plan's Done takes a one-time shovel's stop off the route", () => {
  it("the one-time job is closed as replaced and the owner is told what was ordered on it; nothing the crew weren't shown is billed", async () => {
    const s = await setup();
    await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("Every snowfall");
    const [planStop] = await s.open();
    await transitionVisit(s.owner, planStop.id, "EN_ROUTE"); // someone is on the way: a one-time for today rides beside it
    const once = await s.book("One-time visit", { date: today, icemelt: true, estimate: "$56", clearCars: 2 });
    expect((await s.open()).map((v) => v.job.kind)).toEqual(["SNOW_PLAN", "ONE_OFF"]);
    const number = (await db.job.findUniqueOrThrow({ where: { id: once.jobId! } })).number;

    await transitionVisit(s.owner, planStop.id, "COMPLETED");
    expect(await s.open()).toEqual([]);
    expect(await db.job.findUniqueOrThrow({ where: { id: once.jobId! } })).toMatchObject({ closedAt: expect.any(Date), closeReason: "Replaced by their every-snowfall plan" });
    // The crew were never shown the ice melt or the cars on the plan's stop, so they may not have been done: the visit's
    // charges are the plan's only, and nothing is put on it.
    expect(await db.visitExtra.count({ where: { visitId: planStop.id } })).toBe(0);
    expect((await db.visitCharge.findMany({ where: { businessId: s.bid } })).map((c) => [c.visitId, c.name, c.totalCents])).toEqual([[planStop.id, "Snow clearing (per push)", 3000]]);
    expect(await s.notices()).toEqual([{
      title: "14 Elm St SW was on the route twice",
      body: "A one-time shovel’s stop there for the same round was taken off the route, so the address isn’t cleared and billed a second time. If it does need a second visit, add a return visit to this one. "
        + `That one-time job (#${number}) was closed as replaced by their plan. It had this on it: Ice melt, Clean off cars × 2. `
        + "Nothing was added to the bill: the crew weren’t shown it on the plan’s stop. If it was done, add it with “Add what they booked” on this visit before it’s invoiced; if not, add a return visit.",
      path: `/visits/${planStop.id}`,
    }]);
    // The client hears once, by the message a storm's take-over already sends.
    expect(await db.emailMessage.count({ where: { businessId: s.bid, template: "booking.replaced", entityId: once.jobId! } })).toBe(1);
  });

  it("with nothing on top it is closed all the same, and the notice says so; a one-time job with work of its own done is left open", async () => {
    const s = await setup();
    await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("Every snowfall");
    const [planStop] = await s.open();
    await transitionVisit(s.owner, planStop.id, "EN_ROUTE");
    const once = await s.book("One-time visit", { date: today });
    const number = (await db.job.findUniqueOrThrow({ where: { id: once.jobId! } })).number;
    // An earlier visit of that one-time job was done (and is not this storm's): the job is not "only a cancelled visit".
    const other = await setup();
    await startNewStorm(other.owner, { forecastCm: 10 }, 10);
    await other.book("Every snowfall");
    const [otherPlan] = await other.open();
    await transitionVisit(other.owner, otherPlan.id, "EN_ROUTE");
    const kept = await other.book("One-time visit", { date: today });
    await db.visit.create({ data: { businessId: other.bid, jobId: kept.jobId!, propertyId: otherPlan.propertyId, state: "COMPLETED", completedAt: new Date(Date.now() - 5 * 86_400_000), scheduledDate: toDbDate(addDays(today, -5)), isReturn: true } });

    await transitionVisit(s.owner, planStop.id, "COMPLETED");
    await transitionVisit(other.owner, otherPlan.id, "COMPLETED");
    expect((await db.job.findUniqueOrThrow({ where: { id: once.jobId! } })).closeReason).toBe("Replaced by their every-snowfall plan");
    expect((await s.notices()).map((x) => x.body)).toEqual([expect.stringMatching(new RegExp(`add a return visit to this one\\. That one-time job \\(#${number}\\) was closed as replaced by their plan\\.$`))]);
    expect(await s.billed()).toBe(3000);
    expect((await db.job.findUniqueOrThrow({ where: { id: kept.jobId! } })).closedAt).toBeNull();
    expect((await other.notices()).map((x) => x.body)).toEqual([expect.stringMatching(/add a return visit to this one\.$/)]);
  });
});

describe("L3: carried cars go by how many", () => {
  it("a plan with 1 car and a one-time shovel asking for 3: the other 2 are carried at the per-car price they were booked at", async () => {
    const s = await setup();
    await s.book("Every snowfall", { clearCars: 1 });
    await db.service.update({ where: { id: s.cars.id }, data: { unitPriceCents: 900 } }); // the price went up before they booked the one-time
    const once = await s.book("One-time visit", { clearCars: 3, estimate: "$62" });
    const number = (await db.job.findUniqueOrThrow({ where: { id: once.jobId! } })).number;
    await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    const [stop, ...rest] = await s.open();
    expect([stop.job.kind, rest.length]).toEqual(["SNOW_PLAN", 0]);
    expect(stop.extras.map((e) => [e.serviceKey, e.quantity, e.unitPriceCents])).toEqual([["clean_off_cars", 2, 900]]);
    expect((await s.notices()).map((x) => x.body)).toEqual([
      `Their one-time shovel (job #${number}) was waiting for snow with this on it: Clean off cars × 3. This storm their every-snowfall plan’s visit is the one on the route, so the one-time job was closed as replaced. `
      + "Added to the plan’s visit for this storm only, at the price they booked it at: Clean off cars × 2. Already part of their plan: Clean off cars.",
    ]);
    // The crew are asked for all 3, and 3 are billed: the plan's own at its price, the other 2 at theirs.
    const job = await db.job.findUniqueOrThrow({ where: { id: stop.jobId }, include: { lineItems: true } });
    expect(carsPlanned(job, {}, stop.extras)).toBe(3);
    expect(await s.doAll()).toBe(3000 + 800 + 1800);
  });

  it("the crew's own count caps both: the plan's cars first, then the carried ones", () => {
    const job = { kind: "SNOW_PLAN" as const, billingType: "PER_VISIT" as const, snowBillingMode: "PER_PUSH" as const, pricePerPushCents: 3000, iceMelt: false, addonsIncluded: false, lineItems: [{ name: "Clean off cars", quantity: 1, unitPriceCents: 800, perVisit: true }] };
    const extra = [{ serviceKey: "clean_off_cars", name: "Clean off cars", unitPriceCents: 900, quantity: 2, addedByClientId: null }]; // carried, not added by the client
    const cars = (carsCleared: number | null) => chargesForVisit(job, { iceMeltApplied: null, carsCleared }, 500, extra).filter((l) => l.name === "Clean off cars").map((l) => [l.quantity, l.totalCents]);
    expect([cars(null), cars(3), cars(2), cars(1), cars(0)]).toEqual([[[1, 800], [2, 1800]], [[1, 800], [2, 1800]], [[1, 800], [1, 900]], [[1, 800]], []]);
    // One the client added to a visit themselves still gives way to the plan's own cars (unchanged).
    expect(chargesForVisit(job, { iceMeltApplied: null }, 500, [{ ...extra[0], addedByClientId: "c1" }]).filter((l) => l.name === "Clean off cars").map((l) => l.quantity)).toEqual([1]);
  });

  it("a seasonal plan with add-ons included only includes what it lists: its ice melt, not cars it doesn't have", async () => {
    const s = await setup();
    const plan = await s.book("Every snowfall", { icemelt: true });
    await db.job.update({ where: { id: plan.jobId! }, data: { snowBillingMode: "SEASONAL", addonsIncluded: true } });
    await s.book("One-time visit", { icemelt: true, clearCars: 3, estimate: "$64" });
    await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    const [stop] = await s.open();
    expect(stop.extras.map((e) => [e.serviceKey, e.quantity, e.unitPriceCents])).toEqual([["clean_off_cars", 3, 800]]);
    expect((await s.notices()).map((x) => x.body)).toEqual([expect.stringMatching(/Added to the plan’s visit for this storm only, at the price they booked it at: Clean off cars × 3\. Already part of their plan: Ice melt\.$/)]);
    expect(await s.doAll()).toBe(2400); // the season price covers the clearing and the ice melt; the cars are extra
  });
});

// Review 32 (of 213).
/** Freezes the next database statement matching `re` until release() (as in autopay.test.ts): a race at an exact point. */
function freezeAt(re: RegExp) {
  const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const orig = proto.query;
  let release!: () => void, arrived!: () => void;
  const gate = new Promise<void>((r) => { release = r; }), reached = new Promise<void>((r) => { arrived = r; });
  proto.query = function (this: unknown, ...args: unknown[]) {
    const q = args[0] as string | { text?: string };
    if (!re.test(typeof q === "string" ? q : q?.text ?? "")) return orig.apply(this, args);
    proto.query = orig;
    arrived();
    return gate.then(() => orig.apply(this, args));
  };
  return { reached, release };
}

describe("Review 32: the plan's stop and a one-time shovel's at one address", () => {
  for (const oneTime of ["IN_PROGRESS", "EN_ROUTE"] as const) {
    it(`both Dones at the same moment (the one-time's crew ${oneTime === "IN_PROGRESS" ? "on site" : "on the way"}): one charge, and no notice of a stop taken off that was done`, async () => {
      const s = await setup();
      await startNewStorm(s.owner, { forecastCm: 10 }, 10);
      await s.book("Every snowfall");
      const [planStop] = await s.open();
      await transitionVisit(s.owner, planStop.id, "IN_PROGRESS");
      await s.book("One-time visit", { date: today }); // rides beside the plan's stop someone is at
      const once = (await s.open()).find((v) => v.job.kind === "ONE_OFF")!;
      await transitionVisit(s.owner, once.id, "EN_ROUTE");
      if (oneTime === "IN_PROGRESS") await transitionVisit(s.owner, once.id, "IN_PROGRESS");
      const done = await Promise.allSettled([transitionVisit(s.owner, planStop.id, "COMPLETED"), transitionVisit(s.owner, once.id, "COMPLETED")]);
      expect([3000, 3500]).toContain(await s.billed()); // one clearing, one charge: never $65
      const onceNow = await db.visit.findUniqueOrThrow({ where: { id: once.id } });
      // Both on site: both Dones are saved (the second with no charge). On the way: the plan's Done first takes the
      // one-time's stop off and its Done is refused, or the one-time's Done first and both are saved.
      const planNow = await db.visit.findUniqueOrThrow({ where: { id: planStop.id } });
      expect(planNow.state).toBe("COMPLETED");
      if (oneTime === "IN_PROGRESS") expect([done.map((d) => d.status), onceNow.state]).toEqual([["fulfilled", "fulfilled"], "COMPLETED"]);
      else expect(onceNow.state === "CANCELLED" ? done.map((d) => d.status) : [onceNow.state, done.map((d) => d.status)]).toEqual(onceNow.state === "CANCELLED" ? ["fulfilled", "rejected"] : ["COMPLETED", ["fulfilled", "fulfilled"]]);
      if (onceNow.state === "COMPLETED") {
        expect((await s.notices()).map((x) => x.body).join(" ")).not.toMatch(/taken off the route/);
        expect(await db.activityEvent.count({ where: { type: "visit.cancelled", entityId: once.id } })).toBe(0);
      }
    });
  }

  it("a one-time stop the office already gave someone keeps only that person when it takes the plan's stop", async () => {
    const s = await setup(), ann = await s.person("Ann", 51.0, 51.2), sam = await s.person("Sam", 51.0, 51.2);
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("Every snowfall");
    const [planStop] = await s.open();
    await db.visitAssignee.create({ data: { visitId: planStop.id, userId: sam.id } });
    await createOneOffJob(s.owner, { clientId: planStop.job.clientId, propertyId: planStop.propertyId, title: "Snow shovelling", lines: [{ name: "Snow shovelling", quantity: 1, unitPriceCents: 3500 }], date: today, billingType: "PER_VISIT", assigneeIds: [ann.id] });
    await setStormDepth(s.owner, ev.id, 15);
    expect((await s.open()).map((v) => [v.job.kind, v.assignees.map((a) => a.userId)])).toEqual([["ONE_OFF", [ann.id]]]);
    expect(await s.onRoute(sam.id, planStop.propertyId)).toEqual([]); // one crew sent, not two
  });

  it("a one-time stop given to someone since deactivated still gets the plan stop's person when it takes its place", async () => {
    const s = await setup(), ann = await s.person("Ann", 51.0, 51.2), sam = await s.person("Sam", 51.0, 51.2);
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("Every snowfall");
    const [planStop] = await s.open();
    await db.visitAssignee.create({ data: { visitId: planStop.id, userId: sam.id } });
    await createOneOffJob(s.owner, { clientId: planStop.job.clientId, propertyId: planStop.propertyId, title: "Snow shovelling", lines: [{ name: "Snow shovelling", quantity: 1, unitPriceCents: 3500 }], date: today, billingType: "PER_VISIT", assigneeIds: [ann.id] });
    await db.user.update({ where: { id: ann.id }, data: { active: false } }); // Ann has left
    await setStormDepth(s.owner, ev.id, 15);
    expect((await s.open()).map((v) => v.job.kind)).toEqual(["ONE_OFF"]);
    expect(await s.onRoute(sam.id, planStop.propertyId)).toHaveLength(1); // still on a working crew's route
  });

  it("the plan's stop someone set off to while the one-time was being booked stays theirs: the one-time rides beside it and takes nothing from it", async () => {
    const s = await setup(), sam = await s.person("Sam", 51.0, 51.2);
    await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("Every snowfall");
    const [planStop] = await s.open();
    await db.visitAssignee.create({ data: { visitId: planStop.id, userId: sam.id } });
    // The booking is stopped just before it takes the plan's stop off; Sam taps "on my way" there; the booking carries on.
    const gate = freezeAt(/UPDATE "public"\."Visit" SET "state"/);
    const booking = s.book("One-time visit", { date: today });
    await gate.reached;
    await transitionVisit(s.owner, planStop.id, "EN_ROUTE");
    gate.release();
    await booking;
    expect((await db.visit.findUniqueOrThrow({ where: { id: planStop.id } })).state).toBe("EN_ROUTE");
    const once = (await s.open()).find((v) => v.job.kind === "ONE_OFF")!; // on a route by auto-insert, as any booking for today
    expect(await db.activityEvent.count({ where: { type: "visit.cancelled", entityId: planStop.id } })).toBe(0);
    expect(await tookPlace(once.id)).toBe(false);
  });

  it("someone sets off to the one-time stop just as a storm takes the plan's stop for it: the storm waits, and the stop it hands over is the one they're on", async () => {
    const s = await setup(), sam = await s.person("Sam", 51.0, 51.2);
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("Every snowfall");
    const [planStop] = await s.open();
    await db.visitAssignee.create({ data: { visitId: planStop.id, userId: sam.id } });
    // A one-time shovel for today still waiting for snow (as one booked before this storm, by someone not yet out).
    const job = await db.job.create({ data: { businessId: s.bid, number: 2000 + n++, clientId: planStop.job.clientId, propertyId: planStop.propertyId, kind: "ONE_OFF", title: "Snow shovelling", billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT", lineItems: { create: [{ name: "Snow shovelling", quantity: 1, unitPriceCents: 3500, totalCents: 3500 }] } } });
    const once = await db.visit.create({ data: { businessId: s.bid, jobId: job.id, propertyId: planStop.propertyId, scheduledDate: toDbDate(today) } });
    // The storm is stopped once it has read who is waiting (looking at what is at those addresses); "on my way" to the
    // one-time is tapped; the storm carries on.
    const gate = freezeAt(/"snowEventId" = \$1 AND "public"\."Visit"\."isReturn" = \$2 AND "public"\."Visit"\."isRedo" = \$3 AND "public"\."Visit"\."propertyId" IN/);
    const depth = setStormDepth(s.owner, ev.id, 15);
    expect(await Promise.race([gate.reached.then(() => "stopped"), depth.then(() => "ran through")])).toBe("stopped");
    const onMyWay = transitionVisit(s.owner, once.id, "EN_ROUTE");
    await new Promise((r) => setTimeout(r, 300)); // it reaches the database (the old code: and is saved)
    gate.release();
    await Promise.all([depth, onMyWay]);
    // One stop at the address, on this storm, with the plan stop's person, and someone on the way to it.
    expect(await db.visit.findUniqueOrThrow({ where: { id: once.id }, include: { assignees: true } })).toMatchObject({ state: "EN_ROUTE", snowEventId: ev.id, assignees: [expect.objectContaining({ userId: sam.id })] });
    expect((await db.visit.findUniqueOrThrow({ where: { id: planStop.id } })).state).toBe("CANCELLED");
  });
});
