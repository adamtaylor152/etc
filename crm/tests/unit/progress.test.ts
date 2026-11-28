import { describe, expect, it } from "vitest";
import { depthWords, visitProgress } from "@/server/progress";

const visits = (...s: ("SCHEDULED" | "EN_ROUTE" | "IN_PROGRESS" | "COMPLETED" | "SKIPPED" | "CANCELLED")[]) => s.map((state) => ({ state }));

describe("visitProgress", () => {
  it("counts a skipped visit as skipped, not done, and leaves cancelled ones out", () => {
    expect(visitProgress(visits("COMPLETED", "COMPLETED", "SKIPPED", "CANCELLED"))).toEqual({ done: 2, skipped: 1, open: 0, total: 3, pct: 67 });
    expect(visitProgress(visits("SCHEDULED", "EN_ROUTE", "IN_PROGRESS", "COMPLETED"))).toMatchObject({ done: 1, open: 3, total: 4, pct: 25 });
    expect(visitProgress([])).toMatchObject({ total: 0, pct: 0 });
  });
  it("says the depth in words when nobody measured it", () => {
    expect(depthWords({ measuredCm: null, forecastCm: null })).toBe("Depth not measured");
    expect(depthWords({ measuredCm: null, forecastCm: 6 })).toBe("6 cm");
    expect(depthWords({ measuredCm: 0, forecastCm: 6 })).toBe("0 cm");
  });
});
