// A push by hand leaves out plans that still have a visit to do; a custom invoice can be matched to a job afterwards;
// a Done tapped before the owner changed a plan's price, and sent after, is priced as it was when tapped (terms 3.6).
import { describe, expect, it, vi } from "vitest";
import { todayLocal, toDbDate } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { createCustomInvoice, linkInvoiceToJob } from "@/server/ops/invoices";
import { updatePlan } from "@/server/ops/jobs";
import { addPush, pushSize, startNewStorm } from "@/server/ops/storms";
import { transitionVisit } from "@/server/ops/visits";

vi.mock("@/server/forecast", async (orig) => ({ ...(await orig<typeof import("@/server/forecast")>()), forecast: async () => [] }));

let n = 0;
const uid = () => `${Date.now().toString(36)}${n++}${Math.random().toString(36).slice(2, 6)}`;

async function setup(plans: number) {
  const b = await db.business.create({ data: { slug: `t26-${uid()}`, name: "T" } });
  const u = await db.user.create({ data: { businessId: b.id, email: `${uid()}@example.com`, role: "OWNER" } });
  const season = await db.season.create({ data: { businessId: b.id, name: uid(), startsOn: toDbDate(todayLocal()), endsOn: toDbDate(todayLocal()), defaultTriggerCm: 5 } });
  const jobs: { id: string; propertyId: string }[] = [];
  for (let i = 0; i < plans; i++) {
    const client = await db.client.create({ data: { businessId: b.id, firstName: "Pat", lastName: "Lee", email: `${uid()}@example.com`, source: "PHONE" } });
    const property = await db.property.create({ data: { businessId: b.id, clientId: client.id, formatted: "5 Elm St SW, Calgary", normalized: uid() } });
    jobs.push(await db.job.create({ data: { businessId: b.id, number: i + 1, clientId: client.id, propertyId: property.id, seasonId: season.id, kind: "SNOW_PLAN", title: "Snow", billingType: "PER_VISIT", invoiceSchedule: "PER_SNOW_EVENT", snowBillingMode: "PER_PUSH", pricePerPushCents: 3000,
      lineItems: { create: [{ name: "Snow shovelling, every snowfall (per push)", quantity: 1, unitPriceCents: 3000, totalCents: 3000, perVisit: true }] } } }));
  }
  return { user: { id: u.id, businessId: b.id }, jobs, load: (id: string) => db.snowEvent.findUniqueOrThrow({ where: { id }, include: { season: true } }) };
}

describe("a push added by hand", () => {
  it("leaves out a plan that still has a visit to do, and is refused when every plan has one", async () => {
    const s = await setup(2);
    const { ev } = await startNewStorm(s.user, { forecastCm: 8 }, 8);
    const [a, b] = s.jobs;
    expect(await pushSize(await s.load(ev.id))).toBe(0);
    await expect(addPush(s.user, ev.id, { push: 2, visits: 0 })).rejects.toThrow("still has a visit to do");
    await expect(addPush(s.user, ev.id, { push: 2, visits: 2 })).rejects.toThrow("changed since you looked"); // an old page
    expect(await db.visit.count({ where: { snowEventId: ev.id } })).toBe(2);
    // One cleared: the push is for that one only.
    await transitionVisit(s.user, (await db.visit.findFirstOrThrow({ where: { jobId: a.id } })).id, "COMPLETED");
    expect(await pushSize(await s.load(ev.id))).toBe(1);
    expect(await addPush(s.user, ev.id, { push: 2, visits: 1 })).toBe(1);
    expect((await db.visit.findMany({ where: { jobId: a.id }, orderBy: { pushNumber: "asc" } })).map((v) => v.pushNumber)).toEqual([1, 2]);
    expect((await db.visit.findMany({ where: { jobId: b.id } })).map((v) => v.pushNumber)).toEqual([1]);
  });
});

describe("a custom invoice with no job", () => {
  it("can be linked to one of the client's jobs, and no money moves", async () => {
    const bid = await businessId();
    const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
    const mk = async () => {
      const client = await db.client.create({ data: { businessId: bid, firstName: "Link", lastName: uid(), email: `${uid()}@example.com`, source: "MANUAL" } });
      const property = await db.property.create({ data: { businessId: bid, clientId: client.id, formatted: "9 Oak St SW, Calgary", normalized: uid() } });
      const job = await db.job.create({ data: { businessId: bid, number: 900000 + Math.floor(Math.random() * 1e8), clientId: client.id, propertyId: property.id, kind: "ONE_OFF", title: "Yard cleanup", billingType: "FIXED_PRICE", invoiceSchedule: "ON_COMPLETION" } });
      return { client, job };
    };
    const mine = await mk(), other = await mk();
    const inv = await createCustomInvoice(owner, { clientId: mine.client.id, subject: "Yard cleanup", lines: [{ name: "Yard cleanup", quantity: 2, unitPriceCents: 4000 }] });
    const before = await db.invoice.findUniqueOrThrow({ where: { id: inv.id } });
    await expect(linkInvoiceToJob(owner, inv.id, other.job.id)).rejects.toThrow("isn't this client's");
    await linkInvoiceToJob(owner, inv.id, mine.job.id);
    const after = await db.invoice.findUniqueOrThrow({ where: { id: inv.id }, include: { lineItems: true } });
    expect(after).toMatchObject({ jobId: mine.job.id, status: before.status, subtotalCents: before.subtotalCents, totalCents: 8000, amountPaidCents: 0 });
    expect(after.lineItems.map((l) => [l.jobId, l.totalCents])).toEqual([[mine.job.id, 8000]]);
    expect(await db.activityEvent.count({ where: { entityId: inv.id, type: "invoice.linked", jobId: mine.job.id } })).toBe(1);
    // Linked by hand: it can be moved to another of the client's jobs (left34-billing.test.ts).
    const second = await db.job.create({ data: { businessId: bid, number: 900000 + Math.floor(Math.random() * 1e8), clientId: mine.client.id, propertyId: mine.job.propertyId, kind: "ONE_OFF", title: "Other", billingType: "FIXED_PRICE", invoiceSchedule: "ON_COMPLETION" } });
    await linkInvoiceToJob(owner, inv.id, second.id);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: inv.id } })).jobId).toBe(second.id);
  });
});

describe("a Done sent late, after the owner changed the plan's price", () => {
  const storm = async (s: Awaited<ReturnType<typeof setup>>) => {
    const season = await db.season.findFirstOrThrow({ where: { businessId: s.user.businessId } });
    const ev = await db.snowEvent.create({ data: { businessId: s.user.businessId, seasonId: season.id, number: 1, name: "S", status: "ACTIVE", measuredCm: 8 } });
    return (job: { id: string; propertyId: string }, pushNumber = 1) => db.visit.create({ data: { businessId: s.user.businessId, jobId: job.id, propertyId: job.propertyId, snowEventId: ev.id, pushNumber, scheduledDate: toDbDate(todayLocal()) } });
  };
  const sum = async (id: string) => (await db.visitCharge.findMany({ where: { visitId: id } })).reduce((t, c) => t + c.totalCents, 0);
  const H = 3_600_000;

  it("keeps the price in force when it was tapped; the next visit is at the new one", async () => {
    const s = await setup(2), visit = await storm(s);
    const [a, b] = s.jobs;
    const va = await visit(a), vb = await visit(b);
    await updatePlan(s.user, a.id, { pricePerPushCents: 4500 });
    await updatePlan(s.user, a.id, { pricePerPushCents: 5000 }); // changed twice since: still what it was at the tap
    await transitionVisit(s.user, va.id, "COMPLETED", { agoMs: 3 * H, iceMeltApplied: false });
    expect(await sum(va.id)).toBe(3000);
    const next = await visit(a, 2);
    await transitionVisit(s.user, next.id, "COMPLETED", { iceMeltApplied: false });
    expect(await sum(next.id)).toBe(5000);
    // An extra sidewalk the owner added since isn't on it either.
    await updatePlan(s.user, b.id, { extraWalk: true });
    await transitionVisit(s.user, vb.id, "COMPLETED", { agoMs: 3 * H, iceMeltApplied: false });
    expect(await sum(vb.id)).toBe(3000);
    const nextB = await visit(b, 2);
    await transitionVisit(s.user, nextB.id, "COMPLETED", { iceMeltApplied: false });
    expect(await sum(nextB.id)).toBe(4000);
  });
});
