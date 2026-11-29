// Custom fields against a real database: saving them on a client and a property (checked by type), archived fields
// keeping their values, the client CSV export's extra columns, and crew seeing only "Show to crew" fields.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parseCsv } from "@/server/csv";
import { businessId, db } from "@/server/db";

const owner = vi.hoisted(() => ({ current: null as null | { id: string; businessId: string; role: string } }));
vi.mock("@/server/auth", () => ({ requireOwner: async () => owner.current, currentOwner: async () => owner.current }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Error(`REDIRECT ${to}`); }, notFound: () => { throw new Error("NOT FOUND"); } }));

const { saveClient } = await import("@/server/clients");
const { propertySave } = await import("@/app/(owner)/client-actions");
const { GET } = await import("@/app/api/export/clients/route");
const { crewFieldsFor } = await import("@/server/runner");

const t = `cf${Date.now().toString(36)}`;
let bid = "", clientId = "";
const ids: Record<string, string> = {};
const form = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };
const redirectOf = async (p: Promise<unknown>) => { try { await p; return ""; } catch (e) { return decodeURIComponent(String((e as Error).message)); } };

beforeAll(async () => {
  bid = await businessId();
  const u = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
  owner.current = { id: u.id, businessId: bid, role: "OWNER" };
  const mk = (name: string, appliesTo: "CLIENT" | "PROPERTY", type: "TEXT" | "NUMBER" | "YESNO" | "CHOICE", extra = {}) =>
    db.customField.create({ data: { businessId: bid, name: `${name} ${t}`, appliesTo, type, ...extra } }).then((r) => (ids[name] = r.id));
  await mk("Lockbox", "CLIENT", "TEXT", { showCrew: true, sortOrder: 0 });
  await mk("Senior", "CLIENT", "YESNO", { sortOrder: 1 });
  await mk("Shed side", "PROPERTY", "CHOICE", { options: ["Left", "Right"], showCrew: true });
  await mk("Bins", "PROPERTY", "NUMBER");
});
afterAll(async () => {
  await db.property.deleteMany({ where: { clientId } });
  await db.client.deleteMany({ where: { id: clientId } });
  await db.customField.deleteMany({ where: { id: { in: Object.values(ids) } } });
});

describe("custom fields", () => {
  it("saves client values by type and refuses a bad one", async () => {
    const base = { firstName: "Field", lastName: t, emails: [{ address: `${t}@example.com`, label: "Main" }] };
    await expect(saveClient(owner.current!, { ...base, customFields: { [ids.Senior]: "sometimes" } })).rejects.toThrow(/yes or no/);
    clientId = await saveClient(owner.current!, { ...base, customFields: { [ids.Lockbox]: " 4471 ", [ids.Senior]: "yes" } });
    expect((await db.client.findUniqueOrThrow({ where: { id: clientId } })).customFields).toEqual({ [ids.Lockbox]: "4471", [ids.Senior]: true });
  });

  it("saves property values from the property form, and an archived field keeps its value", async () => {
    const fields = { clientId, formatted: `12 Field St SW, Calgary ${t}` };
    expect(await propertySave(form({ ...fields, [`cf_${ids["Shed side"]}`]: "Middle" }))).toMatchObject({ field: `cf_${ids["Shed side"]}`, error: expect.stringMatching(/choose one of the listed choices/) });
    expect(await redirectOf(propertySave(form({ ...fields, [`cf_${ids["Shed side"]}`]: "Left", [`cf_${ids.Bins}`]: "3" })))).toBe(`REDIRECT /clients/${clientId}`);
    const p = await db.property.findFirstOrThrow({ where: { clientId } });
    expect(p.customFields).toEqual({ [ids["Shed side"]]: "Left", [ids.Bins]: 3 });

    await db.customField.update({ where: { id: ids.Senior }, data: { archivedAt: new Date() } });
    await saveClient(owner.current!, { firstName: "Field", lastName: t, emails: [{ address: `${t}@example.com`, label: "Main" }], customFields: { [ids.Lockbox]: "" } }, clientId);
    expect((await db.client.findUniqueOrThrow({ where: { id: clientId } })).customFields).toEqual({ [ids.Senior]: true });
    await db.customField.update({ where: { id: ids.Senior }, data: { archivedAt: null } });
    await saveClient(owner.current!, { firstName: "Field", lastName: t, emails: [{ address: `${t}@example.com`, label: "Main" }], customFields: { [ids.Lockbox]: "4471", [ids.Senior]: "yes" } }, clientId);
  });

  it("exports a column per active field, the client's then the property's", async () => {
    await db.customField.update({ where: { id: ids.Bins }, data: { archivedAt: new Date() } });
    const csv = await (await GET()).text();
    await db.customField.update({ where: { id: ids.Bins }, data: { archivedAt: null } });
    const [head, ...rows] = parseCsv(csv);
    const col = (name: string) => head.indexOf(name);
    expect(col(`Lockbox ${t}`)).toBeLessThan(col(`Senior ${t}`)); // the owner's order
    expect(col(`Senior ${t}`)).toBeLessThan(col(`Property: Shed side ${t}`)); // client's, then property's
    expect(col(`Property: Bins ${t}`)).toBe(-1); // archived: hidden, value still on the row
    const row = rows.find((r) => r.includes(`${t}@example.com`))!;
    expect([row[col(`Lockbox ${t}`)], row[col(`Senior ${t}`)], row[col(`Property: Shed side ${t}`)]]).toEqual(["4471", "Yes", "Left"]);
  });

  it("crew see only the fields marked Show to crew", async () => {
    const p = await db.property.findFirstOrThrow({ where: { clientId } });
    expect(await crewFieldsFor(bid, [{ clientId, property: p }])).toEqual([[`Lockbox ${t}: 4471`, `Shed side ${t}: Left`]]);
  });
});
