// Left from review 34, in the field:
// 1 the depth reminder for a stop on today's storm alone, when the snow since the address was last cleared is over the first tier;
// 2 auto-insert on a visit moved to today, a redo, a job reopened and a plan resumed;
// 3 a resend answered while the first booking's route check is running says the day that check gives.
import { describe, expect, it, vi } from "vitest";
import { createBooking } from "@/server/booking/create";
import type { Booking } from "@/server/booking/validate";
import { addDays, todayLocal, toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { moveVisitToDay } from "@/server/ops/app-owner";
import { createOneOffJob, setJobClosed, setPlanPaused } from "@/server/ops/jobs";
import { bookRedo } from "@/server/ops/redo";
import { startNewStorm } from "@/server/ops/storms";
import { scheduleVisit } from "@/server/ops/visits";
import { runStops } from "@/server/runner";

vi.mock("@/server/forecast", async (orig) => ({ ...(await orig<typeof import("@/server/forecast")>()), forecast: async () => [] }));
const me = { current: null as unknown };
vi.mock("@/server/auth", () => ({ currentUser: async () => me.current }));
// The route check's travel times, held up on demand: the first booking is still being looked at while its resend comes in.
const gate = vi.hoisted(() => ({ hold: null as Promise<void> | null, entered: () => {} }));
vi.mock("@/server/routing-matrix", async (orig) => {
  const m = await orig<typeof import("@/server/routing-matrix")>();
  return { ...m, travelMatrix: async (pts: Parameters<typeof m.travelMatrix>[0]) => { if (gate.hold) { gate.entered(); await gate.hold; } return m.travelMatrix(pts); } };
});

let n = 0;
const uid = () => `${Date.now().toString(36)}${n++}${Math.random().toString(36).slice(2, 6)}`;
const today = todayLocal(), LNG = -114.1, H = 3_600_000, ago = (h: number) => new Date(Date.now() - h * H);
const send = async (body: object) => (await import("@/app/api/run/route")).POST(new Request("http://x/api/run", { method: "POST", body: JSON.stringify(body) }));

async function setup() {
  const bid = (await db.business.create({ data: { slug: `l34f-${uid()}`, name: "T" } })).id;
  const o = await db.user.create({ data: { businessId: bid, email: `${uid()}@example.com`, role: "OWNER" } });
  const owner = { id: o.id, businessId: bid };
  const season = await db.season.create({ data: { businessId: bid, name: uid(), startsOn: toDbDate(addDays(today, -60)), endsOn: toDbDate(addDays(today, 60)), defaultTriggerCm: 2 } });
  const person = async (name: string, start: number, end: number) => (await db.user.create({ data: { businessId: bid, email: `${uid()}@example.com`, name, role: "CREW", startLat: start, startLng: LNG, endLat: end, endLng: LNG } })).id;
  const place = async (street: string, lat: number, sort?: number) => {
    const c = await db.client.create({ data: { businessId: bid, firstName: "Pat", lastName: "Lee", email: `${uid()}@example.com`, source: "PHONE" } });
    const p = await db.property.create({ data: { businessId: bid, clientId: c.id, formatted: `${street}, Calgary, AB`, normalized: uid(), lat, lng: LNG, routeSort: sort } });
    return { clientId: c.id, propertyId: p.id };
  };
  /** A stop already on someone's route today. */
  const stop = async (who: string, street: string, lat: number, sort: number, state: "SCHEDULED" | "IN_PROGRESS" = "SCHEDULED") => {
    const at = await place(street, lat, sort);
    const j = await db.job.create({ data: { businessId: bid, number: 1000 + n++, ...at, kind: "ONE_OFF", title: "Gutters", billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT" } });
    return db.visit.create({ data: { businessId: bid, jobId: j.id, propertyId: at.propertyId, scheduledDate: toDbDate(today), state, assignees: { create: [{ userId: who }] } } });
  };
  const who = async (visitId: string) => (await db.visitAssignee.findMany({ where: { visitId } })).map((a) => a.userId);
  return { bid, owner, season, person, place, stop, who };
}

describe("1: the depth reminder on today's storm alone", () => {
  it("an address cleared before today's storm, which is over the first tier: the crew are reminded and Done asks for a depth", async () => {
    const s = await setup();
    const crew = await db.user.create({ data: { businessId: s.bid, email: `${uid()}@example.com`, role: "CREW" } });
    const storm = (x: object) => db.snowEvent.create({ data: { businessId: s.bid, seasonId: s.season.id, number: 1000 + n++, name: "S", ...x } });
    const before = await storm({ status: "COMPLETED", measuredCm: 8, activatedAt: ago(58), completedAt: ago(48) });
    const on = await storm({ status: "ACTIVE", measuredCm: 14, activatedAt: ago(3) });
    const at = await s.place("1 Birch St", 51.01);
    const j = await db.job.create({ data: { businessId: s.bid, number: 1000 + n++, ...at, seasonId: s.season.id, kind: "SNOW_PLAN", title: "Every snowfall", billingType: "PER_VISIT", invoiceSchedule: "PER_SNOW_EVENT", snowBillingMode: "PER_PUSH", pricePerPushCents: 3000, depthTiers: [{ overCm: 10, addCents: 1500 }] } });
    const visit = (x: object) => db.visit.create({ data: { businessId: s.bid, jobId: j.id, propertyId: at.propertyId, pushNumber: 1, source: "SNOW_EVENT", ...x } });
    await visit({ snowEventId: before.id, scheduledDate: toDbDate(addDays(today, -2)), state: "COMPLETED", completedAt: ago(50) }); // cleared after the last storm
    const v = await visit({ snowEventId: on.id, scheduledDate: toDbDate(today), assignees: { create: { userId: crew.id } } });
    const stop = (await runStops(s.bid, today, crew.id)).find((x) => x.visitId === v.id)!;
    expect(stop.depthCheck).toBe(true);
    me.current = crew;
    const r = await send({ visitId: v.id, to: "COMPLETED", iceMeltApplied: false, depthAsk: true });
    expect([r.status, await r.json()]).toEqual([409, { error: "Enter the snow depth first" }]);
    // Under the tier, as before: nothing to ask.
    await db.snowEvent.update({ where: { id: on.id }, data: { measuredCm: 9 } });
    expect((await runStops(s.bid, today, crew.id)).find((x) => x.visitId === v.id)!.depthCheck).toBe(false);
  });
});

describe("2: auto-insert where work becomes today's", () => {
  it("a visit the office moves to today goes on the route (both ways of moving one)", async () => {
    const s = await setup();
    const sam = await s.person("Sam", 51.0, 51.06);
    await s.stop(sam, "1 Oak St", 51.01, 10); await s.stop(sam, "2 Oak St", 51.03, 20);
    const lines = [{ name: "Snow shovelling", quantity: 1, unitPriceCents: 4500 }];
    for (const move of [(id: string) => scheduleVisit(s.owner, id, today), (id: string) => moveVisitToDay(s.owner, id, today)]) {
      const job = await createOneOffJob(s.owner, { ...(await s.place("14 Elm St", 51.02)), title: "Snow shovelling", lines, date: addDays(today, 2), billingType: "PER_VISIT" });
      const v = await db.visit.findFirstOrThrow({ where: { jobId: job.id } });
      expect(await s.who(v.id)).toEqual([]);
      await move(v.id);
      expect([await s.who(v.id), (await db.visit.findUniqueOrThrow({ where: { id: v.id } })).scheduledDate]).toEqual([[sam], toDbDate(today)]);
    }
  });

  it("a redo booked for today goes on the route", async () => {
    const s = await setup();
    const sam = await s.person("Sam", 51.0, 51.06);
    await s.stop(sam, "1 Oak St", 51.01, 10);
    const at = await s.place("14 Elm St", 51.02);
    const j = await db.job.create({ data: { businessId: s.bid, number: 1000 + n++, ...at, kind: "ONE_OFF", title: "Snow shovelling", billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT" } });
    const done = await db.visit.create({ data: { businessId: s.bid, jobId: j.id, propertyId: at.propertyId, scheduledDate: toDbDate(today), state: "COMPLETED", completedAt: new Date() } });
    const { redo } = await bookRedo({ businessId: s.bid, visitId: done.id, reason: "Missed the steps", date: today, by: "staff", userId: s.owner.id, confirmLate: false });
    expect(await s.who(redo.id)).toEqual([sam]);
  });

  it("a job reopened with a visit for today: that visit goes on the route", async () => {
    const s = await setup();
    const at = await s.place("14 Elm St", 51.02);
    const j = await db.job.create({ data: { businessId: s.bid, number: 1000 + n++, ...at, kind: "ONE_OFF", title: "Snow shovelling", billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT" } });
    const v = await db.visit.create({ data: { businessId: s.bid, jobId: j.id, propertyId: at.propertyId, scheduledDate: toDbDate(today) } });
    await setJobClosed(s.owner, j.id, true);
    const sam = await s.person("Sam", 51.0, 51.06);
    await s.stop(sam, "1 Oak St", 51.01, 10);
    await setJobClosed(s.owner, j.id, false);
    expect([(await db.visit.findUniqueOrThrow({ where: { id: v.id } })).state, await s.who(v.id)]).toEqual(["SCHEDULED", [sam]]);
  });

  it("a plan resumed during the storm: its stop goes back on the route", async () => {
    const s = await setup();
    const at = await s.place("14 Elm St", 51.02);
    const j = await db.job.create({ data: { businessId: s.bid, number: 1000 + n++, ...at, seasonId: s.season.id, kind: "SNOW_PLAN", title: "Snow", billingType: "PER_VISIT", invoiceSchedule: "PER_SNOW_EVENT", pricePerPushCents: 3000 } });
    const { ev } = await startNewStorm(s.owner, { forecastCm: 8 }, 8);
    const v = await db.visit.findFirstOrThrow({ where: { jobId: j.id, snowEventId: ev.id } });
    await setPlanPaused(s.owner, j.id, true);
    const sam = await s.person("Sam", 51.0, 51.06);
    await s.stop(sam, "1 Oak St", 51.01, 10);
    expect(await s.who(v.id)).toEqual([]);
    await setPlanPaused(s.owner, j.id, false);
    expect([(await db.visit.findUniqueOrThrow({ where: { id: v.id } })).state, await s.who(v.id)]).toEqual(["SCHEDULED", [sam]]);
  });
});

describe("3: the same booking sent again while the first one's route check is running", () => {
  it("is answered with the day the check gives (tomorrow, behind the crew), as the emails say", async () => {
    const s = await setup();
    const sam = await s.person("Sam", 51.0, 51.2);
    await s.stop(sam, "1 Oak St", 51.03, 10, "IN_PROGRESS"); await s.stop(sam, "3 Oak St", 51.2, 30);
    const b: Booking = {
      name: "New Client", email: `${uid()}@example.com`, phone: "", address: "14 Elm St, Calgary, AB", access: "", notes: "", plan: "One-time visit", payment: "Cash", date: today,
      services: ["Snow shovelling"], icemelt: false, estimate: "$35", clearCars: 0, size: "Standard", extraWalk: false, lat: 51.01, lng: LNG, placeId: "", postalCode: "",
    };
    const meta = { businessId: s.bid, source: "BOOKING_FORM" as const };
    let release!: () => void;
    const reached = new Promise<void>((r) => (gate.entered = r));
    gate.hold = new Promise<void>((r) => (release = r));
    try {
      const first = createBooking(b, meta);
      await reached; // the first booking is saved and its route is being looked at
      gate.hold = null;
      const again = createBooking(b, meta);
      setTimeout(release, 600);
      const [one, two] = await Promise.all([first, again]);
      expect([one.tomorrow, two.tomorrow, two.requestId]).toEqual([addDays(today, 1), addDays(today, 1), one.requestId]);
      const mail = await db.emailMessage.findFirstOrThrow({ where: { businessId: s.bid, entityId: one.requestId, template: "booking.confirmation" } });
      expect((mail.props as { when: string }).when).toContain("tomorrow");
    } finally { gate.hold = null; release(); }
  });
});
