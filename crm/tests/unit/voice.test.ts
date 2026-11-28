import { describe, expect, it } from "vitest";
import { afterDial, callStatus, greeting, nextSnowDay, ringFirst, sameAddress } from "@/server/ops/voice";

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
  });
  it("greets known callers by name with the snow heads-up, and asks new ones if they're a client", () => {
    const known = greeting({ firstName: "AJ", snowDay: "2026-11-29", today: "2026-11-28", city: "Calgary" });
    expect(known).toMatch(/^Hi AJ, thanks for calling back\. Just a heads up, there's snow in the forecast for Calgary tomorrow\. We're on the line/);
    expect(known).toContain("book a new service, reschedule a job, make a payment, or something else?");
    expect(known).toContain('just say "office"');
    const fresh = greeting({ firstName: null, snowDay: null, today: "2026-11-28", city: "Calgary" });
    expect(fresh).toContain("Are you a new or an existing client?");
    expect(fresh).not.toContain("snow");
  });
  it("finds the next snow day in the next three days", () => {
    const days = [{ day: "2026-11-27", cm: 5 }, { day: "2026-11-28", cm: 0.2 }, { day: "2026-11-30", cm: 3 }, { day: "2026-12-05", cm: 9 }];
    expect(nextSnowDay(days, "2026-11-28")).toBe("2026-11-30");
    expect(nextSnowDay(days, "2026-12-01")).toBeNull(); // Dec 5 is too far out
  });
});
