// What a client reads and sends from their own links: a refused approval keeps the form (it comes back as a message on
// its field, and changes nothing), and cars and other add-ons are on the price, the report email and the confirmations.
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/server/db";
import { renderMessage } from "@/server/email/outbox";
import { renderSms } from "@/server/email/sms-templates";
import { mintToken } from "@/server/tokens";

vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-forwarded-for": "10.9.9.9" }) }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Error(`REDIRECT ${to}`); } }));
const { clientApprove, clientRequestChanges } = await import("@/app/(public)/q/[token]/actions");
const { clientSignInvoice } = await import("@/app/(public)/i/[token]/actions");
const { hubPlanAddOn } = await import("@/app/(public)/hub/[token]/actions");

const t = Math.random().toString(36).slice(2, 10);
const form = (o: Record<string, string | string[]>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) for (const x of [v].flat()) f.append(k, x); return f; };
const redirectOf = async (p: Promise<unknown>) => { try { await p; return ""; } catch (e) { return decodeURIComponent(String((e as Error).message)).replace("REDIRECT ", ""); } };
let bid = "", clientId = "", propertyId = "", email = "", n = 1;

beforeAll(async () => {
  bid = (await db.business.create({ data: { slug: `cp-${t}`, name: "T" } })).id;
  email = `rae-${t}@example.test`;
  clientId = (await db.client.create({ data: { businessId: bid, firstName: "Rae", lastName: "Fox", email, source: "MANUAL" } })).id;
  propertyId = (await db.property.create({ data: { businessId: bid, clientId, formatted: `${t} Client Rd SW, Calgary`, normalized: `${t} client rd` } })).id;
});
afterAll(async () => { await db.emailMessage.deleteMany({ where: { businessId: bid } }); });

const quote = async (options: object[] = []) => {
  const q = await db.quote.create({ data: { businessId: bid, number: n++, clientId, status: "AWAITING_RESPONSE", title: "Fence", options, sentAt: new Date(), lineItems: { create: [{ name: "Fence", unitPriceCents: 9000, totalCents: 9000 }, { name: "Gate", unitPriceCents: 1000, totalCents: 1000, isOptional: true, isSelected: false }] } } });
  return { id: q.id, token: await mintToken(db, bid, "QUOTE", { quoteId: q.id, clientId }) };
};
const ink = async () => `data:image/png;base64,${(await sharp({ create: { width: 300, height: 120, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite([{ input: { create: { width: 120, height: 12, channels: 4, background: "#14213d" } } }]).png().toBuffer()).toString("base64")}`;

describe("quote approval", () => {
  it("refuses beside the box that is missing, and nothing is approved or signed", async () => {
    const q = await quote([{ key: "a", name: "Patch", recommended: false }, { key: "b", name: "Rebuild", recommended: true }]);
    expect(await clientApprove(form({ t: q.token, name: " ", option: "a" }))).toEqual({ error: "Type your name to approve", field: "name" });
    expect(await clientApprove(form({ t: q.token, name: "Rae" }))).toEqual({ error: "Choose one of the options to approve", field: "option" });
    expect(await clientApprove(form({ t: q.token, name: "Rae", option: "a", signature: "" }))).toMatchObject({ error: "Please sign in the box", field: "signature" });
    expect(await redirectOf(clientApprove(form({ t: q.token, name: "Rae", option: "gone", signature: "" })))).toContain("error=The options have changed"); // a page opened before they were edited
    expect(await db.quote.findUniqueOrThrow({ where: { id: q.id } })).toMatchObject({ status: "AWAITING_RESPONSE", chosenOption: null });
    expect(await db.signature.count({ where: { quoteId: q.id } })).toBe(0);
  });
  it("signed, it is approved with the extras ticked", async () => {
    const q = await quote();
    const gate = await db.quoteLineItem.findFirstOrThrow({ where: { quoteId: q.id, isOptional: true } });
    expect(await redirectOf(clientApprove(form({ t: q.token, name: "Rae", selected: gate.id, signature: await ink() })))).toBe(`/q/${q.token}?approved=1`);
    expect(await db.quote.findUniqueOrThrow({ where: { id: q.id } })).toMatchObject({ status: "APPROVED", totalCents: 10000, approvedByName: "Rae" });
    expect(await redirectOf(clientApprove(form({ t: q.token, name: "Rae", signature: await ink() })))).toContain("error="); // answered already: the page shows it
    expect(await db.signature.count({ where: { quoteId: q.id } })).toBe(1);
  });
  it("asking for changes keeps the form too", async () => {
    const q = await quote();
    expect(await clientRequestChanges(form({ t: q.token, message: " " }))).toEqual({ error: "Tell us what you’d like changed", field: "message" });
  });
});

it("an invoice sign-off without a signature is refused on its box", async () => {
  const inv = await db.invoice.create({ data: { businessId: bid, number: n++, clientId, status: "AWAITING_PAYMENT", subject: "Work", subtotalCents: 5000, totalCents: 5000, etransferRef: `T${t}` } });
  const token = await mintToken(db, bid, "INVOICE", { invoiceId: inv.id, clientId });
  expect(await clientSignInvoice(form({ t: token, name: "Rae", signature: "" }))).toMatchObject({ error: "Please sign in the box", field: "signature" });
  expect(await clientSignInvoice(form({ t: token, name: " ", signature: "" }))).toMatchObject({ error: "Type your name", field: "name" });
});

describe("add-ons", () => {
  const plan = (data: object = {}) => db.job.create({ data: {
    businessId: bid, number: n++, clientId, propertyId, kind: "SNOW_PLAN", title: "Every snowfall", billingType: "PER_VISIT", invoiceSchedule: "PER_SNOW_EVENT", snowBillingMode: "PER_PUSH", pricePerPushCents: 3000, iceMelt: true,
    lineItems: { create: [{ name: "Snow shovelling, every snowfall (per push)", unitPriceCents: 3000, totalCents: 3000, perVisit: true }, { name: "Clean off cars", quantity: 2, unitPriceCents: 1000, totalCents: 2000, perVisit: true }] }, ...data,
  } });
  it("the new-price email and text say what they booked, add-ons included", async () => {
    const job = await plan({ sizeHoldAt: new Date(), pendingPrice: { size: "LARGE", extraWalk: false, base: 4500, walk: 0 } });
    const { html } = await renderMessage({ template: "price.change", props: { jobId: job.id }, businessId: bid, to: email });
    expect(html.replace(/<!-- -->/g, "")).toContain("the price is $70 per snowfall instead of $55, ice melt and 2 cars cleaned off included.");
    expect(await renderSms("sms.price_change", { jobId: job.id }, { businessId: bid })).toContain("$70 per snowfall");
  });
  it("the all-done email says how many cars, and only the ones cleaned off", async () => {
    const job = await plan();
    const done = async (carsCleared: number | null) => {
      const v = await db.visit.create({ data: { businessId: bid, jobId: job.id, propertyId, scheduledDate: new Date("2026-11-27"), state: "COMPLETED", arrivedAt: new Date("2026-11-27T18:00:00Z"), completedAt: new Date("2026-11-27T18:24:00Z"), depthCm: 8, iceMeltApplied: true, carsCleared } });
      return (await renderMessage({ template: "visit.done", props: { visitId: v.id }, businessId: bid, to: email })).html;
    };
    const two = await done(null);
    for (const words of ["of snow cleared", "on site", "finished", "ice melt", "cars cleaned off"]) expect(two).toContain(words); // none dropped for want of room
    expect(await done(1)).toContain("car cleaned off");
    expect(await done(0)).not.toContain("cleaned off");
  });
  it("the client page says the number of cars in words", async () => {
    const job = await plan();
    const token = await mintToken(db, bid, "CLIENT_HUB", { clientId });
    const set = (cars: string) => redirectOf(hubPlanAddOn(form({ t: token, jobId: job.id, addon: "clearCars", on: "1", cars })));
    expect(await set("1")).toBe(`/hub/${token}?addon=1 car cleaned off each visit`);
    expect(await set("0")).toBe(`/hub/${token}?addon=no more cars cleaned off`);
  });
});
