import { describe, expect, it } from "vitest";
import { cleanFieldValues, FieldDefInput, filledFields, formValue, parseFieldValue, showValue, type FieldDef } from "@/server/custom-fields";

const def = (type: FieldDef["type"], extra: Partial<FieldDef> = {}): FieldDef => ({ id: `f_${type}`, name: type.toLowerCase(), type, options: [], showCrew: false, ...extra });
const text = def("TEXT"), num = def("NUMBER"), yn = def("YESNO"), pick = def("CHOICE", { options: ["Front", "Back"] });

describe("custom field values", () => {
  it("text: trimmed, blank is cleared, capped at 500", () => {
    expect(parseFieldValue(text, "  lockbox 12 ")).toBe("lockbox 12");
    expect(parseFieldValue(text, "   ")).toBeUndefined();
    expect(() => parseFieldValue(text, "x".repeat(501))).toThrow(/500/);
  });
  it("number: digits (commas allowed), else a plain error", () => {
    expect(parseFieldValue(num, "1,250")).toBe(1250);
    expect(parseFieldValue(num, "-2.5")).toBe(-2.5);
    expect(() => parseFieldValue(num, "12abc")).toThrow("number: enter a number");
    expect(() => parseFieldValue(num, "1e5")).toThrow();
    expect(() => parseFieldValue(num, "99999999999")).toThrow();
  });
  it("yes/no: only yes or no", () => {
    expect(parseFieldValue(yn, "yes")).toBe(true);
    expect(parseFieldValue(yn, "no")).toBe(false);
    expect(() => parseFieldValue(yn, "maybe")).toThrow(/yes or no/);
  });
  it("choice: must be one of the list", () => {
    expect(parseFieldValue(pick, "Back")).toBe("Back");
    expect(() => parseFieldValue(pick, "Side")).toThrow(/listed choices/);
  });
  it("cleanFieldValues keeps archived fields' values, drops unknown ids, and keeps a choice taken off the list while unchanged", () => {
    const archived = { ...text, id: "old", archivedAt: new Date() };
    const narrowed = { ...pick, options: ["Front"] };
    const out = cleanFieldValues([text, num, archived, narrowed], { f_TEXT: "hi", f_NUMBER: "", old: "ignored", f_CHOICE: "Back", nope: "x" }, { old: "kept", gone: 1, f_NUMBER: 3, f_CHOICE: "Back" });
    expect(out).toEqual({ f_TEXT: "hi", old: "kept", f_CHOICE: "Back" });
    expect(() => cleanFieldValues([narrowed], { f_CHOICE: "Back" }, {})).toThrow();
    expect(cleanFieldValues([text], {}, "not an object")).toEqual({});
  });
  it("shows values in plain words, and only crew fields for crew", () => {
    expect(showValue(yn, true)).toBe("Yes");
    expect(showValue(num, 1250.5)).toBe("1,250.5");
    expect(formValue(yn, false)).toBe("no");
    const crew = { ...text, showCrew: true };
    expect(filledFields([crew, num], { f_TEXT: "side door", f_NUMBER: 4 })).toEqual([["text", "side door"], ["number", "4"]]);
    expect(filledFields([crew, num], { f_TEXT: "side door", f_NUMBER: 4 }, true)).toEqual([["text", "side door"]]);
  });
});

describe("custom field definitions", () => {
  it("a choice field needs two choices; other types drop them", () => {
    expect(FieldDefInput.safeParse({ name: "Side", appliesTo: "PROPERTY", type: "CHOICE", options: "Front\n" }).success).toBe(false);
    expect(FieldDefInput.parse({ name: "Side", appliesTo: "PROPERTY", type: "CHOICE", options: " Front \nBack\nFront" }).options).toEqual(["Front", "Back"]);
    expect(FieldDefInput.parse({ name: "Count", appliesTo: "CLIENT", type: "NUMBER", options: "a\nb" }).options).toEqual([]);
    expect(FieldDefInput.safeParse({ name: " ", appliesTo: "CLIENT", type: "TEXT" }).success).toBe(false);
  });
});
