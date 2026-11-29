// The owner's forms: a refused save comes back as a message on its field (KeepForm keeps the rest) and changes nothing;
// a good one still redirects. Plus the rules that refuse: times, phone numbers, blank numbers, field names; and what the
// billing run picks up.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/server/db";
import { toDbDate } from "@/server/dates";

const owner = vi.hoisted(() => ({ current: null as null | { id: string; businessId: string; role: string; email: string } }));
vi.mock("@/server/auth", () => ({ requireOwner: async () => owner.current, currentOwner: async () => owner.current }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Error(`REDIRECT ${to}`); }, notFound: () => { throw new Error("NOT FOUND"); } }));

const { saveClient } = await import("@/server/clients");
const { importClients } = await import("@/server/ops/client-import");
const { billingRun } = await import("@/server/ops/invoices");
const { createField, updateField } = await import("@/server/ops/fields");
const { callLog, clientSave } = await import("@/app/(owner)/client-actions");
const { textStart } = await import("@/app/(owner)/text-actions");
const { collectPayments, invoiceCustom, jobCreateFull, jobUpdate, requestCreate } = await import("@/app/(owner)/work2-actions");
const { recurringCreate } = await import("@/app/(owner)/recurring-actions");
const { planCreate, planUpdate } = await import("@/app/(owner)/work-actions");
const { invoiceUpdate, paymentRecord } = await import("@/app/(owner)/billing-actions");
const { taskSave } = await import("@/app/(owner)/schedule-actions");
const { serviceSave } = await import("@/app/(owner)/settings/price-book/actions");
const { saveAutomations, saveMissedCalls, saveReviews, saveRouteSettings, saveSnowPricing, saveTax } = await import("@/app/(owner)/settings/actions");

const t = Math.random().toString(36).slice(2, 10);
const form = (o: Record<string, string | string[]>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) for (const x of [v].flat()) f.append(k, x); return f; };
const went = async (p: Promise<unknown>) => { try { return { returned: await p }; } catch (e) { return decodeURIComponent(String((e as Error).message)); } };
let bid = "", clientId = "", propertyId = "";
const line = { lineName: "Wash", lineDesc: "", lineQty: "1", linePrice: "20" };

beforeAll(async () => {
  const b = await db.business.create({ data: { slug: `kept-${t}`, name: `Kept ${t}`, phone: "4035550100" } });
  bid = b.id;
  const u = await db.user.create({ data: { businessId: bid, email: `kept-${t}@example.com`, name: "Owner", role: "OWNER" } });
  owner.current = { id: u.id, businessId: bid, role: "OWNER", email: u.email };
  await db.season.create({ data: { businessId: bid, name: "S", startsOn: toDbDate("2020-01-01"), endsOn: toDbDate("2090-01-01"), defaultTriggerCm: 2 } });
  clientId = await saveClient(owner.current, { firstName: "Kay", lastName: t, emails: [{ address: `kay-${t}@example.com`, label: "Main" }], property: { formatted: `1 Kept St ${t}` } });
  propertyId = (await db.property.findFirstOrThrow({ where: { clientId } })).id;
});
afterAll(async () => {
  const where = { businessId: bid };
  await db.emailMessage.deleteMany({ where });
  await db.payment.deleteMany({ where });
  await db.visitCharge.deleteMany({ where });
  await db.invoice.deleteMany({ where });
  await db.visit.deleteMany({ where });
  await db.job.deleteMany({ where });
  await db.request.deleteMany({ where });
  await db.task.deleteMany({ where });
  await db.callLog.deleteMany({ where });
  await db.property.deleteMany({ where });
  await db.client.deleteMany({ where });
  await db.customField.deleteMany({ where });
  await db.service.deleteMany({ where });
  await db.season.deleteMany({ where });
  await db.user.deleteMany({ where });
  await db.business.delete({ where: { id: bid } }).catch(() => {});
});

describe("refused on its field, nothing saved", () => {
  const job = () => ({ clientId, propertyId, title: "Windows", ...line });
  const cases: [string, () => Promise<unknown>, string][] = [
    ["client", () => clientSave(form({ payload: JSON.stringify({ firstName: " " }) })), "firstName"],
    ["request", () => requestCreate(form({ clientId, title: " " })), "title"],
    ["call", () => callLog(form({ number: "12", notes: "x" })), "number"],
    ["call length", () => callLog(form({ number: "4035550199", duration: "-1" })), "duration"],
    ["message", () => textStart(form({ number: "12" })), "number"],
    ["job with no line", () => jobCreateFull(form({ ...job(), lineName: " " })), "lineName:0"],
    ["job title", () => jobCreateFull(form({ ...job(), title: " " })), "title"],
    ["job that ends before it starts", () => jobCreateFull(form({ ...job(), date: "2031-05-01", startTime: "15:00", endTime: "14:00" })), "endTime"],
    ["the second line's quantity", () => jobCreateFull(form({ ...job(), lineName: ["Wash", "Rinse"], lineDesc: ["", ""], lineQty: ["1", "0"], linePrice: ["20", "5"] })), "lineQty:1"],
    ["recurring job that ends before it starts", () => recurringCreate(form({ ...job(), freq: "WEEKLY", startsOn: "2031-05-01", billing: "PER_VISIT", invoiceWhen: "MONTHLY", startTime: "15:00", endTime: "14:00" })), "endTime"],
    ["recurring job's invoice day", () => recurringCreate(form({ ...job(), freq: "WEEKLY", startsOn: "2031-05-01", billing: "PER_VISIT", invoiceWhen: "MONTHLY", invoiceDay: "31" })), "invoiceDay"],
    ["season plan with no price", () => planCreate(form({ clientId, propertyId, price: "30", mode: "SEASONAL", seasonPrice: "" })), "seasonPrice"],
    ["plan with no price per push", () => planCreate(form({ clientId, propertyId, price: "", mode: "PER_PUSH" })), "price"],
    ["plan's depths", () => planCreate(form({ clientId, propertyId, price: "30", mode: "PER_PUSH", tiersShown: "1", tierCm: "0", tierAdd: "5" })), "tierCm"],
    ["invoice with no line", () => invoiceCustom(form({ clientId, subject: "x", lineName: "" })), "lineName:0"],
    ["task", () => taskSave(form({ title: "Salt", date: "2031-05-01", startTime: "15:00", endTime: "14:00" })), "endTime"],
    ["task title", () => taskSave(form({ title: " " })), "title"],
    ["price book", () => serviceSave(form({ name: " ", category: "OTHER", pricingMode: "QUOTE", unit: "EACH" })), "name"],
    ["price book price", () => serviceSave(form({ name: "Z", category: "OTHER", pricingMode: "FIXED", price: "", unit: "EACH" })), "price"],
  ];
  it.each(cases)("%s", async (_n, act, field) => {
    expect(await went(act())).toMatchObject({ returned: { field, error: expect.any(String) } });
  });
  it("made nothing", async () => {
    const where = { businessId: bid };
    expect([await db.job.count({ where }), await db.request.count({ where }), await db.invoice.count({ where }), await db.task.count({ where }), await db.callLog.count({ where }), await db.service.count({ where })]).toEqual([0, 0, 0, 0, 0, 0]);
  });
  it("a client with no property is told, not sent to an error page", async () => {
    expect(await went(jobCreateFull(form({ ...job(), propertyId: "" })))).toMatchObject({ returned: { error: "Add a property for this client first" } });
  });

  it("job edit, plan edit, invoice edit and payments: refused, then a good save goes through", async () => {
    const jobId = String(await went(jobCreateFull(form({ ...job(), date: "2031-05-01", startTime: "14:00", endTime: "15:00" })))).split("/jobs/")[1];
    expect(await went(jobUpdate(form({ id: jobId, title: " ", instructions: "kept" })))).toMatchObject({ returned: { field: "title" } });
    expect(await went(jobUpdate(form({ id: jobId, title: "Windows", lineName: "" })))).toMatchObject({ returned: { field: "lineName:0" } });
    expect((await db.job.findUniqueOrThrow({ where: { id: jobId } })).instructions).toBeNull();
    expect(await went(jobUpdate(form({ id: jobId, title: "Windows", instructions: "kept" })))).toBe(`REDIRECT /jobs/${jobId}`);

    const planId = String(await went(planCreate(form({ clientId, propertyId, price: "30", mode: "PER_PUSH" })))).split("/jobs/")[1];
    const plan = { id: planId, back: `/jobs/${planId}`, mode: "PER_PUSH" };
    expect(await went(planUpdate(form({ ...plan, price: "" })))).toMatchObject({ returned: { field: "price" } });
    expect(await went(planUpdate(form({ ...plan, price: "41", triggerCm: "2.5" })))).toMatchObject({ returned: { field: "triggerCm" } });
    expect(await went(planUpdate(form({ ...plan, price: "41", clearCars: "x" })))).toMatchObject({ returned: { field: "clearCars" } });
    expect((await db.job.findUniqueOrThrow({ where: { id: planId } })).pricePerPushCents).toBe(3000);
    expect(await went(planUpdate(form({ ...plan, price: "41" })))).toBe(`REDIRECT /jobs/${planId}?saved=1`);

    const invId = String(await went(invoiceCustom(form({ clientId, subject: "Tidy", ...line })))).split("/invoices/")[1];
    const edit = { id: invId, ...line, lineId: "", lineDate: "", paymentTerms: "NET_7" };
    expect(await went(invoiceUpdate(form({ ...edit, discount: "99" })))).toMatchObject({ returned: { field: "discount" } });
    expect(await went(invoiceUpdate(form({ ...edit, lineName: "" })))).toMatchObject({ returned: { field: "lineName:0" } });
    expect(await went(invoiceUpdate(form({ ...edit, discount: "", message: "hi" })))).toBe(`REDIRECT /invoices/${invId}`);

    const pay = { invoiceId: invId, back: `/invoices/${invId}`, method: "CASH" };
    expect(await went(paymentRecord(form({ ...pay, amount: "50" })))).toMatchObject({ returned: { field: "amount" } });
    expect(await went(paymentRecord(form({ ...pay, amount: "" })))).toMatchObject({ returned: { field: "amount" } });
    expect(await went(collectPayments(form({ clientId, invoiceId: invId, [`amount_${invId}`]: "50" })))).toMatchObject({ returned: { field: `amount_${invId}` } });
    expect(await db.payment.count({ where: { businessId: bid } })).toBe(0);
    expect(await went(paymentRecord(form({ ...pay, amount: "5" })))).toBe(`REDIRECT /invoices/${invId}?paid=1`);
  });
});

describe("phone numbers", () => {
  const phones = (number: string) => [{ number, label: "Mobile", sms: true }];
  it("one that can't be a number is refused on its box; one saved before stays; an import keeps what it finds", async () => {
    const u = owner.current!, base = { firstName: "Pat", lastName: t };
    await expect(saveClient(u, { ...base, phones: [...phones("403 555 0101"), ...phones("12")] })).rejects.toMatchObject({ field: "phone:1" });
    await expect(saveClient(u, { ...base, contacts: [{ firstName: "Al", phone: "12" }] })).rejects.toMatchObject({ field: "contactPhone:0" });
    const id = await saveClient(u, { ...base, phones: phones("(403) 555-0101") });
    expect((await db.client.findUniqueOrThrow({ where: { id } })).phone).toBe("+14035550101");
    expect(await importClients(u, `First name,Phone\nImp${t},403-555-9876 x12`)).toMatchObject({ created: 1, errors: [] });
    const old = await db.client.findFirstOrThrow({ where: { businessId: bid, firstName: `Imp${t}` } });
    await saveClient(u, { firstName: old.firstName, lastName: "Edited", phones: phones("403-555-9876 x12") }, old.id);
    await expect(saveClient(u, { firstName: old.firstName, phones: phones("403-555-9876 x13") }, old.id)).rejects.toMatchObject({ field: "phone:0" });
  });
});

describe("settings", () => {
  const reviews = { reviewDelayHours: "24", referralReward: "10", referralDiscount: "0", reviewCapMonths: "6", reviewRatedMonths: "12", reviewFollowUpDays: "5" };
  it("a blanked number is refused on its box, never quietly put back", async () => {
    for (const k of Object.keys(reviews)) expect(await went(saveReviews(form({ ...reviews, [k]: "" })))).toMatchObject({ returned: { field: k } });
    expect(await went(saveReviews(form({ ...reviews, reviewCapMonths: "7" })))).toBe("REDIRECT /settings/reviews?saved=1");
    for (const k of ["quoteFollowUpDays", "quoteFollowUp2Days", "lateFeeDays"]) expect(await went(saveAutomations(form({ back: "/settings/quotes", [k]: "" })))).toMatchObject({ returned: { field: k } });
    expect(await went(saveAutomations(form({ back: "/settings/quotes", keys: "quoteFollowUp" })))).toBe("REDIRECT /settings/quotes?saved=1"); // not on the form: kept
    expect(await went(saveMissedCalls(form({ missedCallFromHour: "", missedCallToHour: "20" })))).toMatchObject({ returned: { field: "missedCallFromHour" } });
    expect(await went(saveMissedCalls(form({ missedCallFromHour: "9", missedCallToHour: "9" })))).toMatchObject({ returned: { field: "missedCallToHour" } });
    expect(await went(saveRouteSettings(form({ serviceMinutes: "" })))).toMatchObject({ returned: { field: "serviceMinutes" } });
    expect(await went(saveSnowPricing(form({ returnVisitPct: "" })))).toMatchObject({ returned: { field: "returnVisitPct" } });
    expect(await went(saveTax(form({ taxRate: "", terms: "NET_7" })))).toMatchObject({ returned: { field: "taxRate" } });
  });
  it("two custom fields for the same thing can't share a name", async () => {
    const u = owner.current!, f = (name: string, appliesTo = "CLIENT") => createField(u, { name, appliesTo, type: "TEXT" });
    await f("Lock_box"); await f("LockXbox"); await f("Gate");
    await expect(f(" lock_BOX ")).rejects.toMatchObject({ field: "name" });
    await f("Lock_box", "PROPERTY");
    const gate = await db.customField.findFirstOrThrow({ where: { businessId: bid, name: "Gate" } });
    await expect(updateField(u, gate.id, { name: "lock_box", showCrew: false })).rejects.toMatchObject({ field: "name" });
    await updateField(u, gate.id, { name: "GATE", showCrew: true });
    await db.customField.update({ where: { id: gate.id }, data: { archivedAt: new Date() } });
    await expect(f("gate")).rejects.toThrow("archived");
  });
});

describe("billing run", () => {
  it("drafts a finished fixed-price job too, but not one where nothing was done", async () => {
    const mk = async (n: number, state: "COMPLETED" | "SKIPPED" | "SCHEDULED") => (await db.job.create({ data: {
      businessId: bid, number: n, clientId, propertyId, kind: "ONE_OFF", title: `Fixed ${n}`, billingType: "FIXED_PRICE", totalCents: 45_000,
      lineItems: { create: [{ name: "Fence", unitPriceCents: 45_000, totalCents: 45_000, perVisit: false }] }, visits: { create: [{ businessId: bid, propertyId, state }] },
    } })).id;
    const done = await mk(9001, "COMPLETED"), skipped = await mk(9002, "SKIPPED"), open = await mk(9003, "SCHEDULED");
    expect(await billingRun(owner.current!)).toBe(1);
    expect(await db.invoice.findMany({ where: { jobId: { in: [done, skipped, open] } }, select: { jobId: true, status: true, totalCents: true } })).toEqual([{ jobId: done, status: "DRAFT", totalCents: 45_000 }]);
    expect(await billingRun(owner.current!)).toBe(0);
  });
});
