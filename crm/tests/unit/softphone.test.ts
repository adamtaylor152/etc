import { describe, expect, it } from "vitest";
import { fields } from "@/server/http";
import { isMp3 } from "@/server/media";
import { ringAll, roomDoc } from "@/server/ops/softphone";

describe("browser phone TeXML", () => {
  it("rings the office and every ready browser together, labelled with the call", () => {
    const xml = ringAll({ callId: "c1", cell: "+15873305279", phones: [{ id: "p1", sipUsername: "gencredA" }, { id: "p2", sipUsername: "gencredB" }], seconds: 15, name: "Jane <O'Neil>" });
    expect(xml).toContain('<Dial timeout="15"');
    expect(xml).toContain(">+15873305279</Number>");
    expect(xml).toContain(">sip:gencredA@sip.telnyx.com?X-Etc-Call=c1</Sip>");
    expect(xml).toMatch(/k=leg&amp;x=p2&amp;s=[\w-]{32}"/);
    expect(xml).toContain('fromDisplayName="Jane ONeil"'); // only what Telnyx allows
    expect(xml).toContain("/api/telnyx/voice/after?call=c1");
    expect(ringAll({ callId: "c1", cell: null, phones: [{ id: "p1", sipUsername: "g" }], seconds: 15 })).not.toContain("<Number");
  });
  it("a room ends with either side, and waits on our music when there is some", () => {
    const xml = roomDoc({ id: "c1" }, "customer", "https://x/hold?a=1&sig=2");
    expect(xml).toContain('participantLabel="customer" endConferenceOnExit="true" waitUrl="https://x/hold?a=1&amp;sig=2"');
    expect(xml).toContain(">call-c1</Conference>");
    expect(roomDoc({ id: "c1" }, "agent", null)).not.toContain("waitUrl");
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
