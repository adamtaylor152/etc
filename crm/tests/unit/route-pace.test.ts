// Ahead or behind on today's route: the maths the crew's phone and the owner's pages share.
import { describe, expect, it } from "vitest";
import { paceWords, routePace, stamped, stopMinutes, type PaceDone } from "@/server/ops/route-pace";

const T0 = Date.UTC(2026, 10, 29, 12, 0), at = (min: number) => T0 + min * 60_000;
/** A stop with a 12 minute target, on site from `from` to `to` (minutes after T0); `from` null = Arrived never tapped. */
const stop = (from: number | null, to: number, more: Partial<PaceDone> = {}): PaceDone => ({ targetMin: 12, arrivedAt: from == null ? null : at(from), doneAt: at(to), ...more });
const clock = (t: number) => `${(t - T0) / 60_000}m`;
const words = (done: PaceDone[]) => paceWords(routePace(done, [], at(60)), clock);

describe("routePace", () => {
  it("ahead: quicker than the targets by the minutes saved", () => {
    const p = routePace([stop(0, 8), stop(15, 23)], [], at(30));
    expect(p).toMatchObject({ timed: 2, aheadMin: 8, finishAt: null });
    expect(paceWords(p, clock)).toEqual({ tone: "ahead", pace: "About 8 min ahead of the usual pace", finish: null });
  });
  it("behind: said plainly, with the minutes", () => {
    expect(routePace([stop(0, 18), stop(20, 38)], [], at(40)).aheadMin).toBe(-12);
    expect(words([stop(0, 18), stop(20, 38)])).toMatchObject({ tone: "behind", pace: "About 12 min behind the usual pace" });
  });
  it("on pace: a few minutes either way is not ahead or behind", () => {
    expect(words([stop(0, 13), stop(20, 34)])).toMatchObject({ tone: "on", pace: "Right on the usual pace" }); // 3 over
    expect(words([stop(0, 10), stop(20, 31)])).toMatchObject({ tone: "on" }); // 3 under
    expect(words([stop(0, 10), stop(20, 30)])).toMatchObject({ tone: "ahead", pace: "About 4 min ahead of the usual pace" });
  });
  it("too few stops: says nothing", () => {
    const p = routePace([stop(0, 30)], [], at(40));
    expect(p).toMatchObject({ timed: 1, aheadMin: null });
    expect(paceWords(p, clock)).toBeNull();
    expect(paceWords(routePace([], [], at(0)), clock)).toBeNull();
  });
  it("Arrived not tapped: timed from their last Done plus the drive between the two; with nothing before it, left out", () => {
    // ~2 km apart = 4 min at 30 km/h. Done at 10, next Done at 24: 14 min since, 4 driving, 10 on site.
    const a = stop(0, 10, { lat: 50.9, lng: -114.1 }), b = stop(null, 24, { lat: 50.918, lng: -114.1 });
    expect(stopMinutes(b, a)).toBe(10);
    expect(stopMinutes(b)).toBeNull();
    expect(routePace([a, b], [], at(30))).toMatchObject({ timed: 2, aheadMin: 4 });
    expect(routePace([stop(null, 10), stop(20, 28)], [], at(30))).toMatchObject({ timed: 1, aheadMin: null }); // the day's first stop, untimed
    expect(routePace([b, a], [], at(30)).timed).toBe(2); // whatever order they come in
  });
  it("a pause can't sink the day: one stop counts for at most twice its target", () => {
    expect(routePace([stop(0, 90), stop(100, 112)], [], at(120)).aheadMin).toBe(-12); // 90 min counted as 24
  });
  it("return visits are never measured, skipped stops never arrive here", () => {
    expect(routePace([stop(0, 8), stop(10, 50, { counts: false }), stop(60, 68)], [], at(70))).toMatchObject({ timed: 2, aheadMin: 8 });
  });
  it("finish time: what's left at this pace plus the driving, to the nearest 5 minutes", () => {
    const done = [stop(0, 18), stop(20, 38)]; // 1.5 times the target
    // Three left at 12 min: 54 at this pace, 10 driving: 64 minutes from now (at 40) = 104, said as 105.
    const p = routePace(done, [{ targetMin: 12 }, { targetMin: 12 }, { targetMin: 12 }], at(40), 10);
    expect(p.finishAt).toBe(at(105));
    expect(paceWords(p, clock)?.finish).toBe("At this pace you finish around 105m");
    // On site for 10 of the 18 this stop should take: 8 left.
    expect(routePace(done, [{ targetMin: 12, arrivedAt: at(30) }], at(40), 0).finishAt).toBe(at(50));
    // Before there's a pace, the targets as they are; never quicker than half of them however fast the start.
    expect(routePace([], [{ targetMin: 20 }], at(0), 0).finishAt).toBe(at(20));
    expect(routePace([stop(0, 1), stop(2, 3)], [{ targetMin: 20 }], at(5), 0).finishAt).toBe(at(15));
  });
  it("with no drive times given, drives straight lines from where they are, through the stops left", () => {
    const here = { lat: 50.9, lng: -114.1 }, there = { lat: 50.918, lng: -114.1 }; // 4 min apart
    expect(routePace([stop(0, 12, here)], [{ targetMin: 12, ...there }, { targetMin: 12, ...here }], at(12)).finishAt).toBe(at(45)); // 12 + 4 + 12 + 4 + 12 = 44
    expect(routePace([], [{ targetMin: 12, ...there }, { targetMin: 12, arrivedAt: at(0), ...here }], at(0)).finishAt).toBe(at(30)); // on site here: 12 + 4 + 12 = 28
  });
});

it("stamps a stop on the phone the moment it's tapped", () => {
  expect(stamped("IN_PROGRESS", 5, "me")).toEqual({ arrivedAt: 5 });
  expect(stamped("COMPLETED", 9, "me")).toEqual({ doneAt: 9, doneBy: "me" });
  expect(stamped("EN_ROUTE", 9, "me")).toEqual({});
  expect(stamped("SKIPPED", 9, "me")).toEqual({});
});
