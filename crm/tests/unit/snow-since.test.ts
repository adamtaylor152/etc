// How much snow has fallen at an address since it was last cleared, and when that earns the crew a "check the depth".
import { expect, it } from "vitest";
import { depthCheck, snowSinceCleared, type StormSnow } from "@/server/snow/since";

const H = 3_600_000, now = new Date("2026-12-10T18:00:00Z"), ago = (h: number) => new Date(now.getTime() - h * H);
const storm = (startedAgo: number, endedAgo: number | null, cm: number | null, log: StormSnow["log"] = []): StormSnow => ({ activatedAt: ago(startedAgo), endedAt: endedAgo == null ? null : ago(endedAgo), cm, log });

it("adds up the storms of the last few days that nobody cleared, a 24-hour period at a time", () => {
  // 8 cm two days ago over ten hours, and a storm that has been going 30 hours at 12 cm so far.
  expect(snowSinceCleared([storm(58, 48, 8), storm(30, null, 12)], null, now)).toEqual({ cm: 20, periods: 3 });
  expect(snowSinceCleared([storm(58, 48, 8), storm(30, null, 12)], ago(80), now)).toEqual({ cm: 20, periods: 3 }); // last cleared before both
});

it("an address never cleared goes back three days and no further; a cancelled forecast (no depth) counts for nothing", () => {
  expect(snowSinceCleared([storm(130, 120, 30), storm(60, 50, 5), storm(20, 10, null)], null, now)).toEqual({ cm: 5, periods: 1 });
  expect(snowSinceCleared([], null, now)).toEqual({ cm: 0, periods: 0 });
});

it("cleared since a storm ended: that storm is over for it; cleared during one: only what the log says fell after", () => {
  expect(snowSinceCleared([storm(58, 48, 8), storm(5, null, 6)], ago(40), now)).toEqual({ cm: 6, periods: 1 }); // cleared yesterday, a new storm today
  const log = Array.from({ length: 40 }, (_, i) => ({ t: ago(40 - i).toISOString(), h: 1, cm: 0.25 }));
  expect(snowSinceCleared([storm(40, null, 15, log)], ago(26), now)).toEqual({ cm: 7, periods: 1 }); // 26 hours at 0.25 cm: 6.5
  expect(snowSinceCleared([storm(40, null, 15, log)], ago(3), now)).toEqual({ cm: 1, periods: 0 });
});

it("asks for a depth after more than one 24-hour period without service, or a deep fall the stop has no storm to take a depth from", () => {
  const ask = (cm: number, periods: number, firstTierCm: number | null, inStormNow: boolean) => depthCheck({ cm, periods }, { firstTierCm, inStormNow });
  expect(ask(20, 3, null, true)).toBe(true);
  expect(ask(6, 2, 10, true)).toBe(true);
  expect(ask(12, 1, 10, true)).toBe(false); // today's storm: its own depth prices the stop, as it always has
  expect(ask(12, 1, 10, false)).toBe(true); // booked after it fell
  expect(ask(10, 1, 10, false)).toBe(false); // on the threshold is the lower band
  expect(ask(12, 1, null, false)).toBe(false);
  expect(ask(0, 2, 10, false)).toBe(false);
});
