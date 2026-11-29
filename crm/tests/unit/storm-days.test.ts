import { describe, expect, it } from "vitest";
import { dueDepth, mergeLog, snowBetween, type DayVisit, type SnowHour } from "@/server/snow/days";

const T0 = Date.parse("2026-12-01T12:00:00Z"), H = 3_600_000;
const at = (h: number) => new Date(T0 + h * H);
const hours = (from: number, to: number, cm: number): SnowHour[] => Array.from({ length: to - from }, (_, i) => ({ t: at(from + i).toISOString(), h: 1, cm }));
const done = (h: number, n = 1): DayVisit => ({ pushNumber: n, state: "COMPLETED", completedAt: at(h), skippedAt: null, skipReason: null });
const skipped = (h: number, skipReason: string, n = 1): DayVisit => ({ pushNumber: n, state: "SKIPPED", completedAt: null, skippedAt: at(h), skipReason });
const due = (v: DayVisit[], log: SnowHour[], h: number, trigger = 2, until = h) => dueDepth(v, log, { activatedAt: at(0), until: at(until) }, at(h), trigger);

describe("the snow log", () => {
  it("keeps what each past hour was forecast, takes the newest for the rest, and never counts an hour twice", () => {
    const p = (h: number, mm: number, len = 1, s = "snow") => ({ t: at(h).toISOString(), h: len, s, p: mm, a: -5 });
    const one = mergeLog([], [p(0, 1), p(1, 1), p(2, 2, 6)], at(0));
    const two = mergeLog(one, [p(5, 2), p(6, 4, 1, "rain")], at(5));
    expect(snowBetween(two, T0, T0 + 2 * H)).toBeCloseTo(3); // 2 mm at 15:1
    expect(snowBetween(two, T0 + 2 * H, T0 + 5 * H)).toBeCloseTo(1.5); // half of the six hours; the rest was replaced
    expect(snowBetween(two, T0 + 5 * H, T0 + 8 * H)).toBeCloseTo(3); // rain is no snow
    expect(mergeLog(two, [], at(6))).toEqual(two); // the forecast was down
  });
});

describe("another day of snow", () => {
  it("is due 24 hours after the last clearing, with the trigger depth of new snow", () => {
    const log = hours(0, 60, 0.125); // 3 cm a day
    expect(due([done(2)], log, 25.9)).toBeNull();
    expect(due([done(2)], log, 26)).toBe(3);
    expect(due([done(2)], log, 26, 4)).toBeNull(); // not enough for this plan yet...
    expect(due([done(2)], log, 34, 4)).toBe(4); // ...the snow since it was last cleared adds up
    expect(due([done(2), done(26, 2)], log, 50)).toBe(3); // and again the day after
  });
  it("just short of the trigger is short of it", () => {
    expect(due([done(2)], hours(0, 60, 1.95 / 24), 26)).toBeNull();
    expect(due([done(2)], hours(0, 60, 2 / 24), 26)).toBe(2);
  });
  it("snow that stopped is counted to when it stopped", () => {
    const log = hours(0, 60, 0.125);
    expect(due([done(2)], log, 26, 2, 20)).toBe(2);
    expect(due([done(2)], log, 26, 2, 10)).toBeNull();
  });
  it("a visit still to do, or a client who said no, gets no second one", () => {
    const log = hours(0, 60, 0.5);
    expect(due([], log, 30)).toBeNull();
    expect(due([{ ...done(2), state: "SCHEDULED", completedAt: null }], log, 30)).toBeNull();
    expect(due([done(1), skipped(2, "CLIENT_CANCELLED", 2)], log, 30)).toBeNull();
    expect(due([done(1), { ...done(0, 2), state: "CANCELLED", completedAt: null }], log, 30)).toBeNull();
  });
  it("a blocked driveway is tried again the next day", () => {
    expect(due([skipped(2, "BLOCKED_BY_CAR")], hours(0, 60, 0.125), 26)).toBe(3);
  });
  it("a day without snow ends the storm, even if nobody finished it; a 0 cm trigger still needs snow", () => {
    expect(due([done(2)], hours(40, 60, 1), 55)).toBeNull();
    expect(due([done(2)], [], 30, 0)).toBeNull();
    expect(due([done(2)], hours(0, 60, 0.04), 26, 0)).toBe(0);
  });
});
