// The phone app's quotes with options against a real database, through its route handlers: writing a good / better /
// best quote with common and optional lines and a discount, editing it (options renamed, recommended moved, back to one
// option), and what the app may not do (flatten options by accident, a lone option, edit once sent). Nothing is sent.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { businessId, db } from "@/server/db";

const owner = vi.hoisted(() => ({ current: null as null | { id: string; businessId: string; role: string } }));
vi.mock("@/server/auth", () => ({ requireOwner: async () => owner.current, currentOwner: async () => owner.current }));

const { saveClient } = await import("@/server/clients");
const { sendQuote } = await import("@/server/ops/quotes");
const list = await import("@/app/api/app/owner/quotes/route");
const one = await import("@/app/api/app/owner/quotes/[id]/route");

const t = `aq${Date.now().toString(36)}`;
let clientId = "";
const req = (body: unknown) => new Request("http://test/api", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) }) as never;
const create = (body: object) => list.POST(req({ clientId, title: `Hedges ${t}`, ...body }));
const update = (id: string, body: object) => one.POST(req({ action: "update", title: `Hedges ${t}`, ...body }), ctx(id));
const view = async (id: string) => (await one.GET(new Request("http://test/api"), ctx(id))).json();

const line = (name: string, cents: number, extra: object = {}) => ({ name, quantity: 1, unitPriceCents: cents, ...extra });
const goodBetter = [
  line("Haul away", 10000),
  line("Trim front", 20000, { optionKey: "a" }),
  line("Trim front and back", 35000, { optionKey: "b" }),
  line("Edge the beds", 5000, { isOptional: true, isSelected: false }),
];

beforeAll(async () => {
  const bid = await businessId();
  const u = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
  owner.current = { id: u.id, businessId: bid, role: "OWNER" };
  clientId = await saveClient(u, {
    firstName: "Quote", lastName: `Opts${t}`, emails: [{ address: `${t}@example.test`, label: "Main" }], phones: [], tags: [], contacts: [],
    followUpQuotes: false, followUpInvoices: false, visitReminders: false, marketingOptOut: true, smsOptIn: false, doNotService: false, property: { formatted: `${t} Opts Rd SW, Calgary` },
  });
});

describe("app quotes with options", () => {
  it("refuses a signed-out phone", async () => {
    const was = owner.current;
    owner.current = null;
    expect((await create({ lines: [line("X", 100)] })).status).toBe(401);
    owner.current = was;
  });

  it("writes good / better with common and optional lines and a percent discount, valued at the recommended option", async () => {
    const r = await create({ lines: goodBetter, options: [{ key: "a", name: "Good" }, { key: "b", name: "Better", recommended: true }], discount: { type: "PERCENT", value: 1000 } });
    expect(r.status).toBe(200);
    const { id } = await r.json();
    const q = await db.quote.findUniqueOrThrow({ where: { id }, include: { lineItems: { orderBy: { sortOrder: "asc" } } } });
    expect(q.options).toEqual([{ key: "a", name: "Good", recommended: false }, { key: "b", name: "Better", recommended: true }]);
    expect(q.lineItems.map((l) => [l.name, l.optionKey, l.isOptional])).toEqual([["Haul away", null, false], ["Trim front", "a", false], ["Trim front and back", "b", false], ["Edge the beds", null, true]]);
    expect(q).toMatchObject({ status: "DRAFT", discountType: "PERCENT", discountValue: 1000, discountCents: 4500 }); // 10% of haul away + better

    const v = await view(id);
    expect(v).toMatchObject({ appCanEdit: true, discount: { type: "PERCENT", value: 1000 } });
    expect(v.options.map((o: { name: string; subtotalCents: number }) => [o.name, o.subtotalCents])).toEqual([["Good", 27000], ["Better", 40500]]);
    expect(v.lines[1]).toMatchObject({ optionKey: "a", photoId: null });
  }, 30_000);

  it("edits the options: renamed, a third added, recommended moved, a dollar discount", async () => {
    const { id } = await (await create({ lines: goodBetter, options: [{ key: "a", name: "Good" }, { key: "b", name: "Better" }] })).json();
    const r = await update(id, {
      lines: [...goodBetter, line("Trim, shape and feed", 50000, { optionKey: "c" })],
      options: [{ key: "a", name: "Basic" }, { key: "b", name: "Better" }, { key: "c", name: "Best", recommended: true }],
      discount: { type: "FIXED", value: 2500 },
    });
    expect(r.status).toBe(200);
    const v = await r.json();
    expect(v.options.map((o: { name: string; recommended: boolean }) => [o.name, o.recommended])).toEqual([["Basic", false], ["Better", false], ["Best", true]]);
    expect(v).toMatchObject({ appCanEdit: true, discountCents: 2500, discount: { type: "FIXED", value: 2500 }, jobId: null });
    expect(v.lines.filter((l: { optionKey: string | null }) => l.optionKey === "c")).toHaveLength(1);
  }, 30_000);

  it("won't flatten options by accident, won't save a lone option, but goes back to one option when asked", async () => {
    const { id } = await (await create({ lines: goodBetter, options: [{ key: "a", name: "Good" }, { key: "b", name: "Better" }] })).json();
    const old = await update(id, { lines: goodBetter.map(({ name, quantity, unitPriceCents }) => ({ name, quantity, unitPriceCents })), discountCents: 0 }); // an older app
    expect(old.status).toBe(409);
    expect((await db.quote.findUniqueOrThrow({ where: { id } })).options).toHaveLength(2);

    const lone = await update(id, { lines: [line("Trim", 100, { optionKey: "a" })], options: [{ key: "a", name: "Only" }] });
    expect(lone.status).toBe(409);
    expect((await lone.json()).error).toMatch(/One option isn't a choice/);

    const flat = await update(id, { lines: [line("Trim", 20000, { optionKey: "a" }), line("Haul", 5000)], options: [] });
    expect(flat.status).toBe(200);
    const v = await flat.json();
    expect(v.options).toEqual([]);
    expect(v.lines.map((l: { optionKey: string | null }) => l.optionKey)).toEqual([null, null]); // keys mean nothing without options
    expect(v.subtotalCents).toBe(25000);
  }, 30_000);

  it("keeps the single-option save as it was, and stops editing once sent", async () => {
    const { id } = await (await create({ lines: [line("Stain", 40000)] })).json();
    const r = await update(id, { lines: [line("Stain", 40000), line("Second coat", 15000)], discountCents: 5000 });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ options: [], discountCents: 5000, discount: { type: "FIXED", value: 5000 }, appCanEdit: true });

    await sendQuote(owner.current!, id); // queued in the outbox only: tests never send
    expect((await view(id)).appCanEdit).toBe(false);
    const late = await update(id, { lines: [line("Stain", 1)] });
    expect(late.status).toBe(409);
    expect((await one.POST(req({ action: "update", title: "" }), ctx(id))).status).toBe(400);
  }, 30_000);

  it("keeps a line's photo when the app sends it back", async () => {
    const { id } = await (await create({ lines: [line("Shed", 30000)] })).json();
    const photo = await db.attachment.create({ data: { businessId: owner.current!.businessId, quoteId: id, kind: "OTHER", mediaType: "IMAGE", storageKey: `test/${t}.jpg`, contentType: "image/jpeg", bytes: 1, sha256: t, uploadedByType: "USER" } });
    await db.quoteLineItem.updateMany({ where: { quoteId: id }, data: { photoId: photo.id } });
    const v = await view(id);
    expect(v.lines[0].photoId).toBe(photo.id);
    const r = await (await update(id, { lines: v.lines.map((l: { name: string; quantity: number; unitPriceCents: number; photoId: string }) => ({ name: l.name, quantity: l.quantity, unitPriceCents: l.unitPriceCents + 500, photoId: l.photoId })) })).json();
    expect(r.lines[0]).toMatchObject({ unitPriceCents: 30500, photoId: photo.id });
    expect((await db.attachment.findUniqueOrThrow({ where: { id: photo.id } })).deletedAt).toBeNull();
  }, 30_000);

  it("saves a quote as a template, and a new quote started from it gets its lines, options and deposit", async () => {
    const made = await (await create({ lines: goodBetter, options: [{ key: "a", name: "Good" }, { key: "b", name: "Better", recommended: true }], discount: { type: "PERCENT", value: 1000 } })).json();
    await db.quote.update({ where: { id: made.id }, data: { depositType: "PERCENT", depositValue: 2500, depositRequired: true } });
    const name = `Tpl ${t}`;
    expect((await one.POST(req({ action: "saveTemplate", name: "  " }), ctx(made.id))).status).toBe(400);
    expect((await one.POST(req({ action: "saveTemplate", name }), ctx(made.id))).status).toBe(200);
    const { templates } = await (await list.GET(new Request("http://test/api?templates=1"))).json();
    const tpl = templates.find((x: { name: string }) => x.name === name);
    expect(tpl).toMatchObject({ title: `Hedges ${t}`, discount: { type: "PERCENT", value: 1000 }, options: [{ key: "a", name: "Good" }, { key: "b", name: "Better", recommended: true }] });
    expect(tpl.lines.map((l: { name: string }) => l.name)).toEqual(goodBetter.map((l) => l.name));
    const next = await (await create({ lines: tpl.lines, options: tpl.options, discount: tpl.discount, templateId: tpl.id })).json();
    expect(await db.quote.findUniqueOrThrow({ where: { id: next.id } })).toMatchObject({ depositType: "PERCENT", depositValue: 2500, depositRequired: true });
    await db.quoteTemplate.delete({ where: { id: tpl.id } });
  }, 30_000);
});
