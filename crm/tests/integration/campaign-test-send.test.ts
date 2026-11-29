// "Send test" must never send the real campaign, even when there is nobody to send the test to.
import { describe, expect, it } from "vitest";
import { businessId, db } from "@/server/db";
import { sendCampaign } from "@/server/ops/campaigns";

describe("send test", () => {
  it("with nobody to send the test to, refuses and leaves the campaign a draft", async () => {
    const bid = await businessId();
    const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
    const before = (await db.business.findUniqueOrThrow({ where: { id: bid } })).mailingAddress;
    await db.business.update({ where: { id: bid }, data: { mailingAddress: "1 Test St SW, Calgary" } });
    const t = Math.random().toString(36).slice(2, 9);
    await db.client.create({ data: { businessId: bid, firstName: "Test", lastName: t, email: `t-${t}@example.test`, source: "MANUAL", marketingOptOut: false } });
    const c = await db.campaign.create({ data: { businessId: bid, name: `Test ${t}`, channel: "EMAIL", subject: "Hello", blocks: [{ type: "text", text: "Hi" }], audience: {} } });
    try {
      await expect(sendCampaign(owner, c.id, { testTo: [] })).rejects.toThrow(/nobody to send the test to/i);
      expect((await db.campaign.findUniqueOrThrow({ where: { id: c.id } })).status).toBe("DRAFT");
      await db.campaign.update({ where: { id: c.id }, data: { blocks: [{ type: "heading", text: "Hi" }, { type: "text", text: " " }] } });
      await expect(sendCampaign(owner, c.id)).rejects.toThrow(/blocks in this email is empty/); // the starter text left blank
      expect((await db.campaign.findUniqueOrThrow({ where: { id: c.id } })).status).toBe("DRAFT");
      expect(await db.campaignRecipient.count({ where: { campaignId: c.id } })).toBe(0);
    } finally {
      await db.business.update({ where: { id: bid }, data: { mailingAddress: before } });
    }
  });
});
