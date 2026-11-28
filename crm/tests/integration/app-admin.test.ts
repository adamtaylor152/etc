// The phone app's Settings and Marketing screens against a real database: business details and the automation switches
// (saved through the same ops as the web's Settings page), what else is set up, and the campaigns list and detail.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Prisma } from "@/generated/prisma/client";
import { saveClient } from "@/server/clients";
import { businessId, db } from "@/server/db";
import { campaignDetail, campaignList, settingsView } from "@/server/ops/app-admin";
import { saveAutomations, saveBusinessDetails, saveSeason, saveTax } from "@/server/ops/settings";
import { TransitionError } from "@/server/status/visit";
import { parseSettings, SETTING_LABELS } from "@/server/settings";

const tag = () => Math.random().toString(36).slice(2, 10);

let bid: string;
let before: Awaited<ReturnType<typeof db.business.findUniqueOrThrow>>;
beforeAll(async () => {
  bid = await businessId();
  before = await db.business.findUniqueOrThrow({ where: { id: bid } });
});
afterAll(async () => {
  const { name, legalName, phone, helpEmail, etransferEmail, website, googleReviewUrl, mailingAddress, depotAddress, depotLat, depotLng, settings } = before;
  await db.business.update({ where: { id: bid }, data: { name, legalName, phone, helpEmail, etransferEmail, website, googleReviewUrl, mailingAddress, depotAddress, depotLat, depotLng, settings: settings as Prisma.InputJsonValue } });
});

describe("app admin: settings", () => {
  it("saves tax and terms, and adds then edits a snow season", async () => {
    // Its own business: GST on the shared one would change the totals of tests running at the same time.
    const t = tag();
    const mine = (await db.business.create({ data: { slug: `tax-${t}`, name: `Tax ${t}` } })).id;
    const owner = { businessId: mine };
    const tax = { taxRegistered: true, taxNumber: "123456789RT0001", taxRatePct: 5, pricesIncludeTax: false, terms: "NET_15" as const };
    await saveTax(owner, tax);
    expect((await settingsView(mine)).tax).toEqual(tax);
    await expect(saveTax(owner, { ...tax, taxRatePct: 40 })).rejects.toThrow();

    const season = { name: `Winter ${t}`, startsOn: "2031-11-01", endsOn: "2032-04-30", defaultTriggerCm: 5 };
    await saveSeason(owner, season);
    const [se] = (await settingsView(mine)).seasons;
    expect(se).toMatchObject(season);
    await saveSeason({ businessId: bid }, { ...season, id: se.id, defaultTriggerCm: 9 }); // another business's: untouched
    expect((await settingsView(mine)).seasons).toEqual([se]);
    await saveSeason(owner, { ...season, id: se.id, endsOn: "2032-04-15", defaultTriggerCm: 3 });
    expect((await settingsView(mine)).seasons).toEqual([{ ...se, endsOn: "2032-04-15", defaultTriggerCm: 3 }]);
    await expect(saveSeason(owner, { ...season, startsOn: "2032-04-01", endsOn: "2032-01-01" })).rejects.toBeInstanceOf(TransitionError);
    await db.season.deleteMany({ where: { businessId: mine } });
    await db.business.delete({ where: { id: mine } });
  });

  it("shows the business, every switch in a group, and what is set up", async () => {
    const v = await settingsView(bid);
    expect(v.business.name).toBe(before.name);
    const keys = v.automations.flatMap((g) => g.switches.map((x) => x.key));
    expect(keys.sort()).toEqual(Object.keys(SETTING_LABELS).sort());
    expect(v.automations[0].title).toBe("Visits");
    const s = parseSettings(before.settings);
    const follow = v.automations.flatMap((g) => g.switches).find((x) => x.key === "quoteFollowUp")!;
    expect(follow).toMatchObject({ label: SETTING_LABELS.quoteFollowUp[0], on: s.quoteFollowUp, detail: `Sent ${s.quoteFollowUpDays} days after the quote is sent` });
    // "Needs Telnyx keys." never shows as is: it becomes a note only while texting is missing.
    expect(v.automations.flatMap((g) => g.switches).some((x) => x.description.includes("Needs Telnyx"))).toBe(false);
    expect(v.setUp).toEqual({ cardPayments: expect.any(Boolean), texting: expect.any(Boolean), tapToPay: expect.any(Boolean) });
  });

  it("saves the details the phone edits and keeps the rest; a blank clears; a bad name is refused", async () => {
    const t = tag();
    await saveBusinessDetails({ businessId: bid }, { legalName: `Legal ${t}`, depotAddress: `${t} Depot Rd`, depotLat: "51.05", depotLng: "-114.07" });
    await saveBusinessDetails({ businessId: bid }, { name: `  Etc ${t} `, phone: "403-555-0100", helpEmail: "", website: `https://${t}.test`, mailingAddress: `${t} Main St, Calgary` });
    const b = await db.business.findUniqueOrThrow({ where: { id: bid } });
    expect(b).toMatchObject({ name: `Etc ${t}`, phone: "403-555-0100", helpEmail: null, website: `https://${t}.test`, legalName: `Legal ${t}`, depotAddress: `${t} Depot Rd`, depotLat: 51.05, depotLng: -114.07 });
    expect((await settingsView(bid)).business).toMatchObject({ name: `Etc ${t}`, helpEmail: null, mailingAddress: `${t} Main St, Calgary` });
    await expect(saveBusinessDetails({ businessId: bid }, { name: "  " })).rejects.toThrow();
    await expect(saveBusinessDetails({ businessId: bid }, { name: "x".repeat(81) })).rejects.toThrow();
    expect((await db.business.findUniqueOrThrow({ where: { id: bid } })).name).toBe(`Etc ${t}`);
  });

  it("saves switches as the web does: the ones sent change, the rest and the numbers keep; out of range is refused", async () => {
    await saveAutomations({ businessId: bid }, { toggles: { dailyDigest: false, lateFee: false }, days: { quoteFollowUpDays: "5", lateFeeDays: "21" }, lateFee: { lateFeeCents: 2500, lateFeeBps: 150 }, autoPayGraceDays: 3 });
    const start = parseSettings((await db.business.findUniqueOrThrow({ where: { id: bid } })).settings);
    // What the phone sends: only switches. An unknown key is ignored.
    const next = await saveAutomations({ businessId: bid }, { toggles: { dailyDigest: true, lateFee: true, serviceMinutes: true } as never });
    expect(next).toMatchObject({ dailyDigest: true, lateFee: true, quoteFollowUpDays: 5, lateFeeDays: 21, lateFeeCents: 2500, lateFeeBps: 150, autoPayGraceDays: 3, serviceMinutes: start.serviceMinutes, visitDoneEmail: start.visitDoneEmail });
    const v = await settingsView(bid);
    const late = v.automations.flatMap((g) => g.switches).find((x) => x.key === "lateFee")!;
    expect(late).toMatchObject({ on: true, detail: "Added 21 days past due: $25.00 plus 1.5% of what is owing" });

    await expect(saveAutomations({ businessId: bid }, { toggles: { dailyDigest: false }, days: { quoteFollowUpDays: "99" } })).rejects.toThrow("Days must be a whole number");
    expect(parseSettings((await db.business.findUniqueOrThrow({ where: { id: bid } })).settings).dailyDigest).toBe(true);
  });
});

describe("app admin: campaigns", () => {
  it("lists hand-sent campaigns newest first with their numbers, and opens one with its stats", async () => {
    const t = tag();
    const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
    const mk = (n: string) => saveClient(owner, {
      firstName: "Camp", lastName: `${n}${t}`, emails: [], phones: [], tags: [], contacts: [],
      followUpQuotes: false, followUpInvoices: false, visitReminders: false, marketingOptOut: true, smsOptIn: false, doNotService: false, property: { formatted: `${t} Camp Rd SW, Calgary` },
    });
    const [a, b, c] = [await mk("a"), await mk("b"), await mk("c")];
    const sent = await db.campaign.create({
      data: {
        businessId: bid, name: `Spring ${t}`, channel: "EMAIL", subject: `Spring spots ${t}`, status: "SENT", sentAt: new Date(),
        blocks: [{ type: "heading", text: "Spring is here", url: "" }, { type: "button", text: "Book", url: "https://example.test" }],
        recipients: { create: [
          { clientId: a, status: "SENT", openedAt: new Date(), clickedAt: new Date() },
          { clientId: b, status: "SENT", openedAt: new Date() },
          { clientId: c, status: "FAILED" },
        ] },
      },
    });
    const draft = await db.campaign.create({ data: { businessId: bid, name: `Draft ${t}`, channel: "SMS", smsBody: `Hi ${t}`, status: "DRAFT" } });
    const auto = await db.campaign.upsert({ where: { businessId_automation: { businessId: bid, automation: "WINBACK" } }, update: {}, create: { businessId: bid, name: "Win-back", automation: "WINBACK" } });

    const { campaigns } = await campaignList(bid);
    expect(campaigns.findIndex((x) => x.id === draft.id)).toBeLessThan(campaigns.findIndex((x) => x.id === sent.id));
    expect(campaigns.some((x) => x.id === auto.id)).toBe(false);
    expect(campaigns.find((x) => x.id === sent.id)).toMatchObject({ name: `Spring ${t}`, channel: "EMAIL", status: "SENT", preview: `Spring spots ${t}`, recipients: 3, opened: 2, clicked: 1 });
    expect(campaigns.find((x) => x.id === draft.id)).toMatchObject({ preview: `Hi ${t}`, recipients: 0, sentAt: null });

    const d = await campaignDetail(bid, sent.id);
    expect(d).toMatchObject({ subject: `Spring spots ${t}`, stats: { recipients: 3, sent: 2, failed: 1, opened: 2, clicked: 1, queued: 0 }, canReceive: null });
    expect(d!.blocks.map((x) => x.type)).toEqual(["heading", "button"]);
    const dd = await campaignDetail(bid, draft.id);
    expect(dd).toMatchObject({ stats: null, smsBody: `Hi ${t}`, blocks: [] });
    expect(dd!.canReceive).toEqual(expect.any(Number));

    expect(await campaignDetail(bid, auto.id)).toBeNull(); // automations have their own page on the web
    expect(await campaignDetail("someone-else", sent.id)).toBeNull();
    expect(await campaignList("someone-else")).toEqual({ campaigns: [] });
  }, 30_000);
});
