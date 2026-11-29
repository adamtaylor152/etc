import { describe, expect, it } from "vitest";
import { encouragement, median, MIN_STOPS, paceOf, targetMinutes } from "@/server/ops/pace";
import { parseSettings } from "@/server/settings";
import { usualKey } from "@/server/ops/visit-times";

const none = parseSettings({});
const goals = parseSettings({ goalSnowStandardMin: 10, goalSnowLargeMin: 16, goalSnowOversizedMin: 25, goalOtherMin: 45, serviceMinutes: 12 });

describe("targetMinutes", () => {
  const usual = new Map([[usualKey("p1", true), 14], [usualKey("p1", false), 50]]);
  it("is the property's own usual time when it has one, by kind of work", () => {
    expect(targetMinutes({ propertyId: "p1", snow: true, driveSize: "STANDARD" }, usual, goals)).toEqual({ minutes: 14, from: "usual" });
    expect(targetMinutes({ propertyId: "p1", snow: false, driveSize: "STANDARD" }, usual, goals)).toEqual({ minutes: 50, from: "usual" });
  });
  it("else the goal for its driveway size or for other work", () => {
    expect(targetMinutes({ propertyId: "p2", snow: true, driveSize: "STANDARD" }, usual, goals)).toEqual({ minutes: 10, from: "goal" });
    expect(targetMinutes({ propertyId: "p2", snow: true, driveSize: "LARGE" }, usual, goals).minutes).toBe(16);
    expect(targetMinutes({ propertyId: "p2", snow: true, driveSize: "OVERSIZED" }, usual, goals).minutes).toBe(25);
    expect(targetMinutes({ propertyId: "p2", snow: false, driveSize: null }, usual, goals)).toEqual({ minutes: 45, from: "goal" });
  });
  it("else the settings' minutes at a stop: no goal set, no driveway size, or a return visit", () => {
    expect(targetMinutes({ propertyId: "p2", snow: true, driveSize: "LARGE" }, usual, none)).toEqual({ minutes: 12, from: "default" });
    expect(targetMinutes({ propertyId: "p2", snow: true, driveSize: null }, usual, goals)).toEqual({ minutes: 12, from: "default" });
    expect(targetMinutes({ propertyId: "p1", snow: true, driveSize: "STANDARD", isReturn: true }, usual, goals)).toEqual({ minutes: 12, from: "default" });
  });
  it("goals are whole minutes from 1 to 240, or unset", () => {
    expect(none.goalSnowStandardMin).toBeNull();
    expect(() => parseSettings({ goalSnowStandardMin: 0 })).toThrow();
    expect(() => parseSettings({ goalWithinUsualPct: 101 })).toThrow();
  });
});

describe("paceOf", () => {
  it("says nothing but the count under the threshold", () => {
    expect(paceOf(Array.from({ length: MIN_STOPS - 1 }, () => ({ minutes: 60, usual: 10 })))).toEqual({ n: MIN_STOPS - 1, enough: false, median: null, withUsual: 0, overUsual: null, withinPct: null });
  });
  it("median minutes, typical minutes over the usual, and the share within it (2 minutes of grace)", () => {
    const stops = [{ minutes: 10, usual: 10 }, { minutes: 12, usual: 10 }, { minutes: 13, usual: 10 }, { minutes: 30, usual: 28 }, { minutes: 9, usual: 12 }, { minutes: 40, usual: null }];
    expect(paceOf(stops)).toEqual({ n: 6, enough: true, median: 13, withUsual: 5, overUsual: 2, withinPct: 80 });
  });
  it("leaves the usual-time figures out when too few stops have a usual time", () => {
    expect(paceOf([{ minutes: 10, usual: 10 }, ...Array.from({ length: 5 }, () => ({ minutes: 20, usual: null }))])).toMatchObject({ n: 6, median: 20, withUsual: 1, overUsual: null, withinPct: null });
  });
  it("median of an even count is the rounded middle", () => { expect([median([]), median([4]), median([1, 2, 4, 9]), median([3, 1])]).toEqual([null, 4, 3, 2]); });
});

describe("encouragement (the crew's own page)", () => {
  const week = (minutes: number, n = 6) => Array.from({ length: n }, () => ({ minutes, target: 12 }));
  it("gives no numbers on a handful of stops", () => {
    expect(encouragement([])).toMatchObject({ stops: 0, typical: null });
    expect(encouragement(week(30, 2))).toMatchObject({ stops: 2, typical: null, target: null, words: "After 5 timed stops your typical time shows up here. Tap Arrived and Done on each one." });
  });
  it("is kind either way, and never about money or other people", () => {
    expect(encouragement(week(9)).words).toMatch(/3 minutes quicker/);
    expect(encouragement(week(12)).words).toMatch(/Right on the usual time/);
    expect(encouragement(week(14)).words).toMatch(/Right around/);
    const slow = encouragement(week(20));
    expect(slow).toMatchObject({ stops: 6, typical: 20, target: 12 });
    expect(slow.words).toMatch(/8 minutes over/);
    for (const m of [9, 12, 14, 20]) expect(JSON.stringify(encouragement(week(m)))).not.toMatch(/\$|cents|price|cost|rank|slow|behind|team/i);
  });
});
