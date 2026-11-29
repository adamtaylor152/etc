import { describe, expect, it } from "vitest";
import { fields } from "@/server/http";
import { isMp3 } from "@/server/media";
import { inHours, notAllowed } from "@/server/ops/call-settings";
import { ringAll, roomDoc } from "@/server/ops/softphone";

describe("browser phone TeXML", () => {
  it("rings every ready browser together, labelled with the call", () => {
    const xml = ringAll({ callId: "c1", phones: [{ id: "p1", sipUsername: "gencredA" }, { id: "p2", sipUsername: "gencredB" }], seconds: 15, name: "Jane <O'Neil>" });
    expect(xml).toContain('<Dial timeout="15"');
    expect(xml).toContain(">sip:gencredA@sip.telnyx.com?X-Etc-Call=c1</Sip>");
    expect(xml).toMatch(/k=leg&amp;x=p2&amp;s=[\w-]{32}"/);
    expect(xml).toContain('fromDisplayName="Jane ONeil"'); // only what Telnyx allows
    expect(xml).toContain("/api/telnyx/voice/after?call=c1");
    expect(ringAll({ callId: "c1", phones: [{ id: "p1", sipUsername: "g" }], seconds: 15 })).not.toContain("<Number");
  });
  it("a room ends with either side, and waits on our music when there is some", () => {
    const xml = roomDoc({ id: "c1" }, "customer", "https://x/hold?a=1&sig=2");
    expect(xml).toContain('participantLabel="customer" endConferenceOnExit="true" waitUrl="https://x/hold?a=1&amp;sig=2"');
    expect(xml).toContain(">call-c1</Conference>");
    expect(roomDoc({ id: "c1" }, "agent", null)).not.toContain("waitUrl");
  });
  it("knows the hours people's own phones ring, past midnight too", () => {
    const at = (h: number) => new Date(`2026-11-28T${String((h + 6) % 24).padStart(2, "0")}:30:00Z`); // Alberta Time: UTC-6 all year
    const on = (callFromHour: number, callToHour: number) => [0, 5, 8, 19, 23].filter((h) => inHours({ callFromHour, callToHour }, at(h)));
    expect(on(0, 24)).toEqual([0, 5, 8, 19, 23]);
    expect(on(8, 20)).toEqual([8, 19]);
    expect(on(22, 6)).toEqual([0, 5, 23]);
  });
  it("refuses only what the owner turned off; looking things up is always allowed", () => {
    expect(notAllowed({ aiOff: ["book"] }, "book")?.error).toContain("request_callback");
    expect(notAllowed({ aiOff: ["book"] }, "open_times")?.error).toBeTruthy();
    for (const t of ["my_account", "services", "snow_forecast", "request_callback", "ring_office", "move_visit"]) expect(notAllowed({ aiOff: ["book"] }, t)).toBeNull();
  });
  it("reads a request body's fields, whatever was sent", () => {
    for (const b of [null, undefined, 3, "x", [1]]) expect(fields(b)).toEqual({});
    expect(fields({ a: 1 })).toEqual({ a: 1 });
  });
  it("knows an MP3 from other files", () => {
    expect(isMp3(Buffer.from("ID3\x04"))).toBe(true);
    expect(isMp3(Buffer.from([0xff, 0xfb, 0x90]))).toBe(true);
    expect(isMp3(Buffer.from("RIFF....WAVE"))).toBe(false);
    expect(isMp3(Buffer.from("<html>"))).toBe(false);
    expect(isMp3(Buffer.from([0xff, 0xd8, 0xff]))).toBe(false); // a JPEG
  });
});
