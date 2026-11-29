// A person's own page: each tab saves its part and nothing else; their phone's ring switch; a settings page saves only its own switches.
import { afterAll, describe, expect, it, vi } from "vitest";
import { businessId, db } from "@/server/db";
import { setPersonRings } from "@/server/ops/call-settings";
import { patchSettings, saveAssistantFacts, saveSeason } from "@/server/ops/settings";
import { saveWorkHours, updateTeamMember } from "@/server/ops/team";
import { loadAvailability } from "@/server/schedule-data";
import { todayLocal, toDbDate } from "@/server/dates";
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
afterAll(async () => { await db.user.deleteMany({ where: { id } }); // Only what this file changed: other files use the same business's settings at the same time.
  const was = before as Record<string, unknown>; await patchSettings(owner.current, { quoteFollowUp: was.quoteFollowUp, quoteFollowUp2: was.quoteFollowUp2, dailyDigest: was.dailyDigest }); });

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
  it("two people switched on at once both stay on", async () => {
    await setup();
    const more = await Promise.all([1, 2].map((n) => db.user.create({ data: { businessId: bid, email: `r${n}-${t}@example.test`, role: "CREW", phone: `403555018${n}` } })));
    await Promise.all(more.map((u) => setPersonRings(owner.current, u.id, true)));
    expect((await getSettings(db, bid)).callUserIds).toEqual(expect.arrayContaining(more.map((u) => u.id)));
    for (const u of more) await setPersonRings(owner.current, u.id, false);
    expect((await updateTeamMember(owner.current, more[0].id, { role: "CREW" })) && (await db.user.findUniqueOrThrow({ where: { id: more[0].id } })).name).toBeNull(); // no name made up for them
    await db.user.deleteMany({ where: { id: { in: more.map((u) => u.id) } } });
  });
  it("hours the wrong way round are refused by day, and nothing changes", async () => {
    await setup();
    const day = (start: string, end: string) => Array.from({ length: 7 }, (_, d) => ({ on: d === 1, start, end }));
    await saveWorkHours(owner.current, id, day("08:00", "16:00"));
    await expect(saveWorkHours(owner.current, id, day("17:00", "09:00"))).rejects.toThrow("Monday has to end after it starts");
    expect((await db.user.findUniqueOrThrow({ where: { id } })).workHours).toEqual({ "1": ["08:00", "16:00"] });
  });
  it("turning off someone with work booked asks first; their work then shows as nobody's", async () => {
    await setup();
    const { personAccess } = await import("@/app/(owner)/settings/team/actions");
    const client = await db.client.create({ data: { businessId: bid, firstName: "Booked", lastName: t, email: `booked-${t}@example.test`, source: "MANUAL" } });
    const property = await db.property.create({ data: { businessId: bid, clientId: client.id, formatted: `${t} Booked St SW`, normalized: `${t} booked st sw` } });
    const job = await db.job.create({ data: { businessId: bid, number: 900_000 + Math.floor(Math.random() * 90_000), clientId: client.id, propertyId: property.id, kind: "ONE_OFF", title: "Booked", billingType: "PER_VISIT", invoiceSchedule: "ON_COMPLETION" } });
    const v = await db.visit.create({ data: { businessId: bid, jobId: job.id, propertyId: job.propertyId, scheduledDate: toDbDate(todayLocal()), assignees: { create: { userId: id } } } });
    const f = new FormData(); f.set("id", id); f.set("role", "CREW");
    expect(await personAccess(f)).toMatchObject({ confirm: expect.stringContaining("1 visit still to do") });
    expect((await db.user.findUniqueOrThrow({ where: { id } })).active).toBe(true);
    f.set("confirmed", "1");
    await expect(personAccess(f)).rejects.toThrow("tab=access");
    expect((await loadAvailability(bid, todayLocal(), todayLocal())).busy.find((b) => b.id === v.id)?.userIds).toEqual([]);
    await db.visit.delete({ where: { id: v.id } }); await db.job.delete({ where: { id: job.id } }); await db.property.delete({ where: { id: property.id } }); await db.client.delete({ where: { id: client.id } });
    await updateTeamMember(owner.current, id, { active: true });
  });
  it("signing someone out everywhere never signs out the owner doing it", async () => {
    await setup();
    const { signOutEverywhere } = await import("@/app/(owner)/settings/team/actions");
    const mk = (userId: string) => db.session.create({ data: { id: `${t}-${userId}`, userId, businessId: bid, expiresAt: new Date(Date.now() + 1e8) } });
    await mk(id); const mine = await mk(owner.current.id);
    const f = (v: string) => { const x = new FormData(); x.set("id", v); return x; };
    await expect(signOutEverywhere(f(id))).rejects.toThrow("tab=access");
    await expect(signOutEverywhere(f(owner.current.id))).rejects.toThrow("tab=access");
    expect(await db.session.count({ where: { userId: id } }) + await db.appPushToken.count({ where: { userId: id } })).toBe(0);
    expect(await db.session.count({ where: { id: mine.id } })).toBe(1);
    await db.session.delete({ where: { id: mine.id } });
  });
});

describe("settings pages", () => {
  it("save only the switches they show, and refuse out-of-range numbers without changing anything", async () => {
    await setup();
    const { saveAutomations, saveBusiness, saveTax } = await import("@/app/(owner)/settings/actions");
    await patchSettings(owner.current, { dailyDigest: true, quoteFollowUp2: true });
    const f = new FormData(); f.set("back", "/settings/quotes"); f.append("keys", "quoteFollowUp"); f.append("keys", "quoteFollowUp2"); f.set("quoteFollowUp", "on");
    await expect(saveAutomations(f)).rejects.toThrow("to:/settings/quotes?saved=1");
    expect(await getSettings(db, bid)).toMatchObject({ quoteFollowUp: true, quoteFollowUp2: false, dailyDigest: true });
    const away = new FormData(); away.set("back", "https://evil.example");
    await expect(saveAutomations(away)).rejects.toThrow("to:/settings?saved=1");
    const biz = await db.business.findUniqueOrThrow({ where: { id: bid } });
    const b = new FormData(); b.set("name", biz.name); b.set("depotLat", "999"); b.set("depotLng", "-114");
    expect(await saveBusiness(b)).toMatchObject({ error: expect.any(String) });
    const x = new FormData(); x.set("taxRate", "500"); x.set("terms", "NET_7");
    expect(await saveTax(x)).toMatchObject({ error: expect.any(String) });
    expect((await db.business.findUniqueOrThrow({ where: { id: bid } })).taxRateBps).toBe(biz.taxRateBps);
  });
  it("two seasons that already overlap can still be edited; a new overlap is refused", async () => {
    await setup();
    const mk = (name: string, a: string, b: string) => db.season.create({ data: { businessId: bid, name: `${name} ${t}`, startsOn: toDbDate(a), endsOn: toDbDate(b), defaultTriggerCm: 2 } });
    const [x, y] = [await mk("X", "2041-10-01", "2042-04-01"), await mk("Y", "2042-03-01", "2042-05-01")];
    await saveSeason(owner.current, { id: x.id, name: x.name, startsOn: "2041-10-01", endsOn: "2042-04-01", defaultTriggerCm: 4 });
    expect((await db.season.findUniqueOrThrow({ where: { id: x.id } })).defaultTriggerCm).toBe(4);
    await expect(saveSeason(owner.current, { name: "Z", startsOn: "2042-01-01", endsOn: "2042-02-01", defaultTriggerCm: 2 })).rejects.toThrow("already covers");
    await db.season.deleteMany({ where: { id: { in: [x.id, y.id] } } });
  });
  it("a blank late fee is refused, not put back quietly", async () => {
    await setup();
    const { saveAutomations } = await import("@/app/(owner)/settings/actions");
    const f = new FormData(); f.append("keys", "lateFee"); f.set("lateFee", "on"); f.set("lateFeeDollars", ""); f.set("lateFeePercent", "0");
    expect(await saveAutomations(f)).toMatchObject({ field: "lateFeeDollars" });
  });
  it("a half-written answer is refused by name", async () => {
    await setup();
    await expect(saveAssistantFacts(owner.current, ["Do you do roofs?"], [""])).rejects.toThrow("“Do you do roofs?” needs an answer");
  });
});
