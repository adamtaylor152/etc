import { describe, expect, it } from "vitest";
import { discountProblem, priceProblem } from "@/server/status/quote";

const line = (name: string, unitPriceCents: number, o: { optionKey?: string; isOptional?: boolean; isSelected?: boolean } = {}) => ({ name, unitPriceCents, totalCents: unitPriceCents, isOptional: false, isSelected: true, optionKey: null, ...o });
const none = { discountType: "FIXED", discountValue: 0, discountCents: 0 };
const off = (c: number) => ({ discountType: "FIXED", discountValue: c, discountCents: c });
const pct = (p: number) => ({ discountType: "PERCENT", discountValue: p * 100, discountCents: 0 });
const ab = [{ key: "a", name: "A", recommended: false }, { key: "b", name: "B", recommended: false }];

describe("a quote that shouldn't go out as it stands", () => {
  it("names the lines nobody priced, extras too", () => {
    expect(priceProblem([line("Gutters", 10_000)], none, [])).toBeNull();
    expect(priceProblem([line("Gutters", 0)], none, [])).toMatchObject({ error: "“Gutters” has no price. Add one before you send the quote", line: 0, confirm: expect.stringContaining("$0.00") });
    expect(priceProblem([line("Gutters", 10_000), line("Guards", 0, { isOptional: true, isSelected: false })], none, [])).toMatchObject({ line: 1 });
    expect(priceProblem([line("A", 0), line("B", 0)], none, [])!.error).toContain("2 lines have no price: “A”, “B”");
  });
  it("a total of nothing, in any option", () => {
    expect(priceProblem([line("Gutters", 10_000)], pct(100), [])).toMatchObject({ line: -1, error: expect.stringContaining("$0.00") });
    expect(priceProblem([line("A", 10_000, { optionKey: "a" }), line("B", 5_000, { optionKey: "b" })], off(5_000), ab)).toMatchObject({ line: -1 });
    expect(priceProblem([line("A", 10_000, { optionKey: "a" }), line("B", 5_000, { optionKey: "b" })], off(4_000), ab)).toBeNull();
  });
});

it("a dollar discount can't be more than what it comes off; a draft with no prices yet is left alone", () => {
  expect(discountProblem([line("A", 100_000)], off(9_999_900), [])).toBe("The discount is more than the quote ($1,000.00)");
  expect(discountProblem([line("A", 100_000)], off(100_000), [])).toBeNull();
  expect(discountProblem([line("A", 0)], off(5_000), [])).toBeNull();
  expect(discountProblem([line("A", 100_000)], pct(100), [])).toBeNull();
  expect(discountProblem([line("A", 10_000, { optionKey: "a" }), line("B", 5_000, { optionKey: "b" })], off(6_000), ab)).toContain("smallest option ($50.00)");
});
