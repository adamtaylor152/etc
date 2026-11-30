// The phone app's owner tools against a real database (src/server/ops/app-owner.ts): client search and detail, the short
// new-client form, requests, the schedule and moving a visit, quotes with options, and the snow screen (fetch is faked).
import { nextNumber } from "@/server/records";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addDays, fromLocalInput, todayLocal, toDbDate, toLocalInput } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { agenda, clientDetail, createClient, moveVisitToDay, quoteDetail, quoteList, requestDetail, requestList, searchClients, snowStatus } from "@/server/ops/app-owner";
import { createCustomInvoice, markSent } from "@/server/ops/invoices";
import { createQuote } from "@/server/ops/quotes";
import { createRequest, setRequestArchived } from "@/server/ops/requests";

const t = Array.from({ length: 8 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join(""); // letters only: three digits in a search word also match other clients' phone numbers
const today = todayLocal();
afterEach(() => vi.unstubAllGlobals());

async function setup() {
  const bid = await businessId();
  const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
  const clientId = await createClient(owner, { firstName: "Ownerapp", lastName: `Tester${t}`, email: `owner-app-${t}@example.test`, phone: "403-555-0199", address: `${t} Phone Way SW, Calgary` });
  const property = await db.property.findFirstOrThrow({ where: { clientId } });
  return { bid, owner, clientId, property };
}

describe("clients", () => {
  it("the short form makes a client with one email, one mobile and a default property; search finds it by name, phone digits and address", async () => {
    const { bid, clientId } = await setup();
    const c = await db.client.findUniqueOrThrow({ where: { id: clientId }, include: { properties: true } });
    expect(c).toMatchObject({ email: `owner-app-${t}@example.test`, phone: "+14035550199", source: "MANUAL" });
    expect(c.properties).toMatchObject([{ formatted: `${t} Phone Way SW, Calgary`, isDefault: true }]);
    for (const q of [`ownerapp tester${t}`, `${t} phone way`, `owner-app-${t}`]) expect((await searchClients(bid, q)).map((x) => x.id), q).toEqual([clientId]);
    expect((await searchClients(bid, `555-0199 tester${t}`)).map((x) => x.id)).toEqual([clientId]);
    expect(await searchClients(bid, `tester${t} nobody`)).toEqual([]);
    expect(await searchClients(bid, `tester${t}`, { archived: true })).toEqual([]);
  });

  it("detail shows what they owe, their credit, open invoices with balances, quotes and upcoming visits", async () => {
    const { bid, owner, clientId, property } = await setup();
    const inv = await createCustomInvoice(owner, { clientId, subject: "Shovel", lines: [{ name: "Shovel", quantity: 1, unitPriceCents: 4000 }] });
    await markSent(owner, inv.id);
    await db.invoice.update({ where: { id: inv.id }, data: { amountPaidCents: 1500 } });
    await db.payment.create({ data: { businessId: bid, clientId, invoiceId: inv.id, method: "CASH", amountCents: 1500 } });
    await db.clientCredit.create({ data: { businessId: bid, clientId, amountCents: 700, reason: "Goodwill" } });
    const n = await nextNumber(db, bid, "JOB");
    const job = await db.job.create({ data: { businessId: bid, number: n, clientId, propertyId: property.id, kind: "ONE_OFF", title: `Gutters ${t}` } });
    await db.visit.create({ data: { businessId: bid, jobId: job.id, propertyId: property.id, scheduledDate: toDbDate(addDays(today, 2)) } });
    const q = await createQuote(owner, { clientId, title: "Lawn", lines: [{ name: "Mow", quantity: 1, unitPriceCents: 5000, isOptional: false, isSelected: true }] });

    const d = (await clientDetail(bid, clientId))!;
    expect(d).toMatchObject({ name: `Ownerapp Tester${t}`, balanceCents: inv.totalCents - 1500, creditCents: 700, phones: [{ number: "+14035550199", label: "Mobile" }] });
    expect(d.invoices).toMatchObject([{ id: inv.id, balanceCents: inv.totalCents - 1500, status: "PARTIAL" }]);
    expect(d.quotes).toMatchObject([{ id: q.id, status: "DRAFT" }]);
    expect(d.jobs).toMatchObject([{ id: job.id, title: `Gutters ${t}` }]);
    expect(d.visits).toMatchObject([{ date: addDays(today, 2), title: `Gutters ${t}` }]);
    expect(d.activity.length).toBeGreaterThan(0);
    expect(await clientDetail("someone-else", clientId)).toBeNull();
  }, 30_000);
});

describe("requests", () => {
  it("lists open ones newest first, counts photos, and archive / unarchive moves it between lists", async () => {
    const { bid, owner, clientId, property } = await setup();
    const a = await createRequest(owner, { clientId, propertyId: property.id, title: `Older ${t}`, services: ["Snow"], details: "Back lane too" });
    const b = await createRequest(owner, { clientId, propertyId: property.id, title: `Newer ${t}`, services: ["Lawn"] });
    const mine = (rows: { id: string }[]) => rows.filter((r) => r.id === a.id || r.id === b.id).map((r) => r.id);
    expect(mine(await requestList(bid, "open", 200))).toEqual([b.id, a.id]);

    expect(await requestDetail(bid, a.id)).toMatchObject({ title: `Older ${t}`, notes: "Back lane too", address: property.formatted, photos: 0, services: ["Snow"] });
    await setRequestArchived(owner, a.id, true, "Too far");
    expect(mine(await requestList(bid, "open", 200))).toEqual([b.id]);
    expect(mine(await requestList(bid, "archived", 200))).toEqual([a.id]);
    expect(await requestDetail(bid, a.id)).toMatchObject({ status: "ARCHIVED", lostReason: "Too far" });
    await setRequestArchived(owner, a.id, false);
    expect(await requestDetail(bid, a.id)).toMatchObject({ status: "NEW", lostReason: null });
  });
});

describe("schedule", () => {
  it("shows each day's visits with who is on them, and moving a timed visit keeps its time of day", async () => {
    const { bid, owner, clientId, property } = await setup();
    const n = await nextNumber(db, bid, "JOB");
    const job = await db.job.create({ data: { businessId: bid, number: n, clientId, propertyId: property.id, kind: "ONE_OFF", title: `Windows ${t}` } });
    const day = addDays(today, 3);
    const startAt = fromLocalInput(`${day}T09:30`)!, endAt = fromLocalInput(`${day}T11:00`)!;
    const timed = await db.visit.create({ data: { businessId: bid, jobId: job.id, propertyId: property.id, scheduledDate: toDbDate(day), startAt, endAt, anytime: false, assignees: { create: [{ userId: owner.id }] } } });
    const anytime = await db.visit.create({ data: { businessId: bid, jobId: job.id, propertyId: property.id, scheduledDate: toDbDate(day) } });

    const days = await agenda(bid, today, addDays(today, 6));
    expect(days.map((d) => d.date)).toEqual([0, 1, 2, 3, 4, 5, 6].map((i) => addDays(today, i)));
    const items = days[3].items.filter((i) => i.id === timed.id || i.id === anytime.id);
    expect(items.map((i) => i.id)).toEqual([timed.id, anytime.id]); // timed first
    expect(items[0]).toMatchObject({ kind: "visit", title: `Windows ${t}`, client: `Ownerapp Tester${t}`, state: "SCHEDULED", canMove: true, people: [{ id: owner.id }] });

    const to = addDays(today, 5);
    await moveVisitToDay(owner, timed.id, to);
    await moveVisitToDay(owner, anytime.id, to);
    const moved = await db.visit.findUniqueOrThrow({ where: { id: timed.id } });
    expect(moved.scheduledDate).toEqual(toDbDate(to));
    expect([toLocalInput(moved.startAt!), toLocalInput(moved.endAt!)]).toEqual([`${to}T09:30`, `${to}T11:00`]);
    expect(await db.visit.findUniqueOrThrow({ where: { id: anytime.id } })).toMatchObject({ scheduledDate: toDbDate(to), anytime: true, startAt: null });

    await db.visit.update({ where: { id: anytime.id }, data: { state: "COMPLETED" } });
    await expect(moveVisitToDay(owner, anytime.id, today)).rejects.toThrow(/hasn't started/);
  }, 30_000);
});

describe("quotes", () => {
  it("detail gives each option's total, the lines with their option, and whether it can be sent", async () => {
    const { bid, owner, clientId } = await setup();
    const q = await createQuote(owner, {
      clientId, title: `Fence ${t}`,
      options: [{ key: "a", name: "Stain", recommended: false }, { key: "b", name: "Paint", recommended: true }],
      lines: [
        { name: "Prep", quantity: 1, unitPriceCents: 2000, isOptional: false, isSelected: true },
        { name: "Stain", quantity: 2, unitPriceCents: 3000, isOptional: false, isSelected: true, optionKey: "a" },
        { name: "Paint", quantity: 1, unitPriceCents: 9000, isOptional: false, isSelected: true, optionKey: "b" },
      ],
    });
    const d = (await quoteDetail(bid, q.id))!;
    expect(d.options).toEqual([{ key: "a", name: "Stain", recommended: false, subtotalCents: 8000 }, { key: "b", name: "Paint", recommended: true, subtotalCents: 11000 }]);
    expect(d.lines.map((l) => [l.name, l.optionKey, l.quantity])).toEqual([["Prep", null, 1], ["Stain", "a", 2], ["Paint", "b", 1]]);
    expect(d).toMatchObject({ status: "DRAFT", canSend: true, subtotalCents: 11000, client: { id: clientId } });
    expect((await quoteList(bid, "draft", 200)).some((x) => x.id === q.id)).toBe(true);
    expect((await quoteList(bid, "closed", 200)).some((x) => x.id === q.id)).toBe(false);
  });
});

describe("snow", () => {
  it("shows the season, open storms and the snow forecast by day", async () => {
    const bid = await businessId();
    const at = new Date(`${today}T18:00:00Z`).toISOString();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ properties: { timeseries: [{ time: at, data: { instant: { details: { air_temperature: -8 } }, next_6_hours: { summary: { symbol_code: "heavysnow" }, details: { precipitation_amount: 6 } } } }] } })));
    const s = await snowStatus(bid);
    expect(s.season).toMatchObject({ triggerCm: expect.any(Number), activePlans: expect.any(Number) });
    expect(s.forecast?.[0]).toMatchObject({ cm: 9, lo: -8, hi: -8 }); // 6 mm of water at 15:1
    expect(Array.isArray(s.storms)).toBe(true);
  });
});
