import { describe, expect, it } from "vitest";
import { fromLocalInput } from "@/server/dates";
import { arrivalWords, WINDOWS } from "@/server/windows";

const at = (from: string, to: string | null, anytime = false) => ({ startAt: fromLocalInput(`2026-12-03T${from}`), endAt: to ? fromLocalInput(`2026-12-03T${to}`) : null, anytime });

describe("arrivalWords: what a client is told after the day", () => {
  it("a visit booked into a window shows the window, not its first minute", () => {
    expect(arrivalWords(at("06:00", "11:00"), WINDOWS)).toBe(", Early (6–11 a.m.)");
    expect(arrivalWords(at("10:00", "17:00"), WINDOWS)).toBe(", Mid-day (10 a.m.–5 p.m.)");
  });
  it("an exact time stays exact, and any time says nothing", () => {
    expect(arrivalWords(at("10:00", "11:00"), WINDOWS)).toBe(" at 10:00 a.m.");
    expect(arrivalWords(at("06:00", null), WINDOWS)).toBe(" at 6:00 a.m.");
    expect(arrivalWords(at("06:00", "11:00", true), WINDOWS)).toBe("");
    expect(arrivalWords({ startAt: null, endAt: null, anytime: false }, WINDOWS)).toBe("");
  });
});
