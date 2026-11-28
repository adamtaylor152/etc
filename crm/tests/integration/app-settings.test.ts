// The phone app's further Settings screens against a real database: the numbers beside the switches, the schedule,
// custom fields, message wording and quick replies. Its own business: settings change under other test files otherwise.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { moreSettings } from "@/server/ops/app-settings";
import { archiveField, createField, orderFields, updateField } from "@/server/ops/fields";
import { patchSettings, saveAutomations, saveBrandColor, saveBusinessDetails, saveQuickReplies, saveSchedule, saveSnowPricing } from "@/server/ops/settings";
import { saveCommunityOrder } from "@/server/ops/routes";
import { previewWording, resetWording, saveWording, sendWordingTest } from "@/server/ops/wording";
import { QUICK_REPLIES } from "@/server/settings";
import { SMS_META } from "@/server/email/wording";
import { TransitionError } from "@/server/status/visit";

const user = { businessId: "", email: "owner@example.test" };
const view = () => moreSettings(user.businessId);
beforeAll(async () => {
  const t = Math.random().toString(36).slice(2, 10);
  user.businessId = (await db.business.create({ data: { slug: `more-${t}`, name: `More ${t}` } })).id;
});
afterAll(async () => {
  const where = { businessId: user.businessId };
  await db.emailTemplateOverride.deleteMany({ where });
  await db.customField.deleteMany({ where });
  await db.business.delete({ where: { id: user.businessId } });
});

describe("app settings: the rest", () => {
  it("saves the numbers and the schedule; a bad window or number is refused and changes nothing", async () => {
    await saveAutomations(user, { toggles: {}, days: { quoteFollowUpDays: "4", quoteFollowUp2Days: "9", lateFeeDays: "30" }, lateFee: { lateFeeCents: 2550, lateFeeBps: 150 }, autoPayGraceDays: 5 });
    expect((await view()).numbers).toEqual({ quoteFollowUpDays: 4, quoteFollowUp2Days: 9, lateFeeDays: 30, lateFeeCents: 2550, lateFeeBps: 150, autoPayGraceDays: 5 });

    const windows = [{ key: "am", label: "Morning", from: "08:00", to: "12:00" }, { label: " After lunch ", from: "13:00", to: "16:00" }, { label: "  ", from: "", to: "" }];
    await saveSchedule(user, { reminderDaysBefore: 2, reminderHour: 18, windows });
    const s = (await view()).schedule;
    expect(s).toMatchObject({ reminderDaysBefore: 2, reminderHour: 18, windows: [windows[0], { label: "After lunch", from: "13:00", to: "16:00" }] });
    expect(s.windows[1].key).toBe("w1-after-lunch");
    await expect(saveSchedule(user, { reminderDaysBefore: 2, reminderHour: 18, windows: [{ label: "Backwards", from: "12:00", to: "08:00" }] })).rejects.toThrow("end after it starts");
    await expect(patchSettings(user, { serviceMinutes: 999 })).rejects.toBeInstanceOf(TransitionError);
    await patchSettings(user, { serviceMinutes: 20 });
    expect(await view()).toMatchObject({ schedule: s, route: { serviceMinutes: 20 }, numbers: { lateFeeDays: 30 } });
  });

  it("saves made at the same moment each keep the other's change", async () => {
    await Promise.all([patchSettings(user, { serviceMinutes: 31 }), saveQuickReplies(user, ["Together"]), patchSettings(user, { returnVisitPct: 77 }), saveBrandColor(user, "#123456")]);
    expect(await view()).toMatchObject({ route: { serviceMinutes: 31 }, quickReplies: ["Together"], snow: { returnVisitPct: 77 }, brand: { color: "#123456" } });
    await saveBrandColor(user, null);
  });

  it("makes, edits and archives custom fields; the type stays, and another business can't touch them", async () => {
    await expect(createField(user, { name: "Gate", appliesTo: "PROPERTY", type: "CHOICE", options: "Front", showCrew: false })).rejects.toThrow("at least two choices");
    await createField(user, { name: "Gate", appliesTo: "PROPERTY", type: "CHOICE", options: "Front\nBack", showCrew: false });
    const [f] = (await view()).fields;
    expect(f).toMatchObject({ name: "Gate", type: "CHOICE", options: ["Front", "Back"], archived: false });
    await updateField(user, f.id, { name: "Gate side", options: "Front\nBack\nSide", showCrew: true });
    await expect(updateField({ businessId: "someone-else" }, f.id, { name: "x", options: "a\nb", showCrew: true })).rejects.toBeInstanceOf(TransitionError);
    await archiveField({ businessId: "someone-else" }, f.id, true);
    expect((await view()).fields).toEqual([{ ...f, name: "Gate side", options: ["Front", "Back", "Side"], showCrew: true }]);
    await archiveField(user, f.id, true);
    expect((await view()).fields[0].archived).toBe(true);
  });

  it("saves and resets wording, says which fill-ins won't work, keeps a text's required parts, and refuses other emails", async () => {
    const msg = async (k: string) => (await view()).messages.find((m) => m.key === k)!;
    expect(await saveWording(user, "quote.sent", { subject: " Your\n quote ", intro: "Hi {{first_name}}, {{nope}}", closing: "not kept" })).toEqual(["nope"]);
    expect(await msg("quote.sent")).toMatchObject({ changed: true, subject: "Your quote", intro: "Hi {{first_name}}, {{nope}}", closingText: "" });
    const p = await previewWording(user, "quote.sent", { subject: "Not saved", intro: "Only a look" });
    expect(p.subject).toBe("Not saved");
    expect(p.html).toContain("Only a look");
    expect(await msg("quote.sent")).toMatchObject({ subject: "Your quote" }); // a preview saves nothing
    await resetWording(user, "quote.sent");
    expect(await msg("quote.sent")).toMatchObject({ changed: false, subject: "" });

    const sms = (Object.keys(SMS_META) as (keyof typeof SMS_META)[]).find((k) => SMS_META[k].text.includes("{{link}}"))!;
    await saveWording(user, sms, { body: "Short one" });
    expect((await msg(sms)).body).toMatch(/Short one[\s\S]*\{\{link\}\}/);
    await saveWording(user, sms, { body: SMS_META[sms].text }); // the standard text again = no override
    expect((await msg(sms)).changed).toBe(false);

    await expect(saveWording(user, "team.app_code", { intro: "x" })).rejects.toBeInstanceOf(TransitionError);
    await expect(saveWording(user, "constructor", { body: "x" })).rejects.toBeInstanceOf(TransitionError);
    await expect(sendWordingTest(user, "team.app_code", { intro: "x" })).rejects.toBeInstanceOf(TransitionError);
  });

  it("saves quick replies; clearing them brings the standard four back", async () => {
    await saveQuickReplies(user, [" On it ", "", "Thanks"]);
    expect((await view()).quickReplies).toEqual(["On it", "Thanks"]);
    await saveQuickReplies(user, []);
    expect((await view()).quickReplies).toEqual(QUICK_REPLIES);
  });

  it("saves snow pricing, the route start, the brand colour and the field order, and refuses bad ones", async () => {
    await saveSnowPricing(user, { cms: ["10", "20", ""], adds: ["15", "30.50", ""], returnVisitPct: 60 });
    expect((await view()).snow).toEqual({ tiers: [{ overCm: 10, addCents: 1500 }, { overCm: 20, addCents: 3050 }], returnVisitPct: 60 });
    await expect(saveSnowPricing(user, { cms: ["20", "20"], adds: ["1", "2"], returnVisitPct: 60 })).rejects.toBeInstanceOf(TransitionError);
    await expect(saveSnowPricing(user, { cms: [], adds: [], returnVisitPct: 999 })).rejects.toThrow("0 to 200");
    expect((await view()).snow.tiers).toHaveLength(2);

    await saveBusinessDetails(user, { depotAddress: "1 Depot Rd", depotLat: "51.05", depotLng: "-114.07" });
    expect((await view()).start).toEqual({ address: "1 Depot Rd", lat: 51.05, lng: -114.07 });

    await saveBrandColor(user, "#7A1F1F");
    expect((await view()).brand).toEqual({ color: "#7a1f1f", logoUrl: null });
    await expect(saveBrandColor(user, "#ffff00")).rejects.toThrow("too light");
    await saveBrandColor(user, "#1d6fd8"); // etc. blue = no colour of their own
    expect((await view()).brand.color).toBeNull();

    await createField(user, { name: "A", appliesTo: "CLIENT", type: "TEXT", showCrew: false });
    await createField(user, { name: "B", appliesTo: "CLIENT", type: "TEXT", showCrew: false });
    const client = async () => (await view()).fields.filter((f) => f.appliesTo === "CLIENT");
    const [a, b] = await client();
    await orderFields(user, [b.id, a.id]);
    expect((await client()).map((f) => f.name)).toEqual(["B", "A"]);
  });

  it("saves the community order for this business only", async () => {
    const community = await db.community.findMany({ take: 2, orderBy: { code: "asc" } });
    await db.serviceCommunity.createMany({ data: community.map((x, i) => ({ businessId: user.businessId, communityCode: x.code, sortOrder: i })) });
    await saveCommunityOrder({ id: "u", businessId: user.businessId }, community.map((x) => x.code).reverse());
    expect((await view()).route.communities.map((x) => x.code)).toEqual(community.map((x) => x.code).reverse());
    await db.serviceCommunity.deleteMany({ where: { businessId: user.businessId } });
  });
});
