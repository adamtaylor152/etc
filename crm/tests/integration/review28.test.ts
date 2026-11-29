// Review 28: one snow stop a driveway in a storm round, whichever job it is on and whatever order things happen in; a
// one-time shovel cancelled mid-storm hands the driveway to its plan; a Done that arrives after a cancellation.
import { describe, expect, it, vi } from "vitest";
import { createBooking } from "@/server/booking/create";
import type { Booking } from "@/server/booking/validate";
import { addDays, todayLocal, toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { saveAnswers } from "@/server/ops/checklists";
import { setJobClosed, setPlanPaused, updatePlan } from "@/server/ops/jobs";
import { formAnswers } from "@/server/ops/stop-forms";
import { addStormDays, cancelStorm, setStormDepth, startNewStorm } from "@/server/ops/storms";
import { deleteVisit, transitionVisit } from "@/server/ops/visits";

vi.mock("@/server/forecast", async (orig) => ({ ...(await orig<typeof import("@/server/forecast")>()), forecast: async () => [] }));
const me = { current: null as unknown };
vi.mock("@/server/auth", () => ({ currentUser: async () => me.current }));

let n = 0;
const uid = () => `${Date.now().toString(36)}${n++}${Math.random().toString(36).slice(2, 6)}`;
const today = todayLocal(), MIN = 60_000, H = 60 * MIN;

async function setup() {
  const bid = (await db.business.create({ data: { slug: `r28-${uid()}`, name: "T" } })).id;
  const user = (role: "OWNER" | "CREW") => db.user.create({ data: { businessId: bid, email: `${uid()}@example.com`, role } });
  const [owner, crew] = [await user("OWNER"), await user("CREW")];
  const season = await db.season.create({ data: { businessId: bid, name: uid(), startsOn: toDbDate(addDays(today, -60)), endsOn: toDbDate(addDays(today, 60)), defaultTriggerCm: 2 } });
  await db.service.create({ data: { businessId: bid, key: "clean_off_cars", name: "Clean off cars", category: "ADDON", pricingMode: "FIXED", unitPriceCents: 800, isAddon: true, active: true } });
  const place = async () => {
    const c = await db.client.create({ data: { businessId: bid, firstName: "Pat", lastName: "Lee", email: `${uid()}@example.com`, source: "PHONE" } });
    const p = await db.property.create({ data: { businessId: bid, clientId: c.id, formatted: `${n} Birch St SW, Calgary, AB`, normalized: uid() } });
    return { clientId: c.id, propertyId: p.id };
  };
  const plan = async (x: object = {}) => db.job.create({ data: { businessId: bid, number: 1000 + n++, ...(await place()), seasonId: season.id, kind: "SNOW_PLAN", title: "Every snowfall", billingType: "PER_VISIT", invoiceSchedule: "PER_SNOW_EVENT", snowBillingMode: "PER_PUSH", pricePerPushCents: 3000, iceMelt: false, ...x } });
  /** A storm that's on, and a way to put a plan's stop on it. */
  const storm = async (cm = 8) => {
    const ev = await db.snowEvent.create({ data: { businessId: bid, seasonId: season.id, number: 1000 + n++, name: "S", status: "ACTIVE", measuredCm: cm, activatedAt: new Date(Date.now() - 6 * H) } });
    return (job: { id: string; propertyId: string }, x: object = {}) => db.visit.create({ data: { businessId: bid, jobId: job.id, propertyId: job.propertyId, snowEventId: ev.id, pushNumber: 1, scheduledDate: toDbDate(today), source: "SNOW_EVENT", assignees: { create: { userId: crew.id } }, ...x } });
  };
  const meta = { businessId: bid, source: "BOOKING_FORM" as const, sendEmails: false }, email = `${uid()}@example.com`;
  /** The same person at the same address books again, a while after the last time. */
  const book = async (kind: "Every snowfall" | "One-time visit", x: Partial<Booking> = {}) => {
    await db.request.updateMany({ where: { businessId: bid }, data: { createdAt: new Date(Date.now() - 30 * MIN) } });
    return createBooking({ ...booking(email, kind), ...x }, meta);
  };
  const open = async (snowEventId: string) => (await db.visit.findMany({ where: { businessId: bid, snowEventId, state: { in: ["SCHEDULED", "EN_ROUTE", "IN_PROGRESS"] } }, include: { job: true } }));
  const billed = async () => (await db.visitCharge.findMany({ where: { businessId: bid } })).reduce((t, c) => t + c.totalCents, 0);
  const notices = () => db.emailMessage.findMany({ where: { businessId: bid, template: "owner.notice" } });
  return { bid, owner, crew, season, place, plan, storm, book, open, billed, notices, meta, email };
}
const sum = async (visitId: string) => (await db.visitCharge.findMany({ where: { visitId } })).reduce((t, c) => t + c.totalCents, 0);
const send = async (body: object) => (await import("@/app/api/run/route")).POST(new Request("http://x/api/run", { method: "POST", body: JSON.stringify(body), headers: { "user-agent": "phone" } }));
const booking = (email: string, plan: "Every snowfall" | "One-time visit", date = ""): Booking => ({
  name: "New Client", email, phone: "", address: "77 Birch St SW, Calgary, AB", access: "", notes: "", plan, payment: "Cash", date,
  services: ["Snow shovelling"], icemelt: false, estimate: "$35", clearCars: 0, size: "Standard", extraWalk: false, lat: 51.02, lng: -114.1, placeId: "", postalCode: "",
});

describe("M1: one clearing and one charge at a driveway in a storm round", () => {
  it("the one-time shovel is done, then a plan is bought and the depth changes: no second stop, $35", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("One-time visit");
    const [stop] = await s.open(ev.id);
    await transitionVisit(s.owner, stop.id, "COMPLETED");
    await s.book("Every snowfall");
    expect(await s.open(ev.id)).toEqual([]);
    await setStormDepth(s.owner, ev.id, 11);
    expect(await s.open(ev.id)).toEqual([]);
    expect(await s.billed()).toBe(3500);
  });

  it("the plan's stop is done, then a one-time shovel is booked and the depth changes: it waits for the next snow", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("Every snowfall");
    const [stop] = await s.open(ev.id);
    await transitionVisit(s.owner, stop.id, "COMPLETED");
    const once = await s.book("One-time visit");
    await setStormDepth(s.owner, ev.id, 11);
    expect(await s.open(ev.id)).toEqual([]);
    expect(await db.visit.findMany({ where: { jobId: once.jobId! }, select: { state: true, snowEventId: true } })).toEqual([{ state: "SCHEDULED", snowEventId: null }]);
    expect(await s.billed()).toBe(3000);
  });

  it("a plan stop a lower depth skipped isn't put back beside a one-time shovel booked since", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    const plan = await s.book("Every snowfall");
    await db.job.update({ where: { id: plan.jobId! }, data: { triggerCm: 8 } });
    await setStormDepth(s.owner, ev.id, 5);
    expect(await s.open(ev.id)).toEqual([]);
    await s.book("One-time visit");
    await setStormDepth(s.owner, ev.id, 10);
    expect((await s.open(ev.id)).map((v) => v.job.kind)).toEqual(["ONE_OFF"]);
  });

  it("a paused plan resumed isn't put back beside a one-time shovel booked while it was paused", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    const plan = await s.book("Every snowfall");
    await setPlanPaused(s.owner, plan.jobId!, true);
    await s.book("One-time visit");
    await setPlanPaused(s.owner, plan.jobId!, false);
    expect((await s.open(ev.id)).map((v) => v.job.kind)).toEqual(["ONE_OFF"]);
  });

  it("an ended plan reopened isn't put back beside a one-time shovel booked while it was ended", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    const plan = await s.book("Every snowfall");
    await setJobClosed(s.owner, plan.jobId!, true);
    await s.book("One-time visit");
    await setJobClosed(s.owner, plan.jobId!, false);
    expect((await s.open(ev.id)).map((v) => v.job.kind)).toEqual(["ONE_OFF"]);
  });
});

describe("M2: the one-time shovel's stop is cancelled mid-storm", () => {
  it("closing its job puts the plan's stop on the route", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    const once = await s.book("One-time visit");
    await s.book("Every snowfall");
    expect((await s.open(ev.id)).map((v) => v.job.kind)).toEqual(["ONE_OFF"]);
    await setJobClosed(s.owner, once.jobId!, true);
    expect((await s.open(ev.id)).map((v) => v.job.kind)).toEqual(["SNOW_PLAN"]);
  });

  it("cancelling the stop itself does the same", async () => {
    const s = await setup();
    const { ev } = await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("One-time visit");
    await s.book("Every snowfall");
    const [stop] = await s.open(ev.id);
    await transitionVisit(s.owner, stop.id, "CANCELLED");
    expect((await s.open(ev.id)).map((v) => v.job.kind)).toEqual(["SNOW_PLAN"]);
  });

  it("a storm past a day counts the one-time shovel's clearing as the plan's: the plan gets the next day's visit", async () => {
    const s = await setup(), now = new Date();
    const snowLog = Array.from({ length: 30 }, (_, i) => ({ t: new Date(now.getTime() - (30 - i) * H).toISOString(), h: 1, cm: 4 / 24 }));
    const ev = await db.snowEvent.create({ data: { businessId: s.bid, seasonId: s.season.id, number: 1, name: "Big storm", status: "ACTIVE", measuredCm: 12, activatedAt: new Date(now.getTime() - 30 * H), snowLog } });
    const plan = await s.plan();
    const once = await db.job.create({ data: { businessId: s.bid, number: 1000 + n++, clientId: plan.clientId, propertyId: plan.propertyId, kind: "ONE_OFF", title: "Snow shovelling", billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT" } });
    await db.visit.create({ data: { businessId: s.bid, jobId: once.id, propertyId: plan.propertyId, snowEventId: ev.id, scheduledDate: toDbDate(today), source: "BOOKING", state: "COMPLETED", completedAt: new Date(now.getTime() - 25 * H) } });
    await addStormDays(now, []);
    await addStormDays(now, []); // the next hour's run adds nothing more
    expect(await db.visit.findMany({ where: { jobId: plan.id }, select: { state: true, depthCm: true, pushNumber: true } })).toEqual([{ state: "SCHEDULED", depthCm: 4, pushNumber: 2 }]);
  });
});

describe("L1: a done visit reopened and done again", () => {
  it("isn't billed for cars the client added to the plan since", async () => {
    const s = await setup(), visit = await s.storm(), job = await s.plan();
    const v = await visit(job);
    await transitionVisit(s.owner, v.id, "COMPLETED");
    expect(await sum(v.id)).toBe(3000);
    await updatePlan({ businessId: s.bid, clientId: job.clientId }, job.id, { clearCars: 2 });
    await transitionVisit(s.owner, v.id, "SCHEDULED");
    await transitionVisit(s.owner, v.id, "COMPLETED");
    expect(await sum(v.id)).toBe(3000);
  });
});

describe("L2: a Done tapped before a cancellation", () => {
  it("the storm was cancelled since: refused, and the owner is told once", async () => {
    const s = await setup(), visit = await s.storm(), v = await visit(await s.plan());
    await cancelStorm(s.owner, v.snowEventId!);
    me.current = s.crew;
    const r = await send({ visitId: v.id, to: "COMPLETED", iceMeltApplied: false, agoMs: 20 * MIN });
    expect(r.status).toBe(409);
    await send({ visitId: v.id, to: "COMPLETED", iceMeltApplied: false, agoMs: 21 * MIN });
    const notes = await s.notices();
    expect(notes).toHaveLength(1);
    expect(JSON.stringify(notes[0].props)).toMatch(/done before it was cancelled/);
    expect(await s.billed()).toBe(0);
  });

  it("the owner cancelled the visit since: the same; one tapped after the cancellation tells nobody", async () => {
    const s = await setup(), visit = await s.storm(), job = await s.plan();
    const [v, other] = [await visit(job), await visit(job, { pushNumber: 2 })];
    await deleteVisit(s.owner, v.id);
    await deleteVisit(s.owner, other.id);
    me.current = s.crew;
    expect((await send({ visitId: v.id, to: "COMPLETED", iceMeltApplied: false, agoMs: 20 * MIN })).status).toBe(409);
    expect((await send({ visitId: other.id, to: "COMPLETED", iceMeltApplied: false })).status).toBe(409);
    expect(await s.notices()).toHaveLength(1);
  });
});

describe("L3: a Done tapped before the plan was paused and then ended", () => {
  it("is saved and billed, as the work was done, and the owner is told the job is closed", async () => {
    const s = await setup(), visit = await s.storm(), job = await s.plan();
    const v = await visit(job);
    await setPlanPaused(s.owner, job.id, true);
    await setJobClosed(s.owner, job.id, true);
    me.current = s.crew;
    const r = await send({ visitId: v.id, to: "COMPLETED", iceMeltApplied: false, agoMs: 20 * MIN });
    expect(await r.json()).toEqual({ ok: true, state: "COMPLETED" });
    expect(await sum(v.id)).toBe(3000);
    const notes = await s.notices();
    expect(notes).toHaveLength(1);
    expect(JSON.stringify(notes[0].props)).toMatch(/done before its job was closed/);
    expect((await db.job.findUniqueOrThrow({ where: { id: job.id } })).closedAt).not.toBeNull();
  });
});

describe("L4: a checklist form saved from a page opened a while ago", () => {
  const form = (rows: [id: string, type: string, was: string, now: string | null][]) => {
    const f = new FormData();
    for (const [id, type, was, now] of rows) { f.append("itemId", id); f.set(`t_${id}`, type); f.set(`w_${id}`, was); if (now !== null) f.set(`a_${id}`, now); }
    return f;
  };
  it("sends only what was changed on it", () => {
    expect(formAnswers(form([["a", "CHECKBOX", "", null], ["b", "CHECKBOX", "", "on"], ["c", "TEXT", "x", "x"], ["d", "TEXT", "x", "y"], ["e", "NUMBER", "2", ""], ["f", "YESNO", "yes", "no"], ["g", "CHECKBOX", "on", null]])))
      .toEqual({ b: true, d: "y", e: null, f: "no", g: false });
  });
  it("so it doesn't undo an answer the phone saved since the page was opened", async () => {
    const s = await setup(), at = await s.place();
    const tpl = await db.checklistTemplate.create({ data: { businessId: s.bid, name: "Walk", items: ["a", "b"].map((id) => ({ id, label: id, type: "CHECKBOX", required: true })) } });
    const job = await db.job.create({ data: { businessId: s.bid, number: 1, ...at, kind: "ONE_OFF", title: "Walk", billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT", checklistTemplateId: tpl.id } });
    const v = await db.visit.create({ data: { businessId: s.bid, jobId: job.id, propertyId: at.propertyId, scheduledDate: toDbDate(today) } });
    await saveAnswers(s.owner, v.id, { a: true }); // the phone, after the page below was opened with nothing ticked
    await saveAnswers(s.owner, v.id, formAnswers(form([["a", "CHECKBOX", "", null], ["b", "CHECKBOX", "", "on"]])));
    expect((await db.visitChecklist.findUniqueOrThrow({ where: { visitId: v.id } })).answers).toEqual({ a: true, b: true });
  });
});

describe("L5: the same booking sent again", () => {
  it("is a new booking when the first one's job has been closed", async () => {
    const s = await setup();
    const first = await createBooking(booking(s.email, "One-time visit"), s.meta);
    await setJobClosed(s.owner, first.jobId!, true);
    const again = await createBooking(booking(s.email, "One-time visit"), s.meta);
    expect(again.jobId).not.toBe(first.jobId);
    expect(await db.visit.count({ where: { jobId: again.jobId!, state: "SCHEDULED" } })).toBe(1);
  });
  it("is a new request when the payment method or the phone number was corrected", async () => {
    const s = await setup(), raw = (phone: string) => ({ ...s.meta, raw: { phone } });
    const first = await createBooking({ ...booking(s.email, "One-time visit"), phone: "403-555-0100" }, raw("403-555-0100"));
    expect((await createBooking({ ...booking(s.email, "One-time visit"), phone: "403-555-0100" }, raw("403-555-0100"))).requestId).toBe(first.requestId);
    const paid = await createBooking({ ...booking(s.email, "One-time visit"), phone: "403-555-0100", payment: "e-Transfer" }, raw("403-555-0100"));
    expect(paid.requestId).not.toBe(first.requestId);
    const phoned = await createBooking({ ...booking(s.email, "One-time visit"), phone: "403-555-0199" }, raw("403-555-0199"));
    expect([first.requestId, paid.requestId]).not.toContain(phoned.requestId);
  });
});
