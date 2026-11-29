// The read-back before a phone booking, a plan taking the place of a one-time shovel that was waiting for snow, and changing
// or cancelling by phone. Each test has its own business, so nothing leaks.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addDays, todayLocal } from "@/server/dates";
import { db } from "@/server/db";
import { notAllowed } from "@/server/ops/call-settings";
import { callStart, tools } from "@/server/ops/voice";
import { booked } from "./phone-book";

vi.mock("@/server/forecast", async (orig) => ({ ...(await orig<typeof import("@/server/forecast")>()), forecast: async () => [] }));

let n = 0;
const uid = () => `${Date.now().toString(36)}${n++}${Math.random().toString(36).slice(2, 6)}`;
const number = () => `+1587${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`;
/** A business that sells snow shovelling with ice melt and extra sidewalk. */
async function business() {
  const { id: businessId } = await db.business.create({ data: { slug: `t-${uid()}`, name: "Test" } });
  await db.service.createMany({ data: [
    { businessId, key: "ice_melt", name: "Ice melt", category: "ADDON", isAddon: true, unitPriceCents: 500, pricingMode: "FIXED" },
    { businessId, key: "extra_walk", name: "Extra sidewalk (corner lot / long walk)", category: "ADDON", isAddon: true, unitPriceCents: 1000, pricingMode: "FIXED" },
    { businessId, key: "snow_once", name: "Snow shovelling", category: "SNOW", unitPriceCents: 3500, pricingMode: "FIXED", active: true, bookable: true },
  ] });
  return businessId;
}
const once = { name: "Sam Roe", services: ["Snow shovelling"], payment: "Cash", plan: "One-time visit", address: "5 Elm St SW", cars: 2 };
const notices = async (businessId: string) => (await db.emailMessage.findMany({ where: { businessId, template: "owner.notice" } })).map((m) => (m.props as { title: string }).title);

beforeEach(() => { vi.stubEnv("OWNER_EMAILS", "owner@example.com"); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("booking by phone", () => {
  it("reads it back first, and books only the same details once they're confirmed", async () => {
    const bid = await business(), from = number(), a = { ...once, corner_lot: true, icemelt: true, clear_cars: 0 };
    expect((await tools.book(bid, from, { ...a, corner_lot: undefined })).error).toMatch(/corner_lot/); // an answer left out is asked for, not taken as no
    // Confirmed on the very first call: still only read back.
    const first = await tools.book(bid, from, { ...a, confirmed: true });
    expect(first).toMatchObject({ booked: false, read_back: expect.stringContaining("with extra sidewalk, with ice melt, no cars cleaned off") });
    expect(first.read_back).toContain("The estimate is $50.");
    expect(await tools.book(bid, from, { ...a, icemelt: false, confirmed: true })).toMatchObject({ booked: false, read_back: expect.stringContaining("no ice melt") }); // a change is read back again
    expect(await tools.book(bid, from, a)).toMatchObject({ booked: false }); // the same details without a yes (a retried webhook)
    expect(await db.request.count({ where: { businessId: bid } })).toBe(0);
    expect(await tools.book(bid, from, { ...a, confirmed: true })).toMatchObject({ ok: true, estimate: "$50" });
    expect(await db.request.count({ where: { businessId: bid } })).toBe(1);
  });

  it("texts the booking to the phone they called from", async () => {
    const bid = await business(), from = number();
    expect(await booked(bid, from, once, "v3:call-1")).toMatchObject({ ok: true, confirmation: "Texted to the number they're calling from." });
    expect(await db.emailMessage.findMany({ where: { businessId: bid, template: "sms.booking_confirmed" } })).toMatchObject([{ to: from }]);
  });

  it("a plan takes the place of a one-time shovel waiting for snow there; one booked for a day stays", async () => {
    const bid = await business(), from = number(), day = addDays(todayLocal(), 2);
    await booked(bid, from, once);
    await booked(bid, from, { ...once, date: day });
    const plan = await booked(bid, from, { ...once, plan: "Every snowfall" });
    expect(plan).toMatchObject({ ok: true, note: expect.stringContaining("cancelled") });
    const jobs = await db.job.findMany({ where: { businessId: bid }, include: { visits: true }, orderBy: { number: "asc" } });
    expect(jobs.map((j) => [j.kind, !!j.closedAt, j.visits.map((v) => v.state)])).toEqual([["ONE_OFF", true, ["CANCELLED"]], ["ONE_OFF", false, ["SCHEDULED"]], ["SNOW_PLAN", false, []]]);
    expect(jobs[0].closeReason).toMatch(/every-snowfall plan/);
    expect((await callStart(bid, from)).account).toContain(`Next visit: Snow shovelling at five Elm Street Southwest`);
  });
});

describe("changing things by phone", () => {
  it("pauses, restarts, changes the trigger and cancels a plan, and tells the owner", async () => {
    const bid = await business(), from = number();
    await booked(bid, from, { ...once, plan: "Every snowfall" });
    const plan = () => db.job.findFirstOrThrow({ where: { businessId: bid, kind: "SNOW_PLAN" } });
    expect(await tools.change_plan(bid, number(), { action: "pause" })).toHaveProperty("error"); // not their plan
    expect(await tools.change_plan(bid, from, { action: "pause" })).toMatchObject({ ok: true, now: expect.stringContaining("Paused") });
    expect((await plan()).planPausedAt).not.toBeNull();
    expect(await tools.change_plan(bid, from, { action: "pause" })).toMatchObject({ ok: true, say: expect.stringContaining("already") });
    expect(await tools.change_plan(bid, from, { action: "resume" })).toMatchObject({ ok: true });
    expect((await plan()).planPausedAt).toBeNull();
    expect(await tools.change_plan(bid, from, { action: "trigger", trigger_cm: 99 })).toHaveProperty("error");
    expect(await tools.change_plan(bid, from, { action: "trigger", trigger_cm: 1 })).toMatchObject({ ok: true, now: expect.stringContaining("more visits") });
    expect((await plan()).triggerCm).toBe(1);
    expect(await tools.change_plan(bid, from, { action: "cancel" })).toMatchObject({ ok: true, now: expect.stringContaining("Cancelled") });
    expect((await plan()).closedAt).not.toBeNull();
    expect((await tools.change_plan(bid, from, { action: "pause" })).error).toMatch(/No every-snowfall plan/);
    expect(await notices(bid)).toEqual(expect.arrayContaining(["Sam Roe paused their snow plan", "Sam Roe restarted their snow plan", "Sam Roe set their plan to come at 1 cm", "Sam Roe cancelled their snow plan"]));
    expect(notAllowed({ aiOff: ["change"] }, "change_plan")).toHaveProperty("error"); // Settings › Phone assistant can turn it off
    expect(notAllowed({ aiOff: [] }, "cancel_visit")).toBeNull();
  });

  it("cancels one upcoming visit of the caller's own and closes its one-time job", async () => {
    const bid = await business(), from = number();
    await booked(bid, from, once);
    const { visits } = await tools.my_account(bid, from, {}) as { visits: { visit_id: string }[] };
    const other = number();
    await booked(bid, other, { ...once, name: "Ann Other", address: "9 Oak Dr SW" });
    expect(await tools.cancel_visit(bid, other, { visit_id: visits[0].visit_id })).toHaveProperty("error"); // someone else's
    expect(await tools.cancel_visit(bid, from, { visit_id: visits[0].visit_id })).toMatchObject({ ok: true, charge: "none" });
    const v = await db.visit.findUniqueOrThrow({ where: { id: visits[0].visit_id }, include: { job: true } });
    expect([v.state, !!v.job.closedAt]).toEqual(["CANCELLED", true]);
    expect(await tools.cancel_visit(bid, from, { visit_id: visits[0].visit_id })).toHaveProperty("error"); // once
    expect(await notices(bid)).toContain("Sam Roe cancelled a visit");
  });

  it("a message says who to call and when, and a hidden number has to give one", async () => {
    const bid = await business();
    expect((await tools.request_callback(bid, "no caller ID", { reason: "Fence" })).error).toMatch(/number/);
    expect(await tools.request_callback(bid, "no caller ID", { reason: "Fence", name: "Priya Shah", number: "403-555-0142", best_time: "after 5" })).toMatchObject({ ok: true });
    expect(await db.task.findFirstOrThrow({ where: { businessId: bid } })).toMatchObject({ title: "Call back Priya Shah", instructions: "Phone assistant, no caller ID: Fence Call them on +14035550142. Best time: after 5." });
    expect((await callStart(bid, number())).account).toBe("none: not a number on file");
  });
});
