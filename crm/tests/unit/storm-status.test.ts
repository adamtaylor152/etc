import { describe, expect, it } from "vitest";
import { clock } from "@/server/routing/eta";
import { STOP_BUFFER, stormWords } from "@/server/ops/storm-status";

const m = (o: object) => ({ where: "12 Everwillow Park SW", state: "SCHEDULED", ahead: 7, window: null, ...o });
describe("storm mode words", () => {
  it("says progress, and the buffered stops ahead as 'up to'", () => {
    expect(STOP_BUFFER).toBe(5);
    expect(stormWords({ total: 20, done: 8, mine: [m({})] })).toBe("We're out clearing snow right now, and this round is about 40 percent done. There are up to 12 stops ahead of you.");
    expect(stormWords({ total: 20, done: 0, mine: [] })).toBe("We're out clearing snow right now, and this round is just getting started.");
    expect(stormWords({ total: 200, done: 199, mine: [] })).toContain("about 90 percent"); // never "100" with stops left
  });
  it("gives a rough time when there is one, and says when the crew is on the way, there, or done", () => {
    const from = new Date("2026-11-28T21:00:00Z"), to = new Date("2026-11-28T22:15:00Z");
    expect(stormWords({ total: 4, done: 1, mine: [m({ window: { from, to } })] })).toContain(`up to 12 stops ahead of you, so expect us roughly between ${clock(from)} and ${clock(to)}.`);
    const say = (state: string) => stormWords({ total: 4, done: 1, mine: [m({ state })] });
    expect(say("EN_ROUTE")).toContain("The crew is on the way to you now.");
    expect(say("IN_PROGRESS")).toContain("The crew is there now.");
    expect(say("COMPLETED")).toContain("already been cleared");
    expect(say("SKIPPED")).toContain("weren't able to clear it");
  });
  it("names the address when they have several", () => {
    expect(stormWords({ total: 4, done: 1, mine: [m({}), m({ where: "9 Elm St", state: "COMPLETED" })] })).toMatch(/For 12 Everwillow Park SW, there are up to 12 .* For 9 Elm St, you've already been cleared/);
  });
});
