// Saves that used to crash the page or go through quietly: each comes back as a message on its field, and changes nothing.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/server/db";

const owner = vi.hoisted(() => ({ current: null as null | { id: string; businessId: string; role: string; email: string } }));
vi.mock("@/server/auth", () => ({ requireOwner: async () => owner.current, currentOwner: async () => owner.current }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Error(`REDIRECT ${to}`); }, notFound: () => { throw new Error("NOT FOUND"); } }));

const { saveBusinessDetails, saveTax } = await import("@/server/ops/settings");
const { saveTeamMember } = await import("@/server/ops/team");
const { quoteCreate, quoteSend, quoteUpdate } = await import("@/app/(owner)/quote-actions");
const { POST } = await import("@/app/api/app/owner/quotes/[id]/route");

const t = Math.random().toString(36).slice(2, 10);
const form = (o: Record<string, string | string[]>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) for (const x of [v].flat()) f.append(k, x); return f; };
const redirectOf = async (p: Promise<unknown>) => { try { await p; return ""; } catch (e) { return decodeURIComponent(String((e as Error).message)).replace("REDIRECT ", ""); } };
const biz = () => db.business.findUniqueOrThrow({ where: { id: owner.current!.businessId } });
let clientId = "";

beforeAll(async () => {
  const b = await db.business.create({ data: { slug: `ref-${t}`, name: `Refused ${t}` } });
  const u = await db.user.create({ data: { businessId: b.id, email: `ref-${t}@example.com`, name: "Owner", role: "OWNER" } });
  owner.current = { id: u.id, businessId: b.id, role: "OWNER", email: u.email };
  clientId = (await db.client.create({ data: { businessId: b.id, firstName: "Rae", lastName: t, email: `rae-${t}@example.com`, source: "MANUAL" } })).id;
});
afterAll(async () => {
  const where = { businessId: owner.current!.businessId };
  await db.emailMessage.deleteMany({ where });
  await db.quote.deleteMany({ where });
  await db.client.deleteMany({ where });
  await db.user.deleteMany({ where });
  await db.business.delete({ where: { id: where.businessId } }).catch(() => {});
});

describe("settings", () => {
  const no = (field: string, message: string) => ({ field, message });
  it("business: a latitude, longitude or name that can't be is refused on its field", async () => {
    const good = { name: `Refused ${t}`, depotLat: "51.05", depotLng: "-114.07" }, u = owner.current!;
    await expect(saveBusinessDetails(u, { ...good, depotLat: "999" })).rejects.toMatchObject(no("depotLat", "Latitude is a number from -90 to 90"));
    await expect(saveBusinessDetails(u, { ...good, depotLng: "west" })).rejects.toMatchObject(no("depotLng", "Longitude is a number from -180 to 180"));
    await expect(saveBusinessDetails(u, { ...good, name: " " })).rejects.toMatchObject(no("name", "Give the business a name, up to 80 characters"));
    expect((await biz()).depotLat).toBeNull();
    await saveBusinessDetails(u, good);
    expect(Number((await biz()).depotLat)).toBe(51.05);
    await expect(saveBusinessDetails(u, { phone: "403" })).rejects.toMatchObject(no("phone", "Enter a 10-digit phone number"));
    await expect(saveBusinessDetails(u, { googleReviewUrl: "not a link" })).rejects.toMatchObject(no("googleReviewUrl", "The review link starts with https://"));
    await saveBusinessDetails(u, { phone: "403-555-0101" }); // left out: kept
    expect(Number((await biz()).depotLat)).toBe(51.05);
    await saveBusinessDetails(u, { depotLat: "", depotLng: "" }); // blank: cleared
    expect((await biz()).depotLat).toBeNull();
  });
  it("tax: a rate that can't be is refused on its field", async () => {
    const before = (await biz()).taxRateBps, tax = { taxRegistered: false, taxNumber: null, pricesIncludeTax: false, terms: "NET_7" as const };
    for (const taxRatePct of [500, -1, NaN]) await expect(saveTax(owner.current!, { ...tax, taxRatePct })).rejects.toMatchObject(no("taxRate", "The GST rate is a number from 0 to 30"));
    expect((await biz()).taxRateBps).toBe(before);
    await saveTax(owner.current!, { ...tax, taxRatePct: 7 });
    expect((await biz()).taxRateBps).toBe(700);
  });
  it("team: the cost refusal is in plain words", async () => {
    const p = { name: "Sam", email: `sam-${t}@example.com`, active: true };
    await expect(saveTeamMember(owner.current!, null, { ...p, cost: "501" })).rejects.toMatchObject(no("cost", "Cost per hour is from $0 to $500"));
    await saveTeamMember(owner.current!, null, { ...p, cost: "500" });
  });
});

describe("quotes", () => {
  const save = (id: string, o: Record<string, string>) => form({ id, title: "Gutters", line_0_name: "", line_1_name: "Gutters", line_1_qty: "1", line_1_price: "", depositType: "NONE", ...o });
  const make = async () => (await redirectOf(quoteCreate(form({ clientId, title: "Gutters", line_0_name: "Gutters", line_0_qty: "1", line_0_price: "" })))).replace("/quotes/", "");
  const sent = (id: string) => db.emailMessage.count({ where: { businessId: owner.current!.businessId, template: "quote.sent", entityId: id } });
  it("an unpriced quote isn't sent without a yes, from the editor, the Resend button or the phone app", async () => {
    const id = await make();
    expect(await quoteUpdate(save(id, { send: "1" }))).toMatchObject({ field: "line_1_price", error: "Saved, but not sent: “Gutters” has no price. Add one before you send the quote", confirm: expect.stringContaining("$0.00") });
    expect(await redirectOf(quoteSend(form({ id })))).toContain("has no price");
    const app = (body: object) => POST(new Request("http://x", { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
    expect((await app({ action: "send" })).status).toBe(409);
    expect(await sent(id)).toBe(0);
    expect((await db.quote.findUniqueOrThrow({ where: { id } })).status).toBe("DRAFT");
    expect(await redirectOf(quoteUpdate(save(id, { send: "1", confirmed: "1" })))).toBe(`/quotes/${id}?sent=1`); // free on purpose
    expect(await sent(id)).toBe(1);
  });
  it("a priced one is sent without asking", async () => {
    const id = await make();
    expect(await redirectOf(quoteUpdate(save(id, { send: "1", line_1_price: "95" })))).toBe(`/quotes/${id}?sent=1`);
  });
  it("a discount bigger than the quote is refused on its field; 100% off asks before it is sent", async () => {
    const id = await make();
    expect(await quoteUpdate(save(id, { line_1_price: "1000", discountType: "FIXED", discount: "99999" }))).toMatchObject({ field: "discount", error: "The discount is more than the quote ($1,000.00)" });
    expect(await db.quote.findUniqueOrThrow({ where: { id } })).toMatchObject({ discountCents: 0, totalCents: 0 });
    expect(await quoteUpdate(save(id, { line_1_price: "1000", discountType: "PERCENT", discount: "100", send: "1" }))).toMatchObject({ field: "discount", confirm: expect.stringContaining("$0.00") });
    expect(await sent(id)).toBe(0);
  });
});
