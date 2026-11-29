import { describe, expect, it } from "vitest";
import { MAX_FACTS, STARTING_FACTS } from "@/server/assistant-facts";
import { db } from "@/server/db";
import { saveAssistantFacts } from "@/server/ops/settings";
import { tools } from "@/server/ops/voice";
import { getSettings, parseSettings } from "@/server/settings";

const make = async () => { const b = await db.business.create({ data: { slug: `f-${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`, name: "T", settings: { tipsEnabled: true } } }); return { bid: b.id, user: { id: "u", businessId: b.id } as Parameters<typeof saveAssistantFacts>[0] }; };

describe("what the assistant may say", () => {
  it("starts from the website's answers, within the limits", async () => {
    expect(parseSettings({}).assistantFacts).toEqual(STARTING_FACTS);
    const { bid } = await make();
    const info = await tools.business_info(bid, "+14035550101", {});
    expect(info.answers).toEqual(STARTING_FACTS);
    expect(info.note).toMatch(/only from these/);
    expect(JSON.stringify(info.answers).length).toBeLessThan(16_000); // handed over whole on a call
    expect(STARTING_FACTS.length).toBeLessThan(MAX_FACTS); // room to add
    expect(new Set(STARTING_FACTS.map((f) => f.q)).size).toBe(STARTING_FACTS.length);
    for (const f of STARTING_FACTS) expect(f.a, f.q).not.toMatch(/\$\d/); // prices come from the price book
  });
  it("the owner's list replaces them: blank rows dropped, half-filled refused, empty allowed, other settings kept", async () => {
    const { bid, user } = await make();
    await saveAssistantFacts(user, ["  Do you do roofs? ", "", "Hours?"], [" Yes, with Dad. ", "", "Any time"]);
    expect((await tools.business_info(bid, "x", {})).answers).toEqual([{ q: "Do you do roofs?", a: "Yes, with Dad." }, { q: "Hours?", a: "Any time" }]);
    expect((await getSettings(db, bid)).tipsEnabled).toBe(true);
    const before = await getSettings(db, bid);
    const tooMany = Array(MAX_FACTS + 1).fill("x");
    for (const [qs, as, why] of [[["Hours?"], [""], "needs an answer"], [[""], ["Any time"], "needs a question"], [tooMany, tooMany, `Up to ${MAX_FACTS}`]] as [string[], string[], string][]) {
      await expect(saveAssistantFacts(user, qs, as)).rejects.toThrow(why);
      expect(await getSettings(db, bid)).toEqual(before); // a refused save changes nothing
    }
    await saveAssistantFacts(user, [""], [""]);
    expect((await tools.business_info(bid, "x", {})).answers).toEqual([]);
  });
});
