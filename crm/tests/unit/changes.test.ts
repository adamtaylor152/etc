import { describe, expect, it } from "vitest";
import { change, changeLines, lineChanges } from "@/server/changes";

describe("what an edit changed", () => {
  it("says what a field was and is, and nothing when it's the same or untouched", () => {
    expect(change("Title", "Deck", "Fence")).toEqual([{ field: "Title", from: "Deck", to: "Fence" }]);
    expect(change("Message", null, "")).toEqual([]);
    expect(change("Ice melt", false, undefined)).toEqual([]);
    expect(changeLines(change("Ice melt", false, true))).toEqual(["Ice melt: no → yes"]);
  });
  it("pairs lines by name and lists what came and went", () => {
    const line = (name: string, quantity: number, unitPriceCents: number, description: string | null = null) => ({ name, quantity, unitPriceCents, description });
    const lines = changeLines(lineChanges([line("Gate", 1, 5000), line("Stain", 1, 2000), line("Wash", 1, 100)], [line("Wash", 1, 100, ""), line("Gate", 2, 5000), line("Haul", 1, 900)]));
    expect(lines).toEqual(["Gate: 1 × $50.00 → 2 × $50.00", "Added: Haul (1 × $9.00)", "Removed: Stain (1 × $20.00)"]);
    expect(changeLines(lineChanges([line("Gate", 1, 1)], [line("Gate", 1, 1, "new hinge")]))).toEqual(["Gate: details changed"]);
  });
  it("skips anything malformed", () => { expect(changeLines([null, { field: 1 }, "x"])).toEqual([]); expect(changeLines(undefined)).toEqual([]); });
});
