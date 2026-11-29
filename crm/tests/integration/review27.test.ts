// Review 27: one snow stop a driveway a storm; a Done sent late is priced, and kept, as things stood when it was tapped;
// checklist answers, signatures, auto-routing and bookings sent twice or at once.
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { createBooking } from "@/server/booking/create";
import type { Booking } from "@/server/booking/validate";
import { addDays, todayLocal, toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { autoInsert } from "@/server/ops/auto-insert";
import { saveAnswers, visitChecklist } from "@/server/ops/checklists";
import { createSnowPlan, setJobClosed, setPlanPaused, updatePlan } from "@/server/ops/jobs";
import { setStormDepth, startNewStorm } from "@/server/ops/storms";
import { transitionVisit } from "@/server/ops/visits";

vi.mock("@/server/forecast", async (orig) => ({ ...(await orig<typeof import("@/server/forecast")>()), forecast: async () => [] }));
const me = { current: null as unknown };
vi.mock("@/server/auth", () => ({ currentUser: async () => me.current }));

let n = 0;
const uid = () => `${Date.now().toString(36)}${n++}${Math.random().toString(36).slice(2, 6)}`;
const today = todayLocal(), MIN = 60_000;

async function setup() {
  const bid = (await db.business.create({ data: { slug: `r27-${uid()}`, name: "T" } })).id;
  const user = (role: "OWNER" | "CREW") => db.user.create({ data: { businessId: bid, email: `${uid()}@example.com`, role } });
  const [owner, crew] = [await user("OWNER"), await user("CREW")];
  const season = await db.season.create({ data: { businessId: bid, name: uid(), startsOn: toDbDate(addDays(today, -60)), endsOn: toDbDate(addDays(today, 60)), defaultTriggerCm: 2 } });
  await db.service.create({ data: { businessId: bid, key: "clean_off_cars", name: "Clean off cars", category: "ADDON", pricingMode: "FIXED", unitPriceCents: 800, isAddon: true, active: true } });
  const place = async () => {
    const c = await db.client.create({ data: { businessId: bid, firstName: "Pat", lastName: "Lee", email: `${uid()}@example.com`, source: "PHONE" } });
    const p = await db.property.create({ data: { businessId: bid, clientId: c.id, formatted: `${n} Birch St SW, Calgary, AB`, normalized: uid() } });
    return { clientId: c.id, propertyId: p.id };
  };
  /** An every-snowfall plan at $30 a push, and a stop of the storm that's on for it. */
  const plan = async (x: object = {}) => db.job.create({ data: { businessId: bid, number: 1000 + n++, ...(await place()), seasonId: season.id, kind: "SNOW_PLAN", title: "Every snowfall", billingType: "PER_VISIT", invoiceSchedule: "PER_SNOW_EVENT", snowBillingMode: "PER_PUSH", pricePerPushCents: 3000, iceMelt: false, ...x } });
  const storm = async (cm = 8) => {
    const ev = await db.snowEvent.create({ data: { businessId: bid, seasonId: season.id, number: 1000 + n++, name: "S", status: "ACTIVE", measuredCm: cm, activatedAt: new Date(Date.now() - 6 * 60 * MIN) } });
    return (job: { id: string; propertyId: string }, x: object = {}) => db.visit.create({ data: { businessId: bid, jobId: job.id, propertyId: job.propertyId, snowEventId: ev.id, pushNumber: 1, scheduledDate: toDbDate(today), source: "SNOW_EVENT", assignees: { create: { userId: crew.id } }, ...x } });
  };
  return { bid, owner, crew, season, place, plan, storm };
}
const charges = async (visitId: string) => (await db.visitCharge.findMany({ where: { visitId }, orderBy: { name: "asc" } })).map((c) => [c.name, c.totalCents]);
const sum = async (visitId: string) => (await charges(visitId)).reduce((t, c) => t + (c[1] as number), 0);
const send = async (body: object) => (await import("@/app/api/run/route")).POST(new Request("http://x/api/run", { method: "POST", body: JSON.stringify(body), headers: { "user-agent": "phone" } }));
const booking = (email: string, plan: "Every snowfall" | "One-time visit", date = ""): Booking => ({
  name: "New Client", email, phone: "", address: "77 Birch St SW, Calgary, AB", access: "", notes: "", plan, payment: "Cash", date,
  services: ["Snow shovelling"], icemelt: false, estimate: "$35", clearCars: 0, size: "Standard", extraWalk: false, lat: 51.02, lng: -114.1, placeId: "", postalCode: "",
});

describe("H1: one snow stop at a driveway in a storm", () => {
  const open = (bid: string, snowEventId: string) => db.visit.findMany({ where: { businessId: bid, snowEventId, state: { in: ["SCHEDULED", "EN_ROUTE", "IN_PROGRESS"] } }, include: { job: true } });

  it("a plan bought mid-storm adds no second stop to the one-time shovel already on it: one clearing, one charge", async () => {
    const s = await setup(), meta = { businessId: s.bid, source: "BOOKING_FORM" as const, sendEmails: false }, email = `${uid()}@example.com`;
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await createBooking(booking(email, "One-time visit"), meta);
    expect((await open(s.bid, ev.id)).map((v) => v.job.kind)).toEqual(["ONE_OFF"]);
    await db.request.updateMany({ where: { businessId: s.bid }, data: { createdAt: new Date(Date.now() - 30 * MIN) } }); // booked a while ago, not the same form sent twice
    const res = await createBooking(booking(email, "Every snowfall"), meta);
    expect((await db.job.findUniqueOrThrow({ where: { id: res.jobId! } })).kind).toBe("SNOW_PLAN");
    expect((await open(s.bid, ev.id)).map((v) => v.job.kind)).toEqual(["ONE_OFF"]);
    // More snow, another look at who qualifies: still the one stop.
    await setStormDepth(s.owner, ev.id, 12);
    const stops = await open(s.bid, ev.id);
    expect(stops.map((v) => v.job.kind)).toEqual(["ONE_OFF"]);
    await transitionVisit(s.owner, stops[0].id, "COMPLETED");
    const billed = await db.visitCharge.findMany({ where: { businessId: s.bid } });
    expect(billed.map((c) => [c.name, c.totalCents])).toEqual([["Snow shovelling (one-time)", 3500]]);
    // That stop done, the driveway is cleared for this round: a new depth adds no plan stop and no second charge (review 28).
    await setStormDepth(s.owner, ev.id, 14);
    expect(await open(s.bid, ev.id)).toEqual([]);
  });

  it("a one-time shovel booked mid-storm where the plan's stop is still to do adds no second stop", async () => {
    const s = await setup(), meta = { businessId: s.bid, source: "BOOKING_FORM" as const, sendEmails: false }, email = `${uid()}@example.com`;
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await createBooking(booking(email, "Every snowfall"), meta);
    expect((await open(s.bid, ev.id)).map((v) => v.job.kind)).toEqual(["SNOW_PLAN"]);
    await createBooking(booking(email, "One-time visit"), meta);
    expect((await open(s.bid, ev.id)).map((v) => v.job.kind)).toEqual(["SNOW_PLAN"]);
  });
});

describe("M1: a Done sent late is priced with the add-ons as they stood when it was tapped", () => {
  it("cars the client added after the tap aren't on it; they are on the next visit", async () => {
    const s = await setup(), visit = await s.storm(), job = await s.plan();
    const v = await visit(job);
    await updatePlan({ businessId: s.bid, clientId: job.clientId }, job.id, { clearCars: 2 });
    await transitionVisit(s.owner, v.id, "COMPLETED", { agoMs: 10 * MIN });
    expect(await charges(v.id)).toEqual([["Snow clearing (per push)", 3000]]);
    const next = await visit(job, { pushNumber: 2 });
    await transitionVisit(s.owner, next.id, "COMPLETED");
    expect(await sum(next.id)).toBe(3000 + 1600);
  });

  it("cars taken off after the tap were still cleaned: billed as the crew reported", async () => {
    const s = await setup(), visit = await s.storm(), job = await s.plan({ lineItems: { create: [{ name: "Clean off cars", quantity: 2, unitPriceCents: 800, totalCents: 1600, perVisit: true }] } });
    const v = await visit(job);
    await updatePlan({ businessId: s.bid, clientId: job.clientId }, job.id, { clearCars: 0 });
    await transitionVisit(s.owner, v.id, "COMPLETED", { agoMs: 10 * MIN, carsCleared: 1 });
    expect(await sum(v.id)).toBe(3000 + 800);
  });

  it("ice melt added after the tap isn't on a Done that sends no answer (the owner's)", async () => {
    const s = await setup(), visit = await s.storm(), job = await s.plan();
    const v = await visit(job);
    await updatePlan(s.owner, job.id, { iceMelt: true });
    await transitionVisit(s.owner, v.id, "COMPLETED", { agoMs: 10 * MIN });
    expect(await charges(v.id)).toEqual([["Snow clearing (per push)", 3000]]);
    expect((await db.visit.findUniqueOrThrow({ where: { id: v.id } })).iceMeltApplied).toBeNull();
    const next = await visit(job, { pushNumber: 2, iceMeltApplied: true });
    await transitionVisit(s.owner, next.id, "COMPLETED");
    expect(await sum(next.id)).toBe(3500);
  });

  it("deep-snow prices set after the tap aren't on it", async () => {
    const s = await setup(), visit = await s.storm(15), job = await s.plan();
    const v = await visit(job);
    await updatePlan(s.owner, job.id, { depthTiers: [{ overCm: 10, addCents: 1000 }] });
    await transitionVisit(s.owner, v.id, "COMPLETED", { agoMs: 10 * MIN });
    expect(await charges(v.id)).toEqual([["Snow clearing (per push)", 3000]]);
    const next = await visit(job, { pushNumber: 2 });
    await transitionVisit(s.owner, next.id, "COMPLETED");
    expect(await sum(next.id)).toBe(4000);
  });
});

describe("M2: a Done tapped before the plan was paused or ended", () => {
  it("paused since: the clearing was done, so it is completed and billed", async () => {
    const s = await setup(), visit = await s.storm(), job = await s.plan();
    const [v, after] = [await visit(job), await visit(job, { pushNumber: 2 })];
    await setPlanPaused(s.owner, job.id, true);
    expect((await db.visit.findUniqueOrThrow({ where: { id: v.id } })).state).toBe("CANCELLED");
    me.current = s.crew;
    // Tapped after the pause: it was off the route by then.
    expect(await (await send({ visitId: after.id, to: "COMPLETED", iceMeltApplied: false })).json()).toEqual({ error: "it was cancelled" });
    const r = await send({ visitId: v.id, to: "COMPLETED", iceMeltApplied: false, agoMs: 20 * MIN });
    expect(await r.json()).toEqual({ ok: true, state: "COMPLETED" });
    const done = await db.visit.findUniqueOrThrow({ where: { id: v.id } });
    expect(done.state).toBe("COMPLETED");
    expect(Math.round((Date.now() - done.completedAt!.getTime()) / MIN)).toBe(20);
    expect(await charges(v.id)).toEqual([["Snow clearing (per push)", 3000]]);
    expect((await db.visit.findUniqueOrThrow({ where: { id: after.id } })).state).toBe("CANCELLED");
    expect((await db.job.findUniqueOrThrow({ where: { id: job.id } })).planPausedAt).not.toBeNull(); // still paused
  });

  it("ended since: the work was done, so it is saved and billed, and the owner is told once (review 28)", async () => {
    const s = await setup(), visit = await s.storm(), job = await s.plan();
    const v = await visit(job);
    await setJobClosed(s.owner, job.id, true);
    me.current = s.crew;
    const r = await send({ visitId: v.id, to: "COMPLETED", iceMeltApplied: false, agoMs: 20 * MIN });
    expect(await r.json()).toEqual({ ok: true, state: "COMPLETED" });
    expect(await charges(v.id)).toEqual([["Snow clearing (per push)", 3000]]);
    const notes = await db.emailMessage.findMany({ where: { businessId: s.bid, template: "owner.notice" } });
    expect(notes).toHaveLength(1);
    expect(JSON.stringify(notes[0].props)).toMatch(/done before its job was closed/);
    await send({ visitId: v.id, to: "COMPLETED", iceMeltApplied: false, agoMs: 21 * MIN }); // the phone tries again: one notice
    expect(await db.emailMessage.count({ where: { businessId: s.bid, template: "owner.notice" } })).toBe(1);
    expect((await db.job.findUniqueOrThrow({ where: { id: job.id } })).closedAt).not.toBeNull();
  });
});

describe("M3: checklist answers saved at the same moment", () => {
  it("all of them are kept", async () => {
    const s = await setup(), ids = ["a", "b", "c", "d", "e", "f"];
    const tpl = await db.checklistTemplate.create({ data: { businessId: s.bid, name: "Walk", items: ids.map((id) => ({ id, label: id, type: "CHECKBOX", required: true })) } });
    const at = await s.place();
    const job = await db.job.create({ data: { businessId: s.bid, number: 1, ...at, kind: "ONE_OFF", title: "Walk", billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT", checklistTemplateId: tpl.id } });
    const v = await db.visit.create({ data: { businessId: s.bid, jobId: job.id, propertyId: at.propertyId, scheduledDate: toDbDate(today) } });
    await Promise.all([visitChecklist(s.bid, v.id), visitChecklist(s.bid, v.id), visitChecklist(s.bid, v.id)]); // opened by three at once: one copy
    await Promise.all(ids.map((id) => saveAnswers(s.owner, v.id, { [id]: true })));
    const vc = await db.visitChecklist.findUniqueOrThrow({ where: { visitId: v.id } });
    expect(vc.answers).toEqual(Object.fromEntries(ids.map((id) => [id, true])));
    expect(vc.completedAt).not.toBeNull();
    expect(await db.activityEvent.count({ where: { entityId: v.id, type: "visit.checklist_done" } })).toBe(1);
  });
});

describe("L2 and L3: the same thing sent at once", () => {
  it("three auto-inserts of one booking write one log entry", async () => {
    const s = await setup(), at = await s.place(), there = await s.place();
    const mk = (p: { clientId: string; propertyId: string }, who?: string) => db.job.create({ data: { businessId: s.bid, number: 1000 + n++, ...p, kind: "ONE_OFF", title: "Snow shovelling", billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT",
      visits: { create: [{ businessId: s.bid, propertyId: p.propertyId, scheduledDate: toDbDate(today), ...(who ? { assignees: { create: [{ userId: who }] } } : {}) }] } } });
    await mk(there, s.crew.id); // the crew is out today
    const job = await mk(at);
    await Promise.all([autoInsert(s.bid, job.id), autoInsert(s.bid, job.id), autoInsert(s.bid, job.id)]);
    expect(await db.visitAssignee.count({ where: { visit: { jobId: job.id } } })).toBe(1);
    expect(await db.activityEvent.count({ where: { businessId: s.bid, type: "visit.auto_routed" } })).toBe(1);
  });

  it("the same signature sent twice at once is stored once", async () => {
    const s = await setup(), visit = await s.storm(), v = await visit(await s.plan());
    const png = await sharp({ create: { width: 300, height: 120, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite([{ input: { create: { width: 200, height: 4, channels: 4, background: { r: 20, g: 33, b: 61, alpha: 1 } } }, left: 40, top: 60 }]).png().toBuffer();
    const sign = { visitId: v.id, to: "SIGN", name: "Pat Lee", signature: `data:image/png;base64,${png.toString("base64")}` };
    me.current = s.crew;
    expect((await Promise.all([send(sign), send(sign), send(sign)])).map((r) => r.status)).toEqual([200, 200, 200]);
    expect(await db.signature.count({ where: { visitId: v.id, kind: "VISIT" } })).toBe(1);
  });
});

describe("L4: reopening a season plan", () => {
  it("says how many draft invoices it made", async () => {
    const s = await setup(), at = await s.place();
    const job = await createSnowPlan(s.owner, { ...at, triggerCm: null, pricePerPushCents: 3000, iceMelt: false, billing: { mode: "SEASONAL", seasonalPriceCents: 60000, instalments: 1, firstDueOn: today } });
    const [y, m] = today.split("-").map(Number);
    await db.job.update({ where: { id: job.id }, data: { seasonalInstalments: 2, seasonalFirstDueOn: new Date(Date.UTC(y, m - 2, 1)) } });
    await setJobClosed(s.owner, job.id, true);
    expect(await setJobClosed(s.owner, job.id, false)).toEqual({ drafts: 2 });
    expect(await db.invoice.count({ where: { jobId: job.id, status: "DRAFT" } })).toBe(2);
    await setJobClosed(s.owner, job.id, true);
    expect(await setJobClosed(s.owner, job.id, false)).toEqual({ drafts: 0 });
  });
});

describe("a booking sent twice", () => {
  it("makes one request and one job, one after the other or at once; another day is another job", async () => {
    const s = await setup(), meta = { businessId: s.bid, source: "BOOKING_FORM" as const, sendEmails: false }, email = `${uid()}@example.com`;
    const first = await createBooking(booking(email, "One-time visit"), meta);
    const again = await createBooking(booking(email, "One-time visit"), meta);
    expect(again).toMatchObject({ requestId: first.requestId, number: first.number, jobId: first.jobId, clientId: first.clientId });
    const day = addDays(today, 3);
    const both = await Promise.all([createBooking(booking(email, "One-time visit", day), meta), createBooking(booking(email, "One-time visit", day), meta)]);
    expect(both[0].jobId).toBe(both[1].jobId);
    expect(await db.job.count({ where: { businessId: s.bid } })).toBe(2);
    expect(await db.request.count({ where: { businessId: s.bid } })).toBe(2);
    expect(await db.client.count({ where: { businessId: s.bid, email } })).toBe(1);
    // The same thing asked for again later is a new booking.
    await db.request.updateMany({ where: { businessId: s.bid }, data: { createdAt: new Date(Date.now() - 30 * MIN) } });
    await createBooking(booking(email, "One-time visit", day), meta);
    expect(await db.job.count({ where: { businessId: s.bid } })).toBe(3);
  });
});
