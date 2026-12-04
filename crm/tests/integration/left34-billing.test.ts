// Known and left (handover), round 34, billing:
// 1 what a one-time shovel had on it can be added to the plan's done visit that replaced it (not once it is invoiced);
// 2 the stop carrying an address's charge for a round reopened and cancelled: the charge moves to the other done stop there;
// 3 an owner's size check keeps an extra-sidewalk line added by hand on the job;
// 4 an invoice linked to a job by hand can be moved to another of the client's jobs, or unlinked.
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { createBooking } from "@/server/booking/create";
import type { Booking } from "@/server/booking/validate";
import { addDays, todayLocal, toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { confirmSize, walkTicked } from "@/server/ops/drive-size";
import { createCustomInvoice, invoiceFixedJob, invoiceUnbilled, linkInvoiceToJob } from "@/server/ops/invoices";
import { startNewStorm } from "@/server/ops/storms";
import { addReplacedExtras, transitionVisit } from "@/server/ops/visits";

vi.mock("@/server/forecast", async (orig) => ({ ...(await orig<typeof import("@/server/forecast")>()), forecast: async () => [] }));

let n = 0;
const uid = () => `${Date.now().toString(36)}${n++}${Math.random().toString(36).slice(2, 6)}`;
const today = todayLocal(), LNG = -114.1, MIN = 60_000;
const OPEN = ["SCHEDULED", "EN_ROUTE", "IN_PROGRESS"] as const;

async function setup() {
  const bid = (await db.business.create({ data: { slug: `l34-${uid()}`, name: "T" } })).id;
  const o = await db.user.create({ data: { businessId: bid, email: `${uid()}@example.com`, role: "OWNER" } });
  const owner = { id: o.id, businessId: bid };
  await db.season.create({ data: { businessId: bid, name: uid(), startsOn: toDbDate(addDays(today, -60)), endsOn: toDbDate(addDays(today, 60)), defaultTriggerCm: 2 } });
  await db.service.create({ data: { businessId: bid, key: "clean_off_cars", name: "Clean off cars", category: "ADDON", pricingMode: "FIXED", unitPriceCents: 800, isAddon: true, active: true } });
  const email = `${uid()}@example.com`, meta = { businessId: bid, source: "BOOKING_FORM" as const, sendEmails: false };
  const book = async (plan: "Every snowfall" | "One-time visit", x: Partial<Booking> = {}) => {
    await db.request.updateMany({ where: { businessId: bid }, data: { createdAt: new Date(Date.now() - 30 * MIN) } });
    return createBooking({ ...booking(email, plan), ...x }, meta);
  };
  const open = () => db.visit.findMany({ where: { businessId: bid, state: { in: [...OPEN] } }, include: { job: true }, orderBy: { createdAt: "asc" } });
  const charges = async (visitId: string) => (await db.visitCharge.findMany({ where: { visitId }, orderBy: { name: "asc" } })).map((c) => [c.name, c.totalCents]);
  return { bid, owner, book, open, charges };
}
const booking = (email: string, plan: "Every snowfall" | "One-time visit"): Booking => ({
  name: "New Client", email, phone: "", address: "14 Elm St SW, Calgary, AB", access: "", notes: "", plan, payment: "Cash", date: "",
  services: ["Snow shovelling"], icemelt: false, estimate: "$35", clearCars: 0, size: "Standard", extraWalk: false, lat: 51.02, lng: LNG, placeId: "", postalCode: "",
});

describe("1: what a replaced one-time shovel had on it, added to the plan's done visit", () => {
  const replaced = async () => {
    const s = await setup();
    await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("Every snowfall");
    const [planStop] = await s.open();
    await transitionVisit(s.owner, planStop.id, "EN_ROUTE");
    await s.book("One-time visit", { date: today, icemelt: true, estimate: "$56", clearCars: 2 });
    await transitionVisit(s.owner, planStop.id, "COMPLETED");
    return { ...s, planStop };
  };

  it("the owner adds it from the visit's page, at the price they booked it at, billed once; the notice points there", async () => {
    const s = await replaced();
    expect(await s.charges(s.planStop.id)).toEqual([["Snow clearing (per push)", 3000]]);
    const notice = (await db.emailMessage.findFirstOrThrow({ where: { businessId: s.bid, template: "owner.notice" } })).props as { body: string; path: string };
    expect(notice.body).toMatch(/If it was done, add it with “Add what they booked” on this visit before it’s invoiced; if not, add a return visit\.$/);
    expect(notice.path).toBe(`/visits/${s.planStop.id}`);
    await addReplacedExtras(s.owner, s.planStop.id);
    await addReplacedExtras(s.owner, s.planStop.id); // twice: still once
    expect(await s.charges(s.planStop.id)).toEqual([["Clean off cars", 1600], ["Ice melt", 500], ["Snow clearing (per push)", 3000]]);
  });

  it("goes by what the visit was priced with: ice melt turned on for the plan after the visit is still added (CodeRabbit, 223)", async () => {
    const s = await replaced();
    await db.job.update({ where: { id: s.planStop.jobId }, data: { iceMelt: true } }); // from the next visit on, not this done one
    await addReplacedExtras(s.owner, s.planStop.id);
    expect(await s.charges(s.planStop.id)).toEqual([["Clean off cars", 1600], ["Ice melt", 500], ["Snow clearing (per push)", 3000]]);
  });

  it("refused once the visit is on an invoice: add the line on the invoice", async () => {
    const s = await replaced();
    await invoiceUnbilled(s.owner, { clientId: s.planStop.job.clientId, visitId: s.planStop.id });
    await expect(addReplacedExtras(s.owner, s.planStop.id)).rejects.toThrow(/add the line on the invoice/);
    expect(await db.visitExtra.count({ where: { visitId: s.planStop.id } })).toBe(0);
  });
});

describe("2: the stop carrying an address's charge for a round is reopened and cancelled", () => {
  it("the other stop done there that round, saved with no charge, now carries it", async () => {
    const s = await setup();
    await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("Every snowfall");
    const [planStop] = await s.open();
    await transitionVisit(s.owner, planStop.id, "IN_PROGRESS");
    await s.book("One-time visit", { date: today });
    const once = (await s.open()).find((v) => v.job.kind === "ONE_OFF")!;
    await transitionVisit(s.owner, once.id, "IN_PROGRESS");
    await transitionVisit(s.owner, planStop.id, "COMPLETED");
    await transitionVisit(s.owner, once.id, "COMPLETED"); // saved with no charge: the plan's carries it
    expect([await s.charges(planStop.id), await s.charges(once.id)]).toEqual([[["Snow clearing (per push)", 3000]], []]);

    await transitionVisit(s.owner, planStop.id, "SCHEDULED");
    await transitionVisit(s.owner, planStop.id, "CANCELLED");
    expect(await s.charges(once.id)).toEqual([["Snow shovelling (one-time)", 3500]]);
    expect((await db.visitCharge.findMany({ where: { businessId: s.bid } })).length).toBe(1); // one clearing, one charge
  });
});

describe("2b: a cancel that can move the charge waits for a Done at that address (CodeRabbit, 223)", () => {
  it("cancelling a storm stop takes the address lock first", async () => {
    const s = await setup();
    await startNewStorm(s.owner, { forecastCm: 10 }, 10);
    await s.book("Every snowfall");
    const [stop] = await s.open();
    const held = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await held.connect();
    await held.query("SELECT pg_advisory_lock(hashtext($1))", [`done:${stop.propertyId}`]); // a Done there, mid-way
    let finished = false;
    const cancel = transitionVisit(s.owner, stop.id, "CANCELLED").then(() => { finished = true; });
    await new Promise((r) => setTimeout(r, 600));
    expect(finished).toBe(false);
    await held.query("SELECT pg_advisory_unlock(hashtext($1))", [`done:${stop.propertyId}`]);
    await cancel;
    await held.end();
    expect(finished).toBe(true);
  });
});

describe("3: an owner's size check and an extra-sidewalk line added by hand", () => {
  it("the box shows the job's own line, and saving keeps it at its price", async () => {
    const s = await setup();
    await s.book("Every snowfall");
    const job = await db.job.findFirstOrThrow({ where: { businessId: s.bid, kind: "SNOW_PLAN" }, include: { lineItems: true, property: true } });
    expect(job.property.extraWalk).toBe(false);
    await db.jobLineItem.create({ data: { jobId: job.id, name: "Extra sidewalk (corner lot / long walk)", unitPriceCents: 1500, totalCents: 1500, perVisit: true, sortOrder: 2 } });
    const p = await db.property.findUniqueOrThrow({ where: { id: job.propertyId }, include: { jobs: { include: { lineItems: true } } } });
    expect(walkTicked(p)).toBe(true);
    await confirmSize(s.owner, p.id, "STANDARD", walkTicked(p));
    expect((await db.jobLineItem.findMany({ where: { jobId: job.id, name: { startsWith: "Extra sidewalk" } } })).map((l) => l.unitPriceCents)).toEqual([1500]);
  });
});

describe("4: an invoice linked to a job by hand", () => {
  it("moves to another of the client's jobs, or is unlinked; one made for its job stays", async () => {
    const s = await setup();
    const client = await db.client.create({ data: { businessId: s.bid, firstName: "Link", lastName: uid(), email: `${uid()}@example.com`, source: "MANUAL" } });
    const property = await db.property.create({ data: { businessId: s.bid, clientId: client.id, formatted: "9 Oak St SW, Calgary", normalized: uid() } });
    const job = (title: string, clientId = client.id) => db.job.create({ data: { businessId: s.bid, number: 900000 + n++, clientId, propertyId: property.id, kind: "ONE_OFF", title, billingType: "FIXED_PRICE", invoiceSchedule: "ON_COMPLETION", lineItems: { create: [{ name: title, quantity: 1, unitPriceCents: 4000, totalCents: 4000 }] } } });
    const a = await job("Yard cleanup"), b = await job("Gutters");
    const otherClient = await db.client.create({ data: { businessId: s.bid, firstName: "X", lastName: uid(), email: `${uid()}@example.com`, source: "MANUAL" } });
    const theirs = await job("Theirs", otherClient.id);
    const inv = await createCustomInvoice(s.owner, { clientId: client.id, subject: "Yard cleanup", lines: [{ name: "Yard cleanup", quantity: 2, unitPriceCents: 4000 }] });
    const where = async () => { const i = await db.invoice.findUniqueOrThrow({ where: { id: inv.id }, include: { lineItems: true } }); return [i.jobId, ...i.lineItems.map((l) => l.jobId), i.totalCents]; };

    await linkInvoiceToJob(s.owner, inv.id, a.id);
    await linkInvoiceToJob(s.owner, inv.id, b.id);
    expect(await where()).toEqual([b.id, b.id, 8000]);
    await expect(linkInvoiceToJob(s.owner, inv.id, theirs.id)).rejects.toThrow("isn't this client's");
    await linkInvoiceToJob(s.owner, inv.id, null);
    expect(await where()).toEqual([null, null, 8000]);
    expect(await db.activityEvent.count({ where: { entityId: inv.id, type: { in: ["invoice.linked", "invoice.unlinked"] } } })).toBe(3);

    const fixed = await invoiceFixedJob(s.owner, a.id); // made for its job: its lines are that job's price
    await expect(linkInvoiceToJob(s.owner, fixed.id, b.id)).rejects.toThrow("made for its job");
  });
});
