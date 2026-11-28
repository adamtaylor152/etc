import { describe, expect, it } from "vitest";
import { afterDial, bigStormAfter, callStatus, greeting, ringFirst, snowOutlook, sameAddress } from "@/server/ops/voice";

describe("phone assistant call flow", () => {
  it("rings the cell first, or goes straight to the assistant without one", () => {
    const xml = ringFirst({ cell: "+14035550100", seconds: 15, action: "https://app.etccrew.ca/api/telnyx/voice/after?a=1&b=2", assistantId: "asst_1" });
    expect(xml).toContain('<Dial timeout="15" action="https://app.etccrew.ca/api/telnyx/voice/after?a=1&amp;b=2" method="POST"><Number>+14035550100</Number></Dial>');
    expect(ringFirst({ cell: null, seconds: 15, action: "x", assistantId: "asst_1" })).toContain('<Connect><AIAssistant id="asst_1"/></Connect>');
  });
  it("hands over only when nobody picked up", () => {
    expect(afterDial("completed", "a")).toContain("<Hangup/>"); // we talked
    expect(afterDial("canceled", "a")).toContain("<Hangup/>"); // caller gave up while it rang
    for (const s of ["no-answer", "busy", "failed", ""]) expect(afterDial(s, "a")).toContain('<AIAssistant id="a"/>');
    expect([callStatus("completed"), callStatus("canceled"), callStatus("no-answer")]).toEqual(["answered", "missed", "assistant"]);
  });
  it("matches a spoken address on house number and street", () => {
    expect(sameAddress("123 Main Street", "123 Main St NW, Calgary, AB")).toBe(true);
    expect(sameAddress("123 main", "123 Main St NW, Calgary")).toBe(true);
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
  it("greets known callers by name with the snow heads-up, and asks new ones if they're a client", () => {
    const known = greeting({ firstName: "AJ", snow: { first: "2026-11-29", big: null }, today: "2026-11-28", city: "Calgary" });
    expect(known).toMatch(/^Hi AJ\. Just a heads up, there's snow in the forecast for Calgary tomorrow\. We're on the line/);
    expect(known).toContain("book a new service, reschedule a job, make a payment, or something else?");
    expect(known).toContain('just say "office"');
    const fresh = greeting({ firstName: null, snow: null, today: "2026-11-28", city: "Calgary" });
    expect(fresh).toContain("Are you a new or an existing client?");
    expect(fresh).not.toContain("snow");
  });
  it("says the first snowy day this week, plus a later big storm", () => {
    // 2026-11-28 is a Saturday.
    const days = [{ day: "2026-11-27", cm: 5 }, { day: "2026-11-28", cm: 0.2 }, { day: "2026-11-30", cm: 3 }, { day: "2026-12-02", cm: 4 }, { day: "2026-12-04", cm: 15 }, { day: "2026-12-06", cm: 30 }];
    expect(snowOutlook(days, "2026-11-28")).toEqual({ first: "2026-11-30", big: "2026-12-04" }); // Dec 6 is past the week
    expect(snowOutlook(days.slice(0, 4), "2026-11-28")).toEqual({ first: "2026-11-30", big: null });
    expect(snowOutlook([{ day: "2026-12-05", cm: 20 }], "2026-11-28")).toBeNull(); // 7 days out: next week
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
  it("finds a big storm after the booked day, this week only", () => {
    const days = [{ day: "2026-11-29", cm: 2 }, { day: "2026-12-01", cm: 14 }, { day: "2026-12-03", cm: 25 }, { day: "2026-12-06", cm: 40 }];
    expect(bigStormAfter(days, "2026-11-28", "2026-11-29")).toEqual({ day: "2026-12-01", cm: 14 });
    expect(bigStormAfter(days, "2026-11-28", "2026-12-01")?.day).toBe("2026-12-03"); // booked on the storm: offer the next one
    expect(bigStormAfter(days, "2026-11-28", "2026-12-03")).toBeNull(); // Dec 6 is past the week
  });
});
