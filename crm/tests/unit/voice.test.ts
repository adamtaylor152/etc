import { describe, expect, it } from "vitest";
import { afterDial, assistant, bigStormAfter, callStatus, greeting, readBack, sayAddress, sayNumber, sameAddress, snowOutlook, snowPriceWords, writtenNumber } from "@/server/ops/voice";
import { SEED_PRICES } from "@/server/booking/validate";

describe("phone assistant call flow", () => {
  it("hands over only when nobody picked up", () => {
    const ai = assistant("asst_1");
    expect(ai).toContain('<Connect><AIAssistant id="asst_1"/></Connect>');
    for (const s of ["completed", "answered", "canceled"]) expect(afterDial(s, ai)).toContain("<Hangup/>"); // we talked, or they gave up while it rang
    for (const s of ["no-answer", "busy", "failed", ""]) expect(afterDial(s, ai)).toBe(ai);
    expect([callStatus("completed"), callStatus("canceled"), callStatus("no-answer"), callStatus("no-answer", false)]).toEqual(["answered", "missed", "assistant", "missed"]);
  });
  it("gives each extra its own price, from the price book", () => {
    expect(snowPriceWords(SEED_PRICES)).toContain("ice melt $5, corner lot or extra sidewalk $10");
    expect(snowPriceWords({ ...SEED_PRICES, iceMelt: 750 })).toContain("ice melt is $7.50"); // the owner's price, not ours
  });
  it("matches a spoken address on house number and street", () => {
    expect(sameAddress("123 Main Street", "123 Main St NW, Calgary, AB")).toBe(true);
    expect(sameAddress("123 main", "123 Main St NW, Calgary")).toBe(true);
    expect(sameAddress("128 Ever Willow Park SW", "128 Everwillow Pk SW, Calgary")).toBe(true); // as the transcriber hears it
    expect(sameAddress("124 Main Street", "123 Main St NW, Calgary")).toBe(false);
    expect(sameAddress("123 Elm Street", "123 Main St NW, Calgary")).toBe(false);
    expect(sameAddress("Main Street", "Main Street, Calgary")).toBe(false); // a house number is required
    expect(sameAddress("123", "123 Main St")).toBe(false);
    expect(sameAddress("123 Country Village Road NE", "123 Country Hills Boulevard NW")).toBe(false); // the whole street name
    expect(sameAddress("123 Main St", "123 Main Ave NW, Calgary")).toBe(false); // both say a type: it must agree
    expect(sameAddress("123 everwillow pk", "123 Everwillow Park SW, Calgary, AB")).toBe(true);
    expect(sameAddress("123 Everwillow Park Southwest Calgary", "123 Everwillow Pk SW")).toBe(true);
    expect(sameAddress("123 Country Hills", "123 Country Hills Blvd NW")).toBe(true);
    expect(sameAddress("123 Main St NE", "123 Main St NW")).toBe(false); // both say a quadrant: it must agree
    expect(sameAddress("123 Main St", "123 Main St NW")).toBe(true);
  });
  it("opens with the owner's words, and the office as they've set it", () => {
    const o = { snow: null, today: "2026-11-28", city: "Calgary", known: "Happy holidays!", fresh: "Are you new?" };
    expect(greeting({ ...o, firstName: "Jane", office: "message" })).toBe('Hi Jane. Happy holidays! To leave a message for the team, just say "message".');
    expect(greeting({ ...o, firstName: null, office: "ring" })).toBe('Hi, thanks for calling etc. Are you new? If you\'d prefer to speak to the office, just say "office".');
    expect(greeting({ ...o, firstName: "Jane", tried: true })).toMatch(/^Sorry, nobody could pick up/);
  });
  it("says addresses the way people in Calgary do", () => {
    const said: Record<string, string> = { 7: "seven", 12: "twelve", 21: "twenty-one", 100: "one hundred", 105: "one oh five", 128: "one twenty-eight", 255: "two fifty-five", 640: "six forty", 1000: "one thousand", 1200: "twelve hundred", 1204: "twelve oh four", 2815: "twenty-eight fifteen", 4040: "forty forty", 10128: "one oh one twenty-eight", 12345: "one twenty-three forty-five", 12300: "one twenty-three hundred" };
    for (const [n, w] of Object.entries(said)) { expect(sayNumber(n)).toBe(w); expect(writtenNumber(`${w} Everwillow Park Southwest`)).toBe(`${n} Everwillow Park Southwest`); } // said, and saved as it's written
    for (let n = 1; n < 100_000; n += n < 3000 ? 1 : 37) expect(writtenNumber(`${sayNumber(String(n))} Elm Street`)).toBe(`${n} Elm Street`);

    expect(sayAddress("128 Everwillow Pk SW, Calgary, AB", true)).toBe("one twenty-eight Everwillow Park Southwest");
    expect(sayAddress("128 Everwillow Pk SW, Calgary, AB", false)).toBe("128 Everwillow Park Southwest"); // in a text
    expect(sayAddress("640 17 Ave NW, Calgary", true)).toBe("six forty 17th Avenue Northwest");
    expect(sayAddress("21 1 St NE", true)).toBe("twenty-one 1st Street Northeast");
    expect(sayAddress("1204B Elbow Dr. S.E.", true)).toBe("twelve oh four B Elbow Drive Southeast");
    expect(sayAddress("204-128 Main St SW", true)).toBe("two oh four, one twenty-eight Main Street Southwest");
    expect(sayAddress("5 St Andrews Pl SW", true)).toBe("five St Andrews Place Southwest");
    expect(sayAddress("9 Evergreen Southwest", true)).toBe("nine Evergreen Southwest");
    for (const w of ["128 Everwillow Pk SW", "640 17 Ave NW", "21 1 St NE", "105 Elbow Dr SE", "10128 Elm St NE"]) {
      expect(sameAddress(sayAddress(w, true), w)).toBe(true); // what it says comes back to the same place
      expect(sayAddress(w, true)).not.toMatch(/\b(SW|NW|SE|NE)\b/);
    }
    for (const [x, y] of [["1 2 8 Everwillow Park", "128 Everwillow Park"], ["one twenty eight Everwillow Park", "128 Everwillow Park"], ["twenty eight Elm St", "28 Elm St"], ["12 Main St", "12 Main St"], ["Oh Canada Way", "Oh Canada Way"], ["Elm Street", "Elm Street"], ["", ""], ["Seven", "Seven"]]) expect(writtenNumber(x)).toBe(y);
  });
  it("greets known callers by name with the snow heads-up, and asks new ones if they're a client", () => {
    const known = greeting({ firstName: "AJ", snow: { first: "2026-11-29", big: null }, today: "2026-11-28", city: "Calgary" });
    expect(known).toMatch(/^Hi AJ\. Just a heads up, there's snow in the forecast for Calgary tomorrow\. We're on the line/);
    expect(known).toContain("book a new service, reschedule a job, make a payment, or something else?");
    expect(known).toContain('just say "office"');
    const fresh = greeting({ firstName: null, snow: null, today: "2026-11-28", city: "Calgary" });
    expect(fresh).toContain("Are you a new or an existing client?");
    expect(fresh).not.toContain("snow");
  });
  it("says the first snowy day in the forecast, plus a later big storm", () => {
    // 2026-11-28 is a Saturday.
    const days = [{ day: "2026-11-27", cm: 5 }, { day: "2026-11-28", cm: 0.2 }, { day: "2026-11-30", cm: 3 }, { day: "2026-12-02", cm: 4 }, { day: "2026-12-04", cm: 15 }, { day: "2026-12-06", cm: 30 }];
    expect(snowOutlook(days, "2026-11-28")).toEqual({ first: "2026-11-30", big: "2026-12-04" }); // the first big one
    expect(snowOutlook(days.slice(0, 4), "2026-11-28")).toEqual({ first: "2026-11-30", big: null });
    expect(snowOutlook([{ day: "2026-12-06", cm: 20 }], "2026-11-28")).toEqual({ first: "2026-12-06", big: null }); // 8 days out: still in the forecast
    expect(snowOutlook([{ day: "2026-12-08", cm: 20 }], "2026-11-28")).toBeNull(); // past the 10-day forecast
    expect(snowOutlook([{ day: "2026-12-04", cm: 20 }], "2026-11-28")).toEqual({ first: "2026-12-04", big: null }); // the big one is the first one
    const line = greeting({ firstName: "AJ", snow: { first: "2026-11-29", big: "2026-12-04" }, today: "2026-11-28", city: "Calgary" });
    expect(line).toContain("there's snow in the forecast for Calgary tomorrow, and it looks like a big storm on Friday. We're");
    expect(greeting({ firstName: "AJ", snow: { first: "2026-12-01", big: null }, today: "2026-11-28", city: "Calgary" })).toContain("for Calgary on Tuesday. We're");
  });
  it("leads with the storm being worked instead of the forecast", () => {
    const g = greeting({ firstName: "AJ", snow: { first: "2026-11-29", big: null }, storm: "We're out clearing snow right now.", today: "2026-11-28", city: "Calgary" });
    expect(g).toMatch(/^Hi AJ\. We're out clearing snow right now\. We're on the line/);
    expect(g).not.toContain("forecast");
  });
  it("finds a big storm after the booked day, in the forecast only", () => {
    const days = [{ day: "2026-11-29", cm: 2 }, { day: "2026-12-01", cm: 14 }, { day: "2026-12-03", cm: 25 }, { day: "2026-12-06", cm: 40 }];
    expect(bigStormAfter(days, "2026-11-28", "2026-11-29")).toEqual({ day: "2026-12-01", cm: 14 });
    expect(bigStormAfter(days, "2026-11-28", "2026-12-01")?.day).toBe("2026-12-03"); // booked on the storm: offer the next one
    expect(bigStormAfter(days, "2026-11-28", "2026-12-03")?.day).toBe("2026-12-06");
    expect(bigStormAfter(days, "2026-11-28", "2026-12-06")).toBeNull();
  });
});

describe("read-back before a phone booking", () => {
  const b = { services: ["Snow shovelling"], plan: "One-time visit", size: "Standard", extraWalk: true, icemelt: true, clearCars: 2, payment: "e-Transfer", estimate: "$56" };
  it("says every answer that changes the price, the yes and the no, and ends with the terms", () => {
    expect(readBack(b, "one twenty-three Main Street Southwest", "")).toBe("Snow shovelling, one time, at one twenty-three Main Street Southwest, a driveway for 1 or 2 cars, with extra sidewalk, with ice melt, snow cleaned off 2 cars; after the next snowfall; paying by e-Transfer. The estimate is $56. Confirming means you accept our standard terms, available on our website. Shall I book it?");
    expect(readBack({ ...b, plan: "Every snowfall", size: "Large", extraWalk: false, icemelt: false, clearCars: 0, estimate: "$45 / snowfall" }, "x", "")).toContain("every snowfall, at x, a driveway for 3 or more cars, no extra sidewalk, no ice melt, no cars cleaned off; after every snowfall;");
    expect(readBack({ ...b, services: ["Bin cleaning"], estimate: "quoted after a look" }, "x", "an on-site look on Tuesday")).toBe("Bin cleaning, at x; an on-site look on Tuesday; paying by e-Transfer. The estimate is quoted after a look. Confirming means you accept our standard terms, available on our website. Shall I book it?");
  });
});
