// The service-area check behind the phone assistant's bookings: units, distance to our communities, and the warning.
import { describe, expect, it } from "vitest";
import { splitUnit, withUnit } from "@/server/booking/area";
import { areaOf, kmToNearest, toShape } from "@/server/communities";
import { areaWarning, readBack, sayAddress } from "@/server/ops/voice";

describe("splitUnit", () => {
  it.each([
    ["112-1200 Main Street, Calgary, AB", "112", "1200 Main Street, Calgary, AB"],
    ["112 - 1200 Main Street SW", "112", "1200 Main Street SW"],
    ["#4-88 Everwillow Park SW", "4", "88 Everwillow Park SW"],
    ["Unit 112, 1200 Main Street SW", "112", "1200 Main Street SW"],
    ["suite 210 1026 16 Ave NW", "210", "1026 16 Ave NW"],
    ["#12b 300 Somerset Bay SW", "12B", "300 Somerset Bay SW"],
    ["1026 16 Ave NW unit 210", "210", "1026 16 Ave NW"],
    ["1200 Main Street SW #112, Calgary", "112", "1200 Main Street SW, Calgary"],
    ["1200 Main Street SW, Apt B3", "B3", "1200 Main Street SW"],
  ])("%s", (said, unit, street) => expect(splitUnit(said)).toEqual({ unit, street }));

  it("leaves a house alone", () => {
    for (const a of ["128 Everwillow Park SW", "640 17 Ave SW", "12 Somerset Bay SW", "88 Unity Way NW"]) expect(splitUnit(a)).toEqual({ unit: "", street: a });
  });

  it("writes a unit before the house number, and says both", () => {
    expect(withUnit("112", "1200 6 Street Southwest, Calgary, AB T2R 1H3, Canada")).toBe("112-1200 6 Street Southwest, Calgary, AB T2R 1H3, Canada");
    expect(sayAddress("112-1200 6 Street Southwest, Calgary, AB T2R 1H3, Canada", true)).toBe("one twelve, twelve hundred 6th Street Southwest");
  });
});

describe("areaOf", () => {
  // Three squares along one street, each about 1.1 km across (0.01 of latitude), with gaps: ours, and two that aren't.
  const sq = (code: string, south: number) => toShape(code, { type: "Polygon", coordinates: [[[-114.1, south], [-114.09, south], [-114.09, south + 0.01], [-114.1, south + 0.01], [-114.1, south]]] });
  const list = [sq("OURS", 51), sq("NEXT", 51.01), sq("MID", 51.04), sq("FAR", 51.2)], served = new Set(["OURS"]);

  it("sorts an address by how far it is from the communities we serve", () => {
    expect(areaOf(list, served, 51.005, -114.095)).toMatchObject({ area: "in", code: "OURS" });
    expect(areaOf(list, served, 51.015, -114.095)).toMatchObject({ area: "just_outside", code: "NEXT" }); // about 550 m
    expect(areaOf(list, served, 51.045, -114.095)).toMatchObject({ area: "outside", code: "MID" }); // about 3.9 km
    expect(areaOf(list, served, 51.205, -114.095)).toMatchObject({ area: "not_serviced", code: "FAR" });
    expect(areaOf(list, served, 50.72, -113.97)).toMatchObject({ area: "outside_calgary", code: null }); // in no community: not Calgary
    expect(areaOf(list, new Set(), 51.205, -114.095).area).toBe("in"); // no service area set up: all of Calgary
  });

  it("measures to the nearest edge, not the nearest corner", () => {
    expect(kmToNearest(list, served, 51.015, -114.095)).toBeCloseTo(0.55, 1);
    expect(kmToNearest(list, new Set(), 51.015, -114.095)).toBe(Infinity);
  });
});

describe("what the caller hears", () => {
  it("warns in the owner's words, and not at all on our routes", () => {
    expect(areaWarning("just_outside")).toBe("It looks like you might be just outside our service area. A team member will contact you to discuss your booking.");
    expect(areaWarning("outside")).toContain("you might be outside our service area.");
    expect(areaWarning("not_serviced")).toContain("you might be in an area we don't service.");
    expect(areaWarning("in")).toBe("");
  });

  it("says the warning in the read-back, before they say yes", () => {
    const b = { services: ["Snow shovelling"], plan: "One-time visit", size: "Standard", extraWalk: false, icemelt: false, clearCars: 0, payment: "Cash", estimate: "$35" };
    expect(readBack(b, "one twenty-eight Tuscany Way Northwest", "", areaWarning("not_serviced"))).toMatch(/The estimate is \$35\. It looks like you might be in an area we don't service\. A team member will contact you to discuss your booking\. .*Shall I book it\?$/);
    expect(readBack(b, "x", "")).not.toContain("service");
  });
});
