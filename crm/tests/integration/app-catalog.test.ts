// The phone app's Price book, Team and Checklists screens against a real database: the read models, and the writes
// through the same ops as the web's Settings pages (services.ts, team.ts, checklists.ts saveTemplate).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { businessId, db } from "@/server/db";
import { checklistDetail, checklistList, checklistOk, serviceDetail, serviceList, teamList, teamMember } from "@/server/ops/app-catalog";
import { saveTemplate } from "@/server/ops/checklists";
import { saveService, setServiceActive, type ServiceFields } from "@/server/ops/services";
import { saveTeamMember, saveWorkHours } from "@/server/ops/team";

const tag = () => Math.random().toString(36).slice(2, 10);
const fields = (p: Partial<ServiceFields> = {}): ServiceFields => ({
  name: "Gutter clean", description: "", category: "CLEANUP", pricingMode: "FIXED", price: "120", unit: "VISIT", isAddon: false,
  duration: "45", cost: "20", taxExempt: false, checklistTemplateId: "", bookable: false, bookingLabel: "", active: true, ...p,
});

let bid: string;
let owner: { id: string; businessId: string };
const made = { services: [] as string[], users: [] as string[], templates: [] as string[] };
beforeAll(async () => {
  bid = await businessId();
  const o = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true }, orderBy: { createdAt: "asc" } });
  owner = { id: o.id, businessId: bid };
});
afterAll(async () => {
  await db.service.updateMany({ where: { id: { in: made.services } }, data: { checklistTemplateId: null } });
  await db.service.deleteMany({ where: { id: { in: made.services } } });
  await db.checklistTemplate.deleteMany({ where: { id: { in: made.templates } } });
  await db.user.deleteMany({ where: { id: { in: made.users } } });
});

describe("app catalog: price book", () => {
  it("adds, edits and archives a service as the web does; the list keeps archived ones last", async () => {
    const t = tag();
    const id = await saveService(owner, null, fields({ name: `Gutter ${t}` }));
    made.services.push(id);
    const sv = await db.service.findUniqueOrThrow({ where: { id } });
    expect(sv).toMatchObject({ key: `gutter_${t}`, unitPriceCents: 12000, unitCostCents: 2000, defaultDurationMin: 45, unit: "VISIT", active: true });

    // A quote service carries no price; the key never changes on edit.
    await saveService(owner, id, fields({ name: `Gutters ${t}`, pricingMode: "QUOTE", price: "99", duration: "" }));
    const d = (await serviceDetail(bid, id))!;
    expect(d.service).toMatchObject({ name: `Gutters ${t}`, key: `gutter_${t}`, pricingMode: "QUOTE", unitPriceCents: null, defaultDurationMin: null, categoryLabel: "Clean-up", unitLabel: "per visit", snowPriced: false });
    expect(d.categories.map((c) => c.value)).toContain("SNOW");

    await setServiceActive(owner, id, false);
    const list = await serviceList(bid);
    const i = list.services.findIndex((s) => s.id === id);
    expect(list.services[i].active).toBe(false);
    expect(list.services.slice(i).every((s) => !s.active)).toBe(true);
    await setServiceActive(owner, id, true);
    expect((await serviceDetail(bid, id))!.service.active).toBe(true);
  });

  it("refuses a bad form with the web's message, and a checklist from elsewhere", async () => {
    await expect(saveService(owner, null, fields({ name: " " }))).rejects.toThrow(ZodError);
    const e = await saveService(owner, null, fields({ pricingMode: "FIXED", price: "" })).catch((x) => x);
    expect(e).toBeInstanceOf(ZodError);
    expect((e as ZodError).issues[0].message).toBe("A fixed-price service needs a price (or choose Quote)");
    expect(await checklistOk(bid, "nope")).toBe(false);
    await expect(saveService(owner, null, fields({ checklistTemplateId: "nope" }))).rejects.toThrow();
    expect(await serviceDetail(bid, "nope")).toBeNull();
  });
});

describe("app catalog: team", () => {
  it("adds crew active with the defaults, edits role and access, refuses a clash, saves hours", async () => {
    const t = tag();
    const id = await saveTeamMember(owner, null, { name: ` Sam ${t} `, email: `Sam.${t}@Example.com`, cost: 0, active: false });
    made.users.push(id);
    const u = await db.user.findUniqueOrThrow({ where: { id } });
    expect(u).toMatchObject({ name: `Sam ${t}`, email: `sam.${t}@example.com`, role: "CREW", active: true, hourlyCostCents: 0, phone: null });
    const taken = new Set((await db.user.findMany({ where: { businessId: owner.businessId, NOT: { id } }, select: { color: true } })).map((x) => x.color));
    expect(taken.has(u.color) && taken.size < 8).toBe(false); // a colour of their own while there is one

    await db.user.update({ where: { id }, data: { startAddress: `${t} Start St`, startLat: 51, startLng: -114 } });
    await saveTeamMember(owner, id, { name: `Sam ${t}`, email: `sam.${t}@example.com`, phone: "403-555-0101", color: "#0f766e", cost: 27.5, role: "OWNER", active: false });
    const v = (await teamMember(bid, owner.id, id))!.person;
    expect(v).toMatchObject({ role: "OWNER", active: false, phone: "403-555-0101", color: "#0f766e", hourlyCostCents: 2750, startAddress: `${t} Start St`, isMe: false });
    // Left out on the phone, the route start keeps its pin.
    expect(await db.user.findUniqueOrThrow({ where: { id } })).toMatchObject({ startLat: 51, startLng: -114 });

    const me = await db.user.findUniqueOrThrow({ where: { id: owner.id } });
    await expect(saveTeamMember(owner, null, { name: "Dup", email: me.email.toUpperCase(), active: true })).rejects.toThrow("Someone on the team already uses that email");
    await expect(saveTeamMember(owner, null, { name: "", email: `x${t}@example.com`, active: true })).rejects.toThrow("Add a name");
    await expect(saveTeamMember(owner, null, { name: "X", email: "not-an-email", active: true })).rejects.toThrow("That email doesn't look right");

    const hours = await saveWorkHours(owner, id, [
      { on: false, start: "08:00", end: "17:00" }, { on: true, start: "07:30", end: "16:00" }, { on: false, start: "17:00", end: "09:00" },
      { on: false, start: "8", end: "17:00" }, { on: false, start: "", end: "" }, { on: true, start: "09:00", end: "12:00" }, { on: false, start: "", end: "" },
    ]);
    expect(hours).toEqual({ 1: ["07:30", "16:00"], 5: ["09:00", "12:00"] });
    const h = (await teamMember(bid, owner.id, id))!.person.hours;
    expect(h[1]).toEqual({ day: "Mon", on: true, start: "07:30", end: "16:00" });
    expect(h[2].on).toBe(false);

    const list = await teamList(bid, owner.id);
    expect(list.people.find((p) => p.id === owner.id)!.isMe).toBe(true);
    expect(list.people.some((p) => p.id === id)).toBe(true);
  });

  it("never lets you turn off or demote yourself, so an active owner always remains", async () => {
    const me = await db.user.findUniqueOrThrow({ where: { id: owner.id } });
    const base = { name: me.name ?? "Owner", email: me.email, color: me.color, cost: me.hourlyCostCents / 100 };
    await expect(saveTeamMember(owner, owner.id, { ...base, role: "OWNER", active: false })).rejects.toThrow("You can't turn off your own access");
    await expect(saveTeamMember(owner, owner.id, { ...base, role: "CREW", active: true })).rejects.toThrow("You can't remove your own owner access");
    expect(await db.user.findUniqueOrThrow({ where: { id: owner.id } })).toMatchObject({ role: "OWNER", active: true });
    expect(await db.user.count({ where: { businessId: bid, role: "OWNER", active: true } })).toBeGreaterThan(0);
  });
});

describe("app catalog: checklists", () => {
  it("lists templates (seeding the starters), creates and edits one with its services", async () => {
    const list = await checklistList(bid);
    expect(list.templates.length).toBeGreaterThan(0);
    expect(list.itemTypes.map((x) => x.value)).toEqual(["CHECKBOX", "YESNO", "TEXT", "NUMBER", "PHOTO"]);

    const t = tag();
    const a = await saveService(owner, null, fields({ name: `Check a ${t}` }));
    const b = await saveService(owner, null, fields({ name: `Check b ${t}` }));
    made.services.push(a, b);
    const tpl = await saveTemplate(owner, { name: ` Gutters ${t} `, items: [{ id: "i1", label: "Downspouts flushed", type: "CHECKBOX", required: true }], active: true, serviceIds: [a] });
    made.templates.push(tpl.id);
    let d = (await checklistDetail(bid, tpl.id))!;
    expect(d.template).toMatchObject({ name: `Gutters ${t}`, active: true, serviceIds: [a] });
    expect(d.template.items[0]).toEqual({ id: "i1", label: "Downspouts flushed", type: "CHECKBOX", required: true, showClient: false });

    await saveTemplate(owner, { id: tpl.id, name: `Gutters ${t}`, items: [{ id: "i2", label: "After photo", type: "PHOTO", required: false, showClient: true }], active: false, serviceIds: [b] });
    d = (await checklistDetail(bid, tpl.id))!;
    expect(d.template).toMatchObject({ active: false, serviceIds: [b] });
    expect(d.template.items.map((i) => i.id)).toEqual(["i2"]);
    expect((await serviceDetail(bid, a))!.service.checklistTemplateId).toBeNull();
    // An archived checklist drops out of the price book's picker.
    expect((await serviceList(bid)).checklists.some((c) => c.id === tpl.id)).toBe(false);

    await expect(saveTemplate(owner, { id: tpl.id, name: " ", items: [], active: true, serviceIds: [] })).rejects.toThrow("Give the checklist a name");
    await expect(saveTemplate(owner, { id: tpl.id, name: "X", items: [], active: true, serviceIds: [] })).rejects.toThrow("Add at least one item");
    await expect(saveTemplate(owner, { id: tpl.id, name: "X", items: [{ id: "i", label: " ", type: "TEXT" }], active: true, serviceIds: [] })).rejects.toThrow(ZodError);
    expect(await checklistDetail(bid, "nope")).toBeNull();
  });
});
