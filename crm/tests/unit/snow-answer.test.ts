import { describe, expect, it } from "vitest";
import type { Period } from "@/server/forecast";
import { planWords, sayCm, snowWeek, snowWords } from "@/server/ops/snow-answer";

// 2026-11-28 is a Saturday. Alberta Time is UTC-6; 1 mm of water is 1.5 cm of snow here.
const today = "2026-11-28";
const p = (t: string, mm: number, h = 6, s = "snow"): Period => ({ t, h, s, p: mm, a: -5 });
const monday = [p("2026-11-30T07:00:00Z", 2), p("2026-11-30T13:00:00Z", 0.5)]; // 1 a.m. and 7 a.m.: 3 + 0.75 cm

describe("how much snow", () => {
  it("says amounts, days, and when most of it falls", () => {
    expect([0.6, 1.2, 3.75, 10.4].map(sayCm)).toEqual(["about 1 centimetre", "about 1 centimetre", "about 4 centimetres", "about 10 centimetres"]);
    expect(sayCm(0.4)).toBe("less than a centimetre");
    expect(snowWords(snowWeek(monday, today), today)).toBe("Forecast for Calgary: about 4 centimetres on Monday, mostly overnight.");
    expect(snowWords(snowWeek([], today), today)).toBe("No snow in the forecast for Calgary for the next 10 days.");
    expect(snowWords(snowWeek([p("2026-11-28T22:00:00Z", 2)], today), today)).toContain("about 3 centimetres still to come today, mostly in the afternoon");
    expect(snowWords(snowWeek([p("2026-11-30T18:00:00Z", 5, 6, "rain"), p("2026-12-09T18:00:00Z", 5)], today), today)).toMatch(/^No snow/); // rain, and past the forecast
    // The whole 10-day forecast, like the homepage; a week or more out, the weekday alone would mean this week.
    expect(snowWords(snowWeek([p("2026-12-05T20:00:00Z", 2)], today), today)).toBe("Forecast for Calgary: about 3 centimetres on Saturday, December 5, mostly in the afternoon.");
  });
  it("adds up days in a row", () => {
    const w = snowWeek([p("2026-11-29T20:00:00Z", 1), p("2026-11-30T20:00:00Z", 0.8), p("2026-12-03T20:00:00Z", 3)], today);
    expect(snowWords(w, today)).toBe("Forecast for Calgary: about 2 centimetres tomorrow, mostly in the afternoon; about 1 centimetre on Monday, mostly in the afternoon; and about 5 centimetres on Thursday, mostly in the afternoon. That's about 3 centimetres in all tomorrow to Monday.");
  });
});

describe("would the plan come", () => {
  it("at its own trigger, only as forecast, never a promise", () => {
    const w = snowWeek(monday, today);
    expect(planWords(w, 2, today)).toBe("comes at 2 centimetres, so yes, if it comes in as forecast on Monday");
    expect(planWords(w, 4, today)).toContain("not unless more falls"); // 3.75 isn't 4: the same rule as the owner's alert
    expect(planWords(w, 0, today)).toContain("any snowfall");
    expect(planWords(snowWeek([], today), 2, today)).toContain("no snow is in the forecast");
    const two = snowWeek([p("2026-11-29T20:00:00Z", 1), p("2026-11-30T20:00:00Z", 1)], today); // 1.5 + 1.5
    expect(planWords(two, 2, today)).toContain("no single day is forecast to reach that, but together it might");
  });
});
