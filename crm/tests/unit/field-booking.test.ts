import { describe, expect, it } from "vitest";
import { freeInWindow, openTimes, slotText, whoIsFree } from "@/server/booking/slots";
import { splitRoute } from "@/server/runner";
import { windowOf, WINDOWS } from "@/server/windows";
const win = (k: string) => windowOf(WINDOWS, k)!;

describe("splitRoute", () => {
  const stops = (spec: string) => [...spec].map((c, i) => ({ id: `v${i}`, community: c }));
  it("keeps communities together and balances", () => {
    const m = splitRoute(stops("aaabbbcccddd"), ["x", "y"]);
    expect([...m.values()]).toEqual(["x", "x", "x", "x", "x", "x", "y", "y", "y", "y", "y", "y"]);
  });
  it("splits a single huge community", () => {
    const m = splitRoute(stops("aaaaaaaaaa"), ["x", "y"]);
    expect([...m.values()].filter((u) => u === "x")).toHaveLength(5);
  });
  it("assigns everything to one person and handles no people", () => {
    expect(new Set(splitRoute(stops("abc"), ["x"]).values())).toEqual(new Set(["x"]));
    expect(splitRoute(stops("abc"), []).size).toBe(0);
  });
  it("assigns every stop", () => {
    expect(splitRoute(stops("aabbbbbbcdde"), ["x", "y", "z"]).size).toBe(12);
  });
});

describe("booking slots", () => {
  const MON = "2026-12-07";
  const hours = { "1": ["09:00", "12:00"] as [string, string] };
  const av = (busy: { userIds: string[]; start: number; end: number }[] = [], timeOff: { userId: string | null; startDate: string; endDate: string }[] = []) => ({
    people: [{ id: "a", hours }, { id: "b", hours }], timeOff,
    busy: busy.map((b, i) => ({ id: `t${i}`, date: MON, label: "x", ...b })),
  });
  it("lists hourly times inside working hours, nothing on days off", () => {
    expect(openTimes(av(), MON, 2)).toEqual([{ date: MON, windows: ["early", "midday"], times: [540, 600, 660].map((start) => ({ start, label: expect.any(String) })) }]);
  });
  it("a time stays open while anyone is free", () => {
    const r = openTimes(av([{ userIds: ["a"], start: 540, end: 600 }]), MON, 1);
    expect(r[0].times.map((t) => t.start)).toEqual([540, 600, 660]);
    expect(whoIsFree(av([{ userIds: ["a"], start: 540, end: 600 }]), MON, 540)).toBe("b");
  });
  it("unassigned items and closures block everyone", () => {
    expect(whoIsFree(av([{ userIds: [], start: 540, end: 600 }]), MON, 540)).toBeNull();
    expect(openTimes(av([], [{ userId: null, startDate: MON, endDate: MON }]), MON, 1)).toEqual([]);
  });
  it("rejects times outside hours", () => {
    expect(whoIsFree(av(), MON, 690)).toBeNull();
    expect(whoIsFree(av(), MON, 480)).toBeNull();
  });
  it("windows: first free person and time inside the window", () => {
    expect(freeInWindow(av(), MON, win("early"))).toEqual({ userId: "a", start: 540 });
    expect(freeInWindow(av([{ userIds: ["a"], start: 540, end: 720 }]), MON, win("midday"))).toEqual({ userId: "b", start: 600 });
    expect(freeInWindow(av(), MON, win("evening"))).toBeNull();
    expect(freeInWindow(av([{ userIds: [], start: 540, end: 720 }]), MON, win("early"))).toBeNull();
  });
  it("tells the client the window, not the planned time", () => {
    expect(slotText({ date: MON, start: 540, window: { label: "Early", hint: "6–11 am" } })).toBe("Monday, December 7, Early (6–11 am)");
    expect(slotText({ date: MON, start: 540, window: null })).toBe("Monday, December 7 at 9:00 a.m.");
  });
});

import { estimate, sizeFromCars, validate } from "@/server/booking/validate";
import { addOns, currentCharge, snowCharge } from "@/server/ops/drive-size";
import { sizeNote } from "@/server/runner";

describe("driveway size", () => {
  const prices = { once: { STANDARD: 3500, LARGE: 5000 }, push: { STANDARD: 3000, LARGE: 4500 }, walk: 1000 };
  it("prices by size and plan; oversized is a quote", () => {
    expect(snowCharge(prices, false, "STANDARD", false)).toEqual({ base: 3500, walk: 0 });
    expect(snowCharge(prices, true, "LARGE", true)).toEqual({ base: 4500, walk: 1000 });
    expect(snowCharge(prices, true, "OVERSIZED", true)).toBeNull();
  });
  it("estimate shown to the client matches", () => {
    const b = { services: ["Snow shovelling"], plan: "Every snowfall", icemelt: true };
    expect(estimate(b)).toBe("$35 / snowfall");
    expect(estimate({ ...b, size: "Large", extraWalk: true })).toBe("$60 / snowfall");
    expect(estimate({ ...b, plan: "One-time visit", icemelt: false, size: "Large" })).toBe("$50");
    expect(estimate({ ...b, size: "Oversized" })).toBe("Quote");
  });
  it("cars that fit become a size", () => {
    expect([1, "2", 3, 5, 0, "", undefined, "lots"].map(sizeFromCars)).toEqual(["Standard", "Standard", "Large", "Large", "", "", "", ""]);
  });
  it("validate: missing size = standard; bad size rejected; walk dropped for oversized", () => {
    const base = { name: "A B", email: "a@b.co", address: "1 Main St", payment: "Cash", plan: "One-time visit", services: ["Snow shovelling"] };
    expect(validate(base, "2026-12-01", ["Snow shovelling", "Window cleaning"]).size).toBe("Standard");
    expect(() => validate({ ...base, size: "Huge" }, "2026-12-01", ["Snow shovelling", "Window cleaning"])).toThrow();
    expect(validate({ ...base, size: "Oversized", extraWalk: true }, "2026-12-01", ["Snow shovelling", "Window cleaning"])).toMatchObject({ extraWalk: false, estimate: "Quote" });
    expect(validate({ ...base, services: ["Window cleaning"], size: "Large" }, "2026-12-01", ["Snow shovelling", "Window cleaning"]).size).toBe("");
  });
  it("reads the current charge off job lines", () => {
    expect(currentCharge([{ name: "Snow shovelling (one-time)", unitPriceCents: 3500 }, { name: "Ice melt", unitPriceCents: 500 }, { name: "Extra sidewalk (corner lot / long walk)", unitPriceCents: 1000 }])).toEqual({ base: 3500, walk: 1000 });
  });
  it("adds what the visit charges besides the driveway, the same for a plan and a one-time visit", () => {
    const job = { billingType: "PER_VISIT" as const, snowBillingMode: "PER_PUSH" as const, pricePerPushCents: 3000, addonsIncluded: false };
    const line = (name: string, unitPriceCents: number, quantity = 1) => ({ name, unitPriceCents, quantity });
    const own = [line("Extra sidewalk (corner lot / long walk)", 1000), line("Clean off cars", 1000, 2), line("Ice melt", 500)];
    // A plan's ice melt is its own switch at the price book's price; the line booking left is never added as well.
    expect(addOns({ ...job, kind: "SNOW_PLAN", iceMelt: true, lineItems: [line("Snow shovelling, every snowfall (per push)", 3000), ...own] }, 500)).toEqual({ cents: 2500, words: "ice melt and 2 cars cleaned off" });
    expect(addOns({ ...job, kind: "SNOW_PLAN", iceMelt: false, lineItems: own }, 500)).toEqual({ cents: 2000, words: "2 cars cleaned off" });
    expect(addOns({ ...job, kind: "ONE_OFF", iceMelt: false, lineItems: [line("Snow shovelling (one-time)", 3500), line("Clean off cars", 1000), line("Ice melt", 500), line("Back steps", 700)] }, 900)).toEqual({ cents: 2200, words: "1 car cleaned off, ice melt and Back steps" });
    expect(addOns({ ...job, kind: "ONE_OFF", iceMelt: false, lineItems: [line("Snow shovelling (one-time)", 3500)] }, 500)).toEqual({ cents: 0, words: "" });
  });
  it("warns the crew only on unchecked snow stops", () => {
    expect(sizeNote(true, { sizeCheckedAt: null, driveSize: "LARGE" })).toMatch(/booked as large.*Clear the booked size/);
    expect(sizeNote(true, { sizeCheckedAt: new Date(), driveSize: "LARGE" })).toBeNull();
    expect(sizeNote(false, { sizeCheckedAt: null, driveSize: null })).toBeNull();
  });
});

import { automationReport, verdict } from "@/server/health";

describe("health verdict", () => {
  const ok = { dbOk: true, cronEnabled: true, lastTickMs: 30_000, upMs: 3_600_000, emailStuck: 0, emailFailed: 0, smsFailed: 0 };
  it("up when the database answers and the scheduler ticked recently", () => {
    expect(verdict(ok)).toEqual({ up: true, checks: { db: true, scheduler: true, emails: true, texts: true } });
  });
  it("down when the database or scheduler is out; fresh boots get a grace period", () => {
    expect(verdict({ ...ok, dbOk: false }).up).toBe(false);
    expect(verdict({ ...ok, lastTickMs: 6 * 60_000 }).up).toBe(false);
    expect(verdict({ ...ok, lastTickMs: null, upMs: 60_000 }).up).toBe(true);
    expect(verdict({ ...ok, lastTickMs: null, cronEnabled: false }).up).toBe(true);
  });
  it("mail and text trouble is flagged but isn't 'down'; one bad address doesn't alert", () => {
    expect(verdict({ ...ok, emailStuck: 1 })).toMatchObject({ up: true, checks: { emails: false } });
    expect(verdict({ ...ok, emailFailed: 1 }).checks.emails).toBe(true);
    expect(verdict({ ...ok, smsFailed: 3 }).checks.texts).toBe(false);
  });
  it("reports each automation's last good run, and flags one whose latest run failed", () => {
    const now = Date.UTC(2026, 10, 28, 12), ago = (min: number) => new Date(now - min * 60_000);
    const r = automationReport([
      { name: "autoPay", lastOkAt: ago(90), lastFailAt: ago(30) }, // worked, then failed
      { name: "invoiceReminders", lastOkAt: ago(30), lastFailAt: ago(90) }, // failed, then recovered
      { name: "quoteFollowUps", lastOkAt: null, lastFailAt: ago(5) }, // never worked
      { name: "visitReminders", lastOkAt: ago(600), lastFailAt: null }, // overnight: old but not failing
    ], now);
    expect(r.automations).toEqual({
      autoPay: { lastGoodMinutesAgo: 90, failing: true }, invoiceReminders: { lastGoodMinutesAgo: 30, failing: false },
      quoteFollowUps: { lastGoodMinutesAgo: null, failing: true }, visitReminders: { lastGoodMinutesAgo: 600, failing: false },
    });
    expect(r.allGood).toBe(false);
    expect(automationReport([], now)).toEqual({ automations: {}, allGood: true });
  });
});
