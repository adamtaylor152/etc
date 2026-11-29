// Work booked for now goes onto a route by itself (ops/auto-insert.ts): the person and the place that add the least
// driving, never ahead of the stop someone is at, as a "this day only" order. Driven through the real ways work is
// booked. Straight-line travel (no ROUTING_URL), on a north-south line so the nearest place is plain to read.
import { describe, expect, it, vi } from "vitest";
import { eventTitle } from "@/server/activity";
import { changeLines } from "@/server/changes";
import { createBooking, nextSteps } from "@/server/booking/create";
import type { Booking } from "@/server/booking/validate";
import { addDays, prettyDate, todayLocal, toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { createOneOffJob, createSnowPlan } from "@/server/ops/jobs";
import { startNewStorm } from "@/server/ops/storms";
import { addVisit } from "@/server/ops/visits";
import { pushPayload } from "@/server/push";
import { runStops } from "@/server/runner";

vi.mock("@/server/forecast", async (orig) => ({ ...(await orig<typeof import("@/server/forecast")>()), forecast: async () => [] }));

let n = 0;
const uid = () => `${Date.now().toString(36)}${n++}${Math.random().toString(36).slice(2, 6)}`;
const LNG = -114.1, today = todayLocal();
const lines = [{ name: "Snow shovelling", quantity: 1, unitPriceCents: 4500 }];

async function setup(settings: object = {}) {
  const b = await db.business.create({ data: { slug: `ai-${uid()}`, name: "T", settings } });
  const bid = b.id;
  const o = await db.user.create({ data: { businessId: bid, email: `${uid()}@example.com`, role: "OWNER" } });
  const owner = { id: o.id, businessId: bid };
  const season = await db.season.create({ data: { businessId: bid, name: uid(), startsOn: toDbDate(addDays(today, -30)), endsOn: toDbDate(addDays(today, 30)), defaultTriggerCm: 5 } });
  /** Someone on the team whose route starts and ends at these latitudes, with a phone that takes a push. */
  const person = async (name: string, start: number, end: number) => {
    const u = await db.user.create({ data: { businessId: bid, email: `${uid()}@example.com`, name, role: "CREW", startLat: start, startLng: LNG, endLat: end, endLng: LNG } });
    await db.appPushToken.create({ data: { businessId: bid, userId: u.id, token: `ExponentPushToken[${uid()}aaaaaaaa]`, platform: "ios" } });
    return u.id;
  };
  /** A client's address. No latitude = no map pin. */
  const place = async (street: string, lat: number | null, sort?: number) => {
    const c = await db.client.create({ data: { businessId: bid, firstName: "Pat", lastName: "Lee", email: `${uid()}@example.com`, source: "PHONE" } });
    const p = await db.property.create({ data: { businessId: bid, clientId: c.id, formatted: `${street}, Calgary, AB`, normalized: uid(), lat, lng: lat == null ? null : LNG, routeSort: sort } });
    return { clientId: c.id, propertyId: p.id };
  };
  /** A stop already on someone's route today. */
  const stop = async (who: string, street: string, lat: number, sort: number, state: "SCHEDULED" | "IN_PROGRESS" = "SCHEDULED") => {
    const at = await place(street, lat, sort);
    const j = await db.job.create({ data: { businessId: bid, number: 1000 + n++, ...at, kind: "ONE_OFF", title: "Snow shovelling", billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT", lineItems: { create: [{ name: "Snow shovelling", unitPriceCents: 4500, totalCents: 4500, perVisit: true }] } } });
    return db.visit.create({ data: { businessId: bid, jobId: j.id, propertyId: at.propertyId, scheduledDate: toDbDate(today), state, assignees: { create: [{ userId: who }] } } });
  };
  /** The office books a one-off for a day, giving it to nobody. Returns its visit as it then stands. */
  const book = async (street: string, lat: number | null, date = today) => {
    const job = await createOneOffJob(owner, { ...(await place(street, lat)), title: "Snow shovelling", lines, date, billingType: "PER_VISIT" });
    return db.visit.findFirstOrThrow({ where: { jobId: job.id }, include: { assignees: true } });
  };
  const run = async (who: string) => (await runStops(bid, today, who)).map((s) => s.address);
  const events = () => db.activityEvent.findMany({ where: { businessId: bid, type: "visit.auto_routed" } });
  return { bid, owner, season, person, place, stop, book, run, events };
}

const booking = (street: string, lat: number, plan: "Every snowfall" | "One-time visit"): Booking => ({
  name: "New Client", email: `${uid()}@example.com`, phone: "", address: `${street}, Calgary, AB`, access: "", notes: "", plan, payment: "Cash", date: "",
  services: ["Snow shovelling"], icemelt: false, estimate: "$35", clearCars: 0, size: "Standard", extraWalk: false, lat, lng: LNG, placeId: "", postalCode: "",
});

describe("a visit booked for today while the route is going", () => {
  it("goes between the two nearest stops, not at the end, as a today-only order, and the owner can see where", async () => {
    const s = await setup();
    const sam = await s.person("Sam", 51.0, 51.06);
    await s.stop(sam, "1 Oak St", 51.01, 10); await s.stop(sam, "2 Oak St", 51.03, 20); await s.stop(sam, "3 Oak St", 51.05, 30);
    const v = await s.book("14 Elm St", 51.02);
    expect(v.assignees.map((a) => a.userId)).toEqual([sam]);
    expect(await s.run(sam)).toEqual(["1 Oak St", "14 Elm St", "2 Oak St", "3 Oak St"]);
    expect(v.routeSort).toBe(15); // this visit only
    expect((await db.property.findUniqueOrThrow({ where: { id: v.propertyId } })).routeSort).toBeNull(); // the standing route isn't rewritten
    const [e] = await s.events();
    expect(e).toMatchObject({ entityType: "Visit", entityId: v.id, actorType: "SYSTEM", jobId: v.jobId });
    expect((e.data as { changes: unknown }).changes).toEqual([{ field: "Given to", from: "", to: "Sam" }, { field: "Slotted", from: "", to: "after 1 Oak St" }]);
  });

  it("ahead of where the person has got to: it goes in today, after the stop they're at or a later one", async () => {
    const s = await setup();
    const sam = await s.person("Sam", 51.0, 51.06);
    await s.stop(sam, "1 Oak St", 51.01, 10, "IN_PROGRESS"); await s.stop(sam, "2 Oak St", 51.03, 20); await s.stop(sam, "3 Oak St", 51.05, 30);
    const v = await s.book("14 Elm St", 51.04);
    expect(v.assignees.map((a) => a.userId)).toEqual([sam]);
    expect(await s.run(sam)).toEqual(["1 Oak St", "2 Oak St", "14 Elm St", "3 Oak St"]);
    expect(((await s.events())[0].data as { changes: unknown[] }).changes[1]).toEqual({ field: "Slotted", from: "", to: "after 2 Oak St" });
    // Beside the stop they're at counts as ahead: straight after it.
    await s.book("16 Elm St", 51.012);
    expect(await s.run(sam)).toEqual(["1 Oak St", "16 Elm St", "2 Oak St", "14 Elm St", "3 Oak St"]);
  });

  it("an office-made job behind the stop someone is at stays today: at the end of the route, and the activity says so", async () => {
    const s = await setup();
    const sam = await s.person("Sam", 51.0, 51.2);
    await s.stop(sam, "1 Oak St", 51.03, 10, "IN_PROGRESS"); await s.stop(sam, "2 Oak St", 51.035, 20); await s.stop(sam, "3 Oak St", 51.2, 30);
    const v = await s.book("14 Elm St", 51.01); // on the way from Sam's start to 1 Oak St, where Sam already is
    expect([v.assignees.map((a) => a.userId), v.scheduledDate]).toEqual([[sam], toDbDate(today)]); // the owner's date stands
    expect(await s.run(sam)).toEqual(["1 Oak St", "2 Oak St", "3 Oak St", "14 Elm St"]);
    const [e] = await s.events();
    expect(changeLines((e.data as { changes: unknown }).changes)).toEqual(["Given to: Sam", "Behind the crew: added at the end of today’s route"]);
    expect(await db.activityEvent.count({ where: { businessId: s.bid, type: "visit.behind_crew" } })).toBe(0);
    // An extra visit the office adds to a job for today: the same.
    const more = await addVisit(s.owner, v.jobId, today);
    expect(await db.visit.findUniqueOrThrow({ where: { id: more.id }, select: { scheduledDate: true, assignees: { select: { userId: true } } } })).toEqual({ scheduledDate: toDbDate(today), assignees: [{ userId: sam }] });
  });

  it("a client's booking for today behind the stop someone is at: nobody is sent back, it is booked for tomorrow and stays off today's route", async () => {
    const s = await setup();
    const sam = await s.person("Sam", 51.0, 51.2);
    await s.stop(sam, "1 Oak St", 51.03, 10, "IN_PROGRESS"); await s.stop(sam, "2 Oak St", 51.035, 20); await s.stop(sam, "3 Oak St", 51.2, 30);
    const res = await createBooking({ ...booking("14 Elm St", 51.01, "One-time visit"), date: today }, { businessId: s.bid, source: "BOOKING_FORM", sendEmails: false });
    const v = await db.visit.findFirstOrThrow({ where: { jobId: res.jobId! }, include: { assignees: true } });
    expect([v.assignees, v.routeSort, v.scheduledDate, res.tomorrow]).toEqual([[], null, toDbDate(addDays(today, 1)), addDays(today, 1)]);
    expect(await s.run(sam)).toEqual(["1 Oak St", "2 Oak St", "3 Oak St"]);
    expect(await s.events()).toEqual([]);
    const [e] = await db.activityEvent.findMany({ where: { businessId: s.bid, type: "visit.behind_crew" } });
    expect(e).toMatchObject({ entityId: v.id, actorType: "SYSTEM", data: { date: addDays(today, 1) } });
    expect(eventTitle(e.type)).toBe("Behind the crew: booked for tomorrow");
    expect(await db.emailMessage.count({ where: { businessId: s.bid, template: "push.notice" } })).toBe(0); // nothing for the crew: it isn't theirs today
  });

  it("a client's booking behind the stop someone finished last (they're driving on): tomorrow; one ahead goes in", async () => {
    const s = await setup(), meta = { businessId: s.bid, source: "BOOKING_FORM" as const, sendEmails: false };
    const sam = await s.person("Sam", 51.0, 51.1);
    const done = await s.stop(sam, "1 Oak St", 51.01, 10); await s.stop(sam, "2 Oak St", 51.03, 20); await s.stop(sam, "3 Oak St", 51.05, 30);
    await db.visit.update({ where: { id: done.id }, data: { state: "COMPLETED", completedAt: new Date(), completedById: sam } });
    const ahead = await createBooking({ ...booking("14 Elm St", 51.02, "One-time visit"), date: today }, meta), behind = await createBooking({ ...booking("16 Elm St", 51.005, "One-time visit"), date: today }, meta);
    expect([ahead.tomorrow, behind.tomorrow]).toEqual([null, addDays(today, 1)]);
    expect(await s.run(sam)).toEqual(["1 Oak St", "14 Elm St", "2 Oak St", "3 Oak St"]);
  });

  it("everyone working its community has finished there: a client's booking is tomorrow, though someone elsewhere hasn't started", async () => {
    const s = await setup();
    const [first, second] = await db.community.findMany({ take: 2, orderBy: { code: "asc" } });
    await db.serviceCommunity.createMany({ data: [{ businessId: s.bid, communityCode: first.code, sortOrder: 1 }, { businessId: s.bid, communityCode: second.code, sortOrder: 2 }] });
    const sam = await s.person("Sam", 51.0, 51.3), lee = await s.person("Lee", 51.2, 51.3);
    const inCommunity = (v: { propertyId: string }, c: { code: string }) => db.property.update({ where: { id: v.propertyId }, data: { communityCode: c.code } });
    const a = await s.stop(sam, "1 Oak St", 51.01, 10), b = await s.stop(sam, "2 Oak St", 51.02, 20), c = await s.stop(sam, "8 Fir St", 51.21, 30, "IN_PROGRESS"), d = await s.stop(lee, "9 Fir St", 51.22, 40);
    for (const v of [a, b]) { await inCommunity(v, first); await db.visit.update({ where: { id: v.id }, data: { state: "COMPLETED", completedAt: new Date(Date.now() - 3_600_000), completedById: sam } }); }
    for (const v of [c, d]) await inCommunity(v, second);
    // The client is known, with the address already in that community (a new address gets its community from the map).
    const at = await s.place("14 Elm St", 51.015);
    await db.property.update({ where: { id: at.propertyId }, data: { communityCode: first.code } });
    const res = await createBooking({ ...booking("14 Elm St", 51.015, "One-time visit"), date: today }, { businessId: s.bid, source: "CLIENT_HUB", clientId: at.clientId, propertyId: at.propertyId, sendEmails: false });
    const v = await db.visit.findFirstOrThrow({ where: { jobId: res.jobId! }, include: { assignees: true } });
    expect([v.assignees, v.scheduledDate]).toEqual([[], toDbDate(addDays(today, 1))]);
    expect(await s.run(lee)).toEqual(["9 Fir St"]);
  });

  it("with no room between two stops' numbers, the stops there are numbered afresh for today, in the same order", async () => {
    const s = await setup();
    const sam = await s.person("Sam", 51.0, 51.06);
    await s.stop(sam, "1 Oak St", 51.01, 10); const two = await s.stop(sam, "2 Oak St", 51.03, 11);
    await s.book("14 Elm St", 51.02);
    expect(await s.run(sam)).toEqual(["1 Oak St", "14 Elm St", "2 Oak St"]);
    expect((await db.visit.findUniqueOrThrow({ where: { id: two.id } })).routeSort).toBe(30);
    expect((await db.property.findUniqueOrThrow({ where: { id: two.propertyId } })).routeSort).toBe(11);
  });

  it("goes to the person whose route passes nearer", async () => {
    const s = await setup();
    const sam = await s.person("Sam", 51.0, 51.0), lee = await s.person("Lee", 51.2, 51.3);
    await s.stop(sam, "1 Oak St", 51.01, 10); await s.stop(sam, "2 Oak St", 51.02, 20);
    await s.stop(lee, "8 Fir St", 51.21, 30); await s.stop(lee, "9 Fir St", 51.23, 40);
    const v = await s.book("14 Elm St", 51.22);
    expect(v.assignees.map((a) => a.userId)).toEqual([lee]);
    expect(await s.run(lee)).toEqual(["8 Fir St", "14 Elm St", "9 Fir St"]);
    expect(await s.run(sam)).toEqual(["1 Oak St", "2 Oak St"]);
  });

  it("with no map pin goes at the end of the least-loaded route, and the owner is told", async () => {
    const s = await setup();
    const sam = await s.person("Sam", 51.0, 51.0), lee = await s.person("Lee", 51.2, 51.2);
    await s.stop(sam, "1 Oak St", 51.01, 10); await s.stop(sam, "2 Oak St", 51.02, 20); await s.stop(sam, "3 Oak St", 51.03, 30);
    await s.stop(lee, "9 Fir St", 51.21, 40);
    const v = await s.book("14 Elm St", null);
    expect(v.assignees.map((a) => a.userId)).toEqual([lee]);
    expect(await s.run(lee)).toEqual(["9 Fir St", "14 Elm St"]);
    const notice = await db.emailMessage.findFirstOrThrow({ where: { businessId: s.bid, template: "owner.notice" } });
    expect(notice.props).toMatchObject({ title: "14 Elm St has no map pin", path: `/visits/${v.id}` });
    expect(JSON.stringify(notice.props)).toContain("the end of Lee’s route");
  });

  it("tells the person on their phone, with no money in it or in their route", async () => {
    const s = await setup();
    const sam = await s.person("Sam", 51.0, 51.1);
    await s.stop(sam, "9 Oak St", 51.01, 10);
    const v = await s.book("14 Elm St", 51.02);
    const push = await db.emailMessage.findFirstOrThrow({ where: { businessId: s.bid, template: "push.notice", entityId: sam } });
    expect(await pushPayload(push)).toMatchObject({ title: "New stop added", body: "14 Elm St, after 9 Oak St", url: "/run" });
    const crewSees = JSON.stringify([push.subject, push.props, await runStops(s.bid, today, sam)]);
    expect(crewSees).toContain(v.id);
    expect(crewSees).not.toMatch(/price|cents|\$/i);
  });

  it("is left alone for a later day, with nobody on today's route, or with the setting off", async () => {
    const s = await setup();
    const nobody = await s.book("1 Elm St", 51.02); // nobody has a stop today
    await s.stop(await s.person("Sam", 51.0, 51.1), "1 Oak St", 51.01, 10);
    const tomorrow = await s.book("2 Elm St", 51.02, addDays(today, 1));
    const off = await setup({ autoInsert: false });
    await off.stop(await off.person("Sam", 51.0, 51.1), "1 Oak St", 51.01, 10);
    for (const v of [nobody, tomorrow, await off.book("3 Elm St", 51.02)]) expect([v.assignees, v.routeSort]).toEqual([[], null]);
    expect([nobody.scheduledDate, tomorrow.scheduledDate]).toEqual([toDbDate(today), toDbDate(addDays(today, 1))]); // each on the day it was booked for
    expect([...(await s.events()), ...(await off.events())]).toEqual([]);
  });

  it("a job waiting on a new-price OK is not routed; an extra visit on any other job is", async () => {
    const s = await setup();
    const sam = await s.person("Sam", 51.0, 51.1);
    await s.stop(sam, "1 Oak St", 51.01, 10);
    const held = await s.book("2 Elm St", 51.02, addDays(today, 1)), ok = await s.book("3 Elm St", 51.02, addDays(today, 1));
    await db.job.update({ where: { id: held.jobId }, data: { sizeHoldAt: new Date() } });
    const a = await addVisit(s.owner, held.jobId, today), b = await addVisit(s.owner, ok.jobId, today);
    const who = async (id: string) => (await db.visitAssignee.findMany({ where: { visitId: id } })).map((x) => x.userId);
    expect([await who(a.id), await who(b.id)]).toEqual([[], [sam]]);
  });
});

describe("snow work booked while a storm is going", () => {
  /** A storm at 8 cm with one plan on it, on Sam's route. */
  async function storm() {
    const s = await setup();
    const sam = await s.person("Sam", 51.0, 51.1);
    const at = await s.place("1 Oak St", 51.01, 10);
    await db.job.create({ data: { businessId: s.bid, number: 9000, ...at, seasonId: s.season.id, kind: "SNOW_PLAN", title: "Snow", billingType: "PER_VISIT", invoiceSchedule: "PER_SNOW_EVENT", pricePerPushCents: 3000 } });
    const { ev } = await startNewStorm(s.owner, { forecastCm: 8 }, 8);
    const first = await db.visit.findFirstOrThrow({ where: { snowEventId: ev.id } });
    await db.visitAssignee.create({ data: { visitId: first.id, userId: sam } });
    const onStorm = (jobId: string) => db.visit.findMany({ where: { jobId, snowEventId: ev.id }, include: { assignees: true } });
    return { ...s, sam, ev, onStorm };
  }

  it("a plan bought online joins the storm and the route; so does a one-time shovel for as soon as possible", async () => {
    const s = await storm();
    for (const [street, lat, plan] of [["14 Elm St", 51.02, "Every snowfall"], ["16 Elm St", 51.03, "One-time visit"]] as const) {
      const res = await createBooking(booking(street, lat, plan), { businessId: s.bid, source: "BOOKING_FORM", sendEmails: false });
      const [v, ...more] = await s.onStorm(res.jobId!);
      expect(more).toEqual([]);
      expect(v).toMatchObject({ state: "SCHEDULED", pushNumber: plan === "Every snowfall" ? 1 : null });
      expect(v.assignees.map((a) => a.userId)).toEqual([s.sam]);
    }
    expect(await s.run(s.sam)).toEqual(["1 Oak St", "14 Elm St", "16 Elm St"]);
  });

  it("behind the crew: the storm's visit is tomorrow's, off today's route, and the client is told so on the page and by email", async () => {
    const s = await storm();
    await s.stop(s.sam, "5 Oak St", 51.05, 20, "IN_PROGRESS"); // Sam has gone on past 51.02...
    await db.visit.updateMany({ where: { snowEventId: s.ev.id }, data: { state: "COMPLETED", completedAt: new Date(), completedById: s.sam } }); // ...with nothing left to do before it (review 29, M4)
    for (const [street, lat, plan] of [["14 Elm St", 51.02, "Every snowfall"], ["16 Elm St", 51.03, "One-time visit"]] as const) {
      const b = booking(street, lat, plan), res = await createBooking(b, { businessId: s.bid, source: "BOOKING_FORM" });
      const [v, ...more] = await s.onStorm(res.jobId!);
      expect(more).toEqual([]);
      expect(v).toMatchObject({ state: "SCHEDULED", assignees: [], scheduledDate: toDbDate(addDays(today, 1)) }); // still the storm's visit
      expect(res.tomorrow).toBe(addDays(today, 1));
      const told = nextSteps(b, { ...res, slot: null }, b.email);
      expect(told).toContain(`${plan === "Every snowfall" ? "You’re on the snow route. Your first visit is" : "Shovelling is booked for"} tomorrow (${prettyDate(addDays(today, 1))}): the crew has already been through your area today.`);
      const mail = await db.emailMessage.findFirstOrThrow({ where: { businessId: s.bid, entityId: res.requestId, template: "booking.confirmation" } });
      expect((mail.props as { when: string }).when).toBe(`${plan === "Every snowfall" ? "after every snowfall. First visit " : ""}tomorrow (${prettyDate(addDays(today, 1))}): the crew has already been through your area today`);
    }
    expect(await s.run(s.sam)).toEqual(["1 Oak St", "5 Oak St"]);
    // Ahead of Sam, or with no storm and nobody out: told as before.
    const b = booking("18 Elm St", 51.06, "One-time visit"), res = await createBooking(b, { businessId: s.bid, source: "BOOKING_FORM", sendEmails: false });
    expect(res.tomorrow).toBeNull();
    expect(nextSteps(b, { ...res, slot: null }, "")).toBe("Shovelling is booked: we’ll be there as soon as we can.");
    const quiet = await setup(), calm = await createBooking(booking("1 Elm St", 51.02, "One-time visit"), { businessId: quiet.bid, source: "BOOKING_FORM", sendEmails: false });
    expect(calm.tomorrow).toBeNull();
    expect(await db.visit.findMany({ where: { jobId: calm.jobId! }, select: { scheduledDate: true, snowEventId: true } })).toEqual([{ scheduledDate: null, snowEventId: null }]);
  });

  it("a plan the storm wouldn't visit (its trigger is deeper) gets no visit; one it would, made by the office, does", async () => {
    const s = await storm();
    const deep = await createSnowPlan(s.owner, { ...(await s.place("14 Elm St", 51.02)), triggerCm: 20, pricePerPushCents: 3000, iceMelt: false });
    const yes = await createSnowPlan(s.owner, { ...(await s.place("16 Elm St", 51.02)), triggerCm: null, pricePerPushCents: 3000, iceMelt: false });
    expect(await s.onStorm(deep.id)).toEqual([]);
    expect((await s.onStorm(yes.id)).map((v) => v.assignees.map((a) => a.userId))).toEqual([[s.sam]]);
    expect(await s.run(s.sam)).toEqual(["1 Oak St", "16 Elm St"]);
  });
});
