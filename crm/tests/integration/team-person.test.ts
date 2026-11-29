// A person's own page: each tab saves its part and nothing else; their phone's ring switch; a settings page saves only its own switches.
import { afterAll, describe, expect, it, vi } from "vitest";
import { businessId, db } from "@/server/db";
import { setPersonRings } from "@/server/ops/call-settings";
import { saveAssistantFacts } from "@/server/ops/settings";
import { updateTeamMember } from "@/server/ops/team";
import { getSettings } from "@/server/settings";

const owner = { current: null as unknown as { id: string; businessId: string } };
vi.mock("@/server/auth", () => ({ requireOwner: async () => owner.current }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Error(`to:${to}`); } }));

const t = Math.random().toString(36).slice(2, 9);
let before: unknown, bid: string, id: string;
async function setup() {
  bid ??= await businessId();
  owner.current ??= await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
  before ??= (await db.business.findUniqueOrThrow({ where: { id: bid } })).settings;
  id ??= (await db.user.create({ data: { businessId: bid, email: `person-${t}@example.test`, name: `Pat ${t}`, role: "CREW", phone: "4035550177", color: "#7c3aed", hourlyCostCents: 2750, startAddress: "1 Start St", startLat: 51, startLng: -114 } })).id;
}
afterAll(async () => { await db.user.deleteMany({ where: { id } }); await db.business.update({ where: { id: bid }, data: { settings: before as object } }); });

describe("a person's page", () => {
  it("each tab changes its own part only", async () => {
    await setup();
    const rest = { phone: "4035550177", color: "#7c3aed", hourlyCostCents: 2750, startAddress: "1 Start St", startLat: 51 };
    await updateTeamMember(owner.current, id, { role: "OWNER", active: false });
    expect(await db.user.findUniqueOrThrow({ where: { id } })).toMatchObject({ ...rest, role: "OWNER", active: false, name: `Pat ${t}` });
    await updateTeamMember(owner.current, id, { name: "Pat New", cost: 30 });
    expect(await db.user.findUniqueOrThrow({ where: { id } })).toMatchObject({ ...rest, hourlyCostCents: 3000, role: "OWNER", active: false, name: "Pat New" });
    await updateTeamMember(owner.current, id, { active: true, role: "CREW" });
    await expect(updateTeamMember(owner.current, owner.current.id, { active: false })).rejects.toThrow("turn off your own access");
    await expect(updateTeamMember({ ...owner.current, businessId: "another" }, id, { name: "x" })).rejects.toThrow("gone");
  });
  it("their own phone rings, or not, without touching anyone else's", async () => {
    await setup();
    await setPersonRings(owner.current, id, true);
    await setPersonRings(owner.current, id, true);
    expect((await getSettings(db, bid)).callUserIds.filter((x) => x === id)).toHaveLength(1);
    await setPersonRings(owner.current, id, false);
    expect((await getSettings(db, bid)).callUserIds).not.toContain(id);
    await updateTeamMember(owner.current, id, { phone: "" });
    await expect(setPersonRings(owner.current, id, true)).rejects.toThrow("phone number first");
  });
  it("signing someone out everywhere never signs out the owner doing it", async () => {
    await setup();
    const { signOutEverywhere } = await import("@/app/(owner)/settings/team/actions");
    const mk = (userId: string) => db.session.create({ data: { id: `${t}-${userId}`, userId, businessId: bid, expiresAt: new Date(Date.now() + 1e8) } });
    await mk(id); const mine = await mk(owner.current.id);
    const f = (v: string) => { const x = new FormData(); x.set("id", v); return x; };
    await expect(signOutEverywhere(f(id))).rejects.toThrow("tab=access");
    await expect(signOutEverywhere(f(owner.current.id))).rejects.toThrow("tab=access");
    expect(await db.session.count({ where: { userId: id } })).toBe(0);
    expect(await db.session.count({ where: { id: mine.id } })).toBe(1);
    await db.session.delete({ where: { id: mine.id } });
  });
});

describe("settings pages", () => {
  it("save only the switches they show, and refuse out-of-range numbers without changing anything", async () => {
    await setup();
    const { saveAutomations, saveBusiness, saveTax } = await import("@/app/(owner)/settings/actions");
    await db.business.update({ where: { id: bid }, data: { settings: { ...(before as object), tipsEnabled: true, dailyDigest: true } } });
    const f = new FormData(); f.set("back", "/settings/quotes"); f.append("keys", "quoteFollowUp"); f.append("keys", "quoteFollowUp2"); f.set("quoteFollowUp", "on");
    await expect(saveAutomations(f)).rejects.toThrow("to:/settings/quotes?saved=1");
    expect(await getSettings(db, bid)).toMatchObject({ quoteFollowUp: true, quoteFollowUp2: false, tipsEnabled: true, dailyDigest: true });
    const away = new FormData(); away.set("back", "https://evil.example");
    await expect(saveAutomations(away)).rejects.toThrow("to:/settings?saved=1");
    const biz = await db.business.findUniqueOrThrow({ where: { id: bid } });
    const b = new FormData(); b.set("name", biz.name); b.set("depotLat", "999"); b.set("depotLng", "-114");
    expect(await saveBusiness(b)).toMatchObject({ error: expect.any(String) });
    const x = new FormData(); x.set("taxRate", "500"); x.set("terms", "NET_7");
    expect(await saveTax(x)).toMatchObject({ error: expect.any(String) });
    expect((await db.business.findUniqueOrThrow({ where: { id: bid } })).taxRateBps).toBe(biz.taxRateBps);
  });
  it("a half-written answer is refused by name", async () => {
    await setup();
    await expect(saveAssistantFacts(owner.current, ["Do you do roofs?"], [""])).rejects.toThrow("“Do you do roofs?” needs an answer");
  });
});
