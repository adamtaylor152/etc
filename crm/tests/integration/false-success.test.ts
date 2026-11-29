// Actions that used to say it worked when nothing had happened: emails to a client with no email address, a bulk change
// with nothing chosen, and signing an invoice that is closed. Each is refused, and changes nothing.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { addDays, dateOnly, todayLocal, toDbDate } from "@/server/dates";
import { businessId, db } from "@/server/db";

const owner = vi.hoisted(() => ({ current: null as null | { id: string; businessId: string; role: string; email: string } }));
vi.mock("@/server/auth", () => ({ requireOwner: async () => owner.current, currentOwner: async () => owner.current }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Error(`REDIRECT ${to}`); }, notFound: () => { throw new Error("NOT FOUND"); } }));

const { bulkSchedule } = await import("@/app/(owner)/schedule-actions");
const { sendHubLink, quoteSend } = await import("@/app/(owner)/quote-actions");
const { requestPhotos } = await import("@/app/(owner)/photo-actions");
const { invoiceSend, sendDrafts } = await import("@/app/(owner)/billing-actions");
const { sendRenewals } = await import("@/app/(owner)/work-actions");
const { signInPerson } = await import("@/app/(owner)/signature-actions");
const { routeSplit } = await import("@/app/(owner)/route-actions");
const { clientSignInvoice } = await import("@/app/(public)/i/[token]/actions");
const { hubOrder, hubSetAutoPay } = await import("@/app/(public)/hub/[token]/actions");
const { createCustomInvoice, setBadDebt } = await import("@/server/ops/invoices");
const { createQuote } = await import("@/server/ops/quotes");
const { dayProgress } = await import("@/server/runner");
const { renewalSeason } = await import("@/server/ops/jobs");
const { mintToken } = await import("@/server/tokens");

let bid = "", n = 0;
const tag = `fs${Date.now().toString(36)}`;
const number = () => 1_000_000 + Math.floor(Math.random() * 1_000_000_000);
const form = (o: Record<string, string | string[]>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) for (const x of [v].flat()) f.append(k, x); return f; };
const redirectOf = async (p: Promise<unknown>) => { try { await p; return ""; } catch (e) { return decodeURIComponent(String((e as Error).message)).replace("REDIRECT ", ""); } };
const client = async (email = "") => {
  const at = `${++n} ${tag} Rd SW, Calgary`;
  const c = await db.client.create({ data: { businessId: bid, firstName: "Fay", lastName: `${tag}${n}`, email, source: "MANUAL" } });
  const p = await db.property.create({ data: { businessId: bid, clientId: c.id, formatted: at, normalized: at.toLowerCase(), geocodeSource: "NONE", isDefault: true } });
  return { ...c, propertyId: p.id };
};
const visit = async (date = addDays(todayLocal(), 40)) => {
  const c = await client();
  const job = await db.job.create({ data: { businessId: bid, number: number(), clientId: c.id, propertyId: c.propertyId, kind: "ONE_OFF", title: "Windows", billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT" } });
  return db.visit.create({ data: { businessId: bid, jobId: job.id, propertyId: c.propertyId, scheduledDate: toDbDate(date), anytime: true, source: "MANUAL" } });
};
const dayOf = async (id: string) => dateOnly((await db.visit.findUniqueOrThrow({ where: { id } })).scheduledDate);
const invoice = (c: { id: string }) => createCustomInvoice(owner.current!, { clientId: c.id, propertyId: null, jobId: null, subject: "Work", lines: [{ name: "Work", quantity: 1, unitPriceCents: 5000 }] });

beforeAll(async () => {
  process.env.MEDIA_SIGNING_SECRET ||= "dev-secret-for-local-preview-only";
  bid = await businessId();
  const u = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
  owner.current = { id: u.id, businessId: bid, role: "OWNER", email: u.email };
});

describe("bulk schedule", () => {
  const back = "/schedule/bulk?from=2030-01-01&to=2030-01-01";
  const bulk = (o: Record<string, string | string[]>) => redirectOf(bulkSchedule(form({ back, moveTo: "", shift: "0", assign: "keep", ...o })));
  it("refuses with nothing chosen, nothing ticked or a bad field, and changes nothing", async () => {
    const v = await visit(), before = await dayOf(v.id), item = `visit:${v.id}`;
    await db.visitAssignee.create({ data: { visitId: v.id, userId: owner.current!.id } });
    expect(await bulk({ item, notify: "on" })).toBe(`${back}&error=Choose a day or a person first.`);
    expect(await bulk({ item, assign: "" })).toContain("Choose a day or a person first.");
    expect(await redirectOf(bulkSchedule(form({ item })))).toBe("/schedule/bulk?error=Choose a day or a person first.");
    expect(await bulk({ shift: "1" })).toContain("Tick at least one item first.");
    expect(await bulk({ item, moveTo: "soon" })).toContain("Check the day.");
    expect(await bulk({ item, moveTo: "2030-13-45" })).toContain("Check the day.");
    expect(await bulk({ item, shift: "lots" })).toContain("Check the day.");
    expect(await bulk({ item, moveTo: addDays(todayLocal(), 50), shift: "1" })).toContain("not both");
    expect(await bulk({ item, assign: "nobody-like-that" })).toContain("isn’t on the team");
    expect(await dayOf(v.id)).toBe(before);
    expect(await db.visitAssignee.count({ where: { visitId: v.id } })).toBe(1);
  });
  it("counts only what changed", async () => {
    const [a, b] = [await visit(), await visit(addDays(todayLocal(), 41))];
    const item = [a, b].map((v) => `visit:${v.id}`), moveTo = (await dayOf(b.id))!;
    expect(await bulk({ item, moveTo })).toBe(`${back}&done=1`);
    expect(await dayOf(a.id)).toBe(moveTo);
    expect(await bulk({ item, moveTo })).toBe(`${back}&done=0`);
    expect(await bulk({ item, assign: owner.current!.id })).toBe(`${back}&done=2`);
    expect(await bulk({ item, shift: "1", assign: "none" })).toBe(`${back}&done=2`);
    expect(await db.visitAssignee.count({ where: { visitId: { in: [a.id, b.id] } } })).toBe(0);
  });
  it("a route split with nobody ticked is refused", async () => {
    expect(await redirectOf(routeSplit(form({ back: "/routes?date=2030-01-01", date: "2030-01-01" })))).toBe("/routes?date=2030-01-01&error=Tick at least one person first.");
  });
});

describe("no email address", () => {
  it("the page link, photo request, quote and invoice are refused; with an email they go", async () => {
    const c = await client();
    expect(await redirectOf(sendHubLink(form({ clientId: c.id })))).toBe(`/clients/${c.id}?error=Fay has no email address. Add one first.`);
    const r = await db.request.create({ data: { businessId: bid, number: number(), clientId: c.id, source: "MANUAL", title: "x", services: [], estimateText: "Quote" } });
    expect(await redirectOf(requestPhotos(form({ requestId: r.id, back: `/requests/${r.id}` })))).toContain(`/requests/${r.id}?error=Fay has no email`);
    const q = await createQuote(owner.current!, { clientId: c.id, title: "Yard", lines: [{ name: "Yard", quantity: 1, unitPriceCents: 1000, isOptional: false, isSelected: true }] });
    expect(await redirectOf(quoteSend(form({ id: q.id, back: `/quotes/${q.id}` })))).toContain("error=Fay has no email");
    expect((await db.quote.findUniqueOrThrow({ where: { id: q.id } })).status).toBe("DRAFT");
    const i = await invoice(c), good = await invoice(await client(`${tag}ok@example.test`));
    expect(await redirectOf(invoiceSend(form({ id: i.id, back: `/invoices/${i.id}` })))).toContain("error=Fay has no email address. Add one first, or mark the invoice sent.");
    // A run with one that can't go sends none of them.
    expect(await redirectOf(sendDrafts(form({ id: [good.id, i.id], back: "/billing" })))).toContain(`Nothing was sent: no email address for #${i.number}.`);
    expect(await db.invoice.count({ where: { id: { in: [i.id, good.id] }, status: "DRAFT" } })).toBe(2);
    expect(await db.emailMessage.count({ where: { clientId: c.id } })).toBe(0);
    expect(await redirectOf(sendDrafts(form({ id: good.id, back: "/billing" })))).toBe("/billing?sent=1");

    await db.client.update({ where: { id: c.id }, data: { email: `${tag}@example.test` } });
    expect(await redirectOf(sendHubLink(form({ clientId: c.id })))).toBe(`/clients/${c.id}?hub=sent`);
    expect(await db.emailMessage.count({ where: { clientId: c.id, template: "hub.link", to: `${tag}@example.test` } })).toBe(1);
  });

  it("renewal emails are counted once, and only for clients who can get one", async () => {
    const year = Number(todayLocal().slice(0, 4));
    const old = await db.season.create({ data: { businessId: bid, name: `Old ${tag}`, startsOn: toDbDate(`${year - 30}-10-01`), endsOn: toDbDate(`${year - 29}-04-30`) } });
    if (!(await renewalSeason(bid))) await db.season.create({ data: { businessId: bid, name: `Next ${tag}`, startsOn: toDbDate(`${year + 1}-10-01`), endsOn: toDbDate(`${year + 2}-04-30`) } });
    for (const email of ["", `${tag}r@example.test`]) {
      const c = await client(email);
      await db.job.create({ data: { businessId: bid, number: number(), clientId: c.id, propertyId: c.propertyId, seasonId: old.id, kind: "SNOW_PLAN", title: "Every snowfall", billingType: "PER_VISIT", invoiceSchedule: "PER_SNOW_EVENT" } });
    }
    await redirectOf(sendRenewals());
    expect(await db.emailMessage.count({ where: { template: "plan.renewal", to: `${tag}r@example.test` } })).toBe(1);
    expect(await redirectOf(sendRenewals())).toBe("/snow?renewals=0");
  });

  it("a client with no email can still order from their page", async () => {
    const c = await client();
    const token = await mintToken(db, bid, "CLIENT_HUB", { clientId: c.id });
    const res = await hubOrder(token, { propertyId: c.propertyId, services: ["Something else"], plan: "", payment: "Cash", date: "", notes: "Fence", acceptTerms: true });
    expect(res).toMatchObject({ ok: true });
    expect((res as { next: string }).next).not.toContain("confirmation");
    expect(await db.request.count({ where: { clientId: c.id } })).toBe(1);
    const told = await db.emailMessage.findMany({ where: { clientId: c.id } });
    expect(told.every((m) => m.template === "owner.new_booking" && m.replyTo === null)).toBe(true);
  });

  it("automatic payments with no card say so", async () => {
    const c = await client();
    const token = await mintToken(db, bid, "CLIENT_HUB", { clientId: c.id });
    expect(await redirectOf(hubSetAutoPay(form({ t: token, on: "1" })))).toBe(`/hub/${token}?error=Save a card first.`);
  });
});

describe("a written-off invoice", () => {
  it("can't be signed, by the client or in person", async () => {
    const c = await client(`${tag}w@example.test`), i = await invoice(c);
    await db.invoice.update({ where: { id: i.id }, data: { status: "AWAITING_PAYMENT" } });
    await setBadDebt(owner.current!, i.id, true);
    const token = await mintToken(db, bid, "INVOICE", { invoiceId: i.id, clientId: c.id });
    const sign = { name: "Fay", signature: "data:image/png;base64,AAAA" };
    expect(await redirectOf(clientSignInvoice(form({ t: token, ...sign })))).toBe(`/i/${token}?error=This invoice is closed, so there’s nothing to sign.`);
    expect(await redirectOf(signInPerson(form({ kind: "invoice", id: i.id, ...sign })))).toBe(`/invoices/${i.id}?error=This invoice is closed, so it can’t be signed.`);
    expect(await db.signature.count({ where: { invoiceId: i.id } })).toBe(0);
  });
});

describe("Home's route rows", () => {
  it("a skipped stop isn't done, and the rows cover every visit, whoever has it", async () => {
    const date = addDays(todayLocal(), 300 + Math.floor(Math.random() * 5000));
    const gone = await db.user.create({ data: { businessId: bid, email: `${tag}@gone.test`, name: "Gone", role: "CREW", active: false } });
    const [a, b] = [await visit(date), await visit(date), await visit(date)];
    await db.visit.update({ where: { id: a.id }, data: { state: "SKIPPED" } });
    await db.visit.update({ where: { id: b.id }, data: { state: "COMPLETED" } });
    await db.visitAssignee.createMany({ data: [{ visitId: a.id, userId: gone.id }, { visitId: b.id, userId: owner.current!.id }] });
    const rows = await dayProgress(bid, date);
    expect(rows.map((r) => [r.id, r.done, r.total])).toEqual(expect.arrayContaining([[gone.id, 0, 1], [owner.current!.id, 1, 1], ["none", 0, 1]]));
    expect(rows.reduce((t, r) => t + r.total, 0)).toBe(3);
  });
});
