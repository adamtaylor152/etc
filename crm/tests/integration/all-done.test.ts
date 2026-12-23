// Against a real database: the "all done" email stands in for the invoice email, a fixed price is invoiced when its last
// visit is done, and tips are shared between the crew assigned to the work (in a business of its own).
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { saveImage } from "@/server/media";
import { todayLocal, toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { attachmentsFor, renderMessage } from "@/server/email/outbox";
import { createCustomInvoice, recordPayment, sendInvoice, invoiceUnbilled, invoiceFixedJob } from "@/server/ops/invoices";
import { syncStripeRefund } from "@/server/ops/refunds";
import { tipsByPerson } from "@/server/ops/tips";
import { transitionVisit } from "@/server/ops/visits";
import { renderSms } from "@/server/email/sms-templates";
import { viewMessage } from "@/server/ops/job-messages";

const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

async function setup(opts: { fixed?: boolean; settings?: object; visits?: number; billing?: boolean } = {}) {
  const t = tag();
  const biz = await db.business.create({ data: { slug: `ad-${t}`, name: "T", settings: opts.settings ?? {} } });
  const user = (n: string) => db.user.create({ data: { businessId: biz.id, email: `${n}-${t}@example.test`, name: n } });
  const [owner, max, ana] = [await user("owner"), await user("max"), await user("ana")];
  const client = await db.client.create({ data: { businessId: biz.id, firstName: "Dana", lastName: "Fox", email: `dana-${t}@example.test`, source: "MANUAL", ...(opts.billing ? { contacts: { create: { businessId: biz.id, firstName: "Books", email: `books-${t}@example.test`, isBilling: true } } } : {}) } });
  const property = await db.property.create({ data: { businessId: biz.id, clientId: client.id, formatted: `${t} Done Rd SW, Calgary`, normalized: `${t} done rd sw calgary` } });
  const job = await db.job.create({ data: { businessId: biz.id, number: 1, clientId: client.id, propertyId: property.id, kind: "ONE_OFF", title: "Snow shovelling", billingType: opts.fixed ? "FIXED_PRICE" : "PER_VISIT", invoiceSchedule: opts.fixed ? "ON_COMPLETION" : "AFTER_EACH_VISIT", totalCents: opts.fixed ? 4500 : null, lineItems: { create: { name: "Driveway", quantity: 1, unitPriceCents: 4500, totalCents: 4500, perVisit: true } } } });
  const visits = [];
  for (let i = 0; i < (opts.visits ?? 1); i++) visits.push(await db.visit.create({ data: { businessId: biz.id, jobId: job.id, propertyId: property.id, scheduledDate: toDbDate(todayLocal()), assignees: { create: [{ userId: max.id }, { userId: ana.id }] } } }));
  const mail = (template: string) => db.emailMessage.findMany({ where: { businessId: biz.id, template } });
  return { biz, owner, max, ana, client, job, visits, mail };
}

describe("the all done email", () => {
  it("stands in for the invoice: one email with the video, the charges, tips and a pay button; the invoice itself waits for payment or the office", async () => {
    const s = await setup();
    const png = (c: string) => sharp({ create: { width: 400, height: 300, channels: 3, background: c } }).png().toBuffer();
    for (const [kind, c] of [["BEFORE", "#ffffff"], ["AFTER", "#333333"]] as const) await saveImage(s.biz.id, { bytes: await png(c), contentType: "image/png" }, { kind, uploadedByType: "USER", sharedWithClient: true, visitId: s.visits[0].id });
    await transitionVisit(s.owner, s.visits[0].id, "COMPLETED", { depthCm: 8 });
    const inv = await db.invoice.findFirstOrThrow({ where: { businessId: s.biz.id } });
    expect(inv).toMatchObject({ status: "AWAITING_PAYMENT", totalCents: 4500 });
    const [m] = await s.mail("visit.done");
    expect(m).toMatchObject({ to: s.client.email, priority: 3 });
    expect(await s.mail("invoice.sent")).toHaveLength(0);
    const { html } = await renderMessage(m);
    expect(html).toContain("All done, <!-- -->Dana");
    expect(html).toMatch(/api\/before-after\/[^"]+\.gif\?sig=/);
    expect(html).toContain("$45");
    for (const [pct, amount] of [[15, "$7"], [25, "$11"], [35, "$16"]]) { expect(html).toContain(`?tip=${pct}#pay`); expect(html).toContain(`>${amount}<`); }
    expect(await attachmentsFor(m)).toHaveLength(0); // no PDF while it's unpaid: it says how to e-Transfer, which skips the tip
    // The office sends it by hand: it goes, even while that email waits.
    await sendInvoice(s.owner, inv.id);
    expect(await s.mail("invoice.sent")).toHaveLength(1);
    // Paid at the door before it goes: it says so, and asks for nothing.
    await recordPayment(s.owner, { invoiceId: inv.id, method: "CASH", amountCents: 4500 });
    const paid = (await renderMessage(m)).html;
    expect(await attachmentsFor(m)).toHaveLength(1); // paid: the invoice goes along
    expect(await attachmentsFor((await s.mail("payment.receipt"))[0])).toHaveLength(1); // and with the receipt
    expect(paid).toContain("PAID");
    expect(paid).not.toContain("?tip=");
  }, 60_000);

  it("a client with no email gets the video too: the all-done text makes it before linking to the page", async () => {
    vi.stubEnv("MEDIA_SIGNING_SECRET", "test-secret-test-secret-test-secret");
    const s = await setup();
    await db.client.update({ where: { id: s.client.id }, data: { email: "" } });
    const png = (c: string) => sharp({ create: { width: 400, height: 300, channels: 3, background: c } }).png().toBuffer();
    for (const [kind, c] of [["BEFORE", "#ffffff"], ["AFTER", "#333333"]] as const) await saveImage(s.biz.id, { bytes: await png(c), contentType: "image/png" }, { kind, uploadedByType: "USER", sharedWithClient: true, visitId: s.visits[0].id });
    await transitionVisit(s.owner, s.visits[0].id, "COMPLETED");
    const text = await renderSms("sms.visit_done", { visitId: s.visits[0].id }, { businessId: s.biz.id });
    expect(await viewMessage(/\/e\/([\w-]+)/.exec(text)![1])).toMatch(/api\/before-after\/[^"]+\.gif\?sig=/);
  }, 60_000);

  it("goes out with no charges when invoicing on Done is off, and the invoice is sent on its own", async () => {
    const s = await setup({ settings: { autoSendVisitInvoices: false } });
    await transitionVisit(s.owner, s.visits[0].id, "COMPLETED");
    expect((await db.invoice.findFirstOrThrow({ where: { businessId: s.biz.id } })).status).toBe("DRAFT");
    expect((await renderMessage((await s.mail("visit.done"))[0])).html).not.toContain("$45");
  }, 30_000);

  it("a fixed price is invoiced on the last visit, once", async () => {
    const s = await setup({ fixed: true, visits: 2 });
    await transitionVisit(s.owner, s.visits[0].id, "COMPLETED");
    expect(await db.invoice.count({ where: { businessId: s.biz.id } })).toBe(0);
    await transitionVisit(s.owner, s.visits[1].id, "COMPLETED");
    expect(await db.invoice.findMany({ where: { businessId: s.biz.id } })).toMatchObject([{ status: "AWAITING_PAYMENT", totalCents: 4500, jobId: s.job.id }]);
    const last = (await s.mail("visit.done")).find((m) => m.entityId === s.visits[1].id)!;
    expect((await renderMessage(last)).html).toContain("$45");
    expect(await s.mail("invoice.sent")).toHaveLength(0);
    await transitionVisit(s.owner, s.visits[1].id, "SCHEDULED");
    await transitionVisit(s.owner, s.visits[1].id, "COMPLETED");
    expect(await db.invoice.count({ where: { businessId: s.biz.id, status: { not: "VOID" } } })).toBe(1); // the unsent one was taken back on reopening
  }, 30_000);

  it("an invoice the waiting all-done email won't carry is emailed on its own", async () => {
    const s = await setup({ fixed: true, visits: 2 });
    await transitionVisit(s.owner, s.visits[0].id, "COMPLETED"); // its all-done waits; the job isn't finished
    const inv = await createCustomInvoice(s.owner, { clientId: s.client.id, jobId: s.job.id, subject: "Deposit on materials", lines: [{ name: "Materials", quantity: 1, unitPriceCents: 9000 }] });
    await sendInvoice(s.owner, inv.id);
    expect((await s.mail("invoice.sent")).map((m) => m.entityId)).toEqual([inv.id]);
  }, 30_000);

  it("a mistaken Done: the all-done email is held back, and the next Done sends it with the invoice", async () => {
    const s = await setup({ fixed: true });
    await transitionVisit(s.owner, s.visits[0].id, "COMPLETED");
    await transitionVisit(s.owner, s.visits[0].id, "SCHEDULED");
    expect(await s.mail("visit.done")).toHaveLength(0);
    await transitionVisit(s.owner, s.visits[0].id, "COMPLETED");
    const [m] = await s.mail("visit.done");
    expect((await renderMessage(m)).html).toContain("$45");
    expect(await db.invoice.count({ where: { businessId: s.biz.id, status: { not: "VOID" } } })).toBe(1);
  }, 30_000);

  it("two people finishing the last two visits at once: one invoice, not none or two", async () => {
    const s = await setup({ fixed: true, visits: 2 });
    await Promise.all(s.visits.map((v) => transitionVisit(s.owner, v.id, "COMPLETED")));
    expect(await db.invoice.count({ where: { businessId: s.biz.id } })).toBe(1);
  }, 30_000);

  it("a redo still open doesn't hold up the price; an extra invoiced first does, and the owner is told", async () => {
    const s = await setup({ fixed: true });
    await db.visit.create({ data: { businessId: s.biz.id, jobId: s.job.id, propertyId: s.visits[0].propertyId, isRedo: true } });
    await transitionVisit(s.owner, s.visits[0].id, "COMPLETED");
    expect(await db.invoice.count({ where: { businessId: s.biz.id } })).toBe(1);

    vi.stubEnv("OWNER_EMAILS", "owner@example.com");
    const x = await setup({ fixed: true, visits: 2 });
    await transitionVisit(x.owner, x.visits[0].id, "COMPLETED");
    await db.visitCharge.create({ data: { businessId: x.biz.id, visitId: x.visits[0].id, name: "Extra", quantity: 1, unitPriceCents: 800, totalCents: 800 } });
    await invoiceUnbilled(x.owner, { clientId: x.client.id, jobId: x.job.id });
    await transitionVisit(x.owner, x.visits[1].id, "COMPLETED");
    vi.unstubAllEnvs();
    expect((await db.invoice.findMany({ where: { businessId: x.biz.id } })).map((i) => i.totalCents)).toEqual([800]); // never billed twice
    expect((await x.mail("owner.notice")).map((m) => m.subject)).toEqual([expect.stringContaining("check what was billed")]);
  }, 30_000);

  it("the email keeps the invoice it was queued with; another sent meanwhile goes out on its own", async () => {
    const s = await setup({ fixed: true });
    await transitionVisit(s.owner, s.visits[0].id, "COMPLETED");
    const extra = await createCustomInvoice(s.owner, { clientId: s.client.id, jobId: s.job.id, subject: "x", lines: [{ name: "Dump fee", quantity: 1, unitPriceCents: 1234 }] });
    await sendInvoice(s.owner, extra.id);
    await db.visit.create({ data: { businessId: s.biz.id, jobId: s.job.id, propertyId: s.visits[0].propertyId } }); // more work added
    const html = (await renderMessage((await s.mail("visit.done"))[0])).html;
    expect(html).toContain("$45");
    expect(html).not.toContain("12.34");
    expect((await s.mail("invoice.sent")).map((m) => m.entityId)).toEqual([extra.id]);
  }, 30_000);

  it("invoices on Done off: the price the owner sends shows in the email and goes on its own too, once", async () => {
    const s = await setup({ fixed: true, settings: { autoSendVisitInvoices: false } });
    await transitionVisit(s.owner, s.visits[0].id, "COMPLETED");
    const price = await invoiceFixedJob(s.owner, s.job.id);
    await sendInvoice(s.owner, price.id);
    const extra = await createCustomInvoice(s.owner, { clientId: s.client.id, jobId: s.job.id, subject: "x", lines: [{ name: "Dump fee", quantity: 1, unitPriceCents: 1234 }] });
    await sendInvoice(s.owner, extra.id);
    expect((await s.mail("visit.done"))[0].props).toMatchObject({ invoiceId: price.id });
    expect((await s.mail("visit.done"))[0].priority).toBe(3); // an invoice's priority once it carries one
    expect((await s.mail("invoice.sent")).map((m) => m.entityId).sort()).toEqual([extra.id, price.id].sort());
    await transitionVisit(s.owner, s.visits[0].id, "SCHEDULED"); // reopened: already sent by the owner, not sent again
    expect((await s.mail("invoice.sent")).map((m) => m.entityId).sort()).toEqual([extra.id, price.id].sort());
  }, 30_000);

  it("reopened after the client has the invoice: it stands, and the owner is told", async () => {
    vi.stubEnv("OWNER_EMAILS", "owner@example.com");
    const s = await setup({ fixed: true });
    await transitionVisit(s.owner, s.visits[0].id, "COMPLETED");
    await db.emailMessage.updateMany({ where: { businessId: s.biz.id, template: "visit.done" }, data: { status: "SENT" } });
    await transitionVisit(s.owner, s.visits[0].id, "SCHEDULED");
    vi.unstubAllEnvs();
    expect((await db.invoice.findMany({ where: { businessId: s.biz.id } })).map((i) => i.status)).toEqual(["AWAITING_PAYMENT"]);
    expect((await s.mail("owner.notice")).map((m) => m.subject)).toEqual([expect.stringContaining("reopened after it was invoiced")]);
  }, 30_000);

  it("undoing On my way, or un-skipping, on an invoiced job says nothing", async () => {
    vi.stubEnv("OWNER_EMAILS", "owner@example.com");
    const s = await setup({ fixed: true, visits: 2 });
    await createCustomInvoice(s.owner, { clientId: s.client.id, jobId: s.job.id, subject: "x", lines: [{ name: "All of it", quantity: 1, unitPriceCents: 4500 }] }).then((i) => sendInvoice(s.owner, i.id));
    await transitionVisit(s.owner, s.visits[0].id, "EN_ROUTE");
    await transitionVisit(s.owner, s.visits[0].id, "SCHEDULED");
    await transitionVisit(s.owner, s.visits[1].id, "SKIPPED");
    await transitionVisit(s.owner, s.visits[1].id, "SCHEDULED");
    vi.unstubAllEnvs();
    expect((await s.mail("owner.notice")).filter((m) => m.subject?.includes("reopened"))).toEqual([]);
  }, 30_000);

  it("reopened for good before the email went: nobody owes for work not done", async () => {
    const s = await setup({ fixed: true });
    await transitionVisit(s.owner, s.visits[0].id, "COMPLETED");
    await transitionVisit(s.owner, s.visits[0].id, "SCHEDULED");
    expect((await db.invoice.findMany({ where: { businessId: s.biz.id } })).map((i) => i.status)).toEqual(["VOID"]);
  }, 30_000);

  it("Done never emails the invoice itself, even when nobody gets all done: it waits for payment or the office", async () => {
    const off = await setup({ settings: { visitDoneEmail: false } });
    await transitionVisit(off.owner, off.visits[0].id, "COMPLETED");
    expect(await off.mail("visit.done")).toHaveLength(0);
    expect(await off.mail("invoice.sent")).toHaveLength(0);
    const books = await setup({ billing: true });
    await transitionVisit(books.owner, books.visits[0].id, "COMPLETED");
    expect((await books.mail("visit.done")).map((m) => m.to)).toEqual([books.client.email]);
    expect(await books.mail("invoice.sent")).toHaveLength(0);
    // Paid: the billing contact gets the receipt, and the invoice with it.
    const inv = await db.invoice.findFirstOrThrow({ where: { businessId: books.biz.id } });
    await recordPayment(books.owner, { invoiceId: inv.id, method: "CASH", amountCents: inv.totalCents });
    const [receipt] = await books.mail("payment.receipt");
    expect(receipt.to).toMatch(/^books-/);
    expect(await attachmentsFor(receipt)).toHaveLength(1);
  }, 30_000);

  it("reopened once the all-done text has gone: the client may have seen the invoice, so it stands", async () => {
    const s = await setup({ fixed: true });
    await transitionVisit(s.owner, s.visits[0].id, "COMPLETED");
    await db.emailMessage.create({ data: { businessId: s.biz.id, template: "sms.visit_done", subject: "", to: "+14035550100", status: "SENT", props: { visitId: s.visits[0].id }, entityType: "Visit", entityId: s.visits[0].id } });
    await transitionVisit(s.owner, s.visits[0].id, "SCHEDULED");
    expect((await db.invoice.findMany({ where: { businessId: s.biz.id } })).map((i) => i.status)).toEqual(["AWAITING_PAYMENT"]);
  }, 30_000);
});

describe("tips", () => {
  it("are split between the crew on the job, kept off the invoice, and come down with a refund", async () => {
    const s = await setup();
    await transitionVisit(s.owner, s.visits[0].id, "COMPLETED");
    const inv = await db.invoice.findFirstOrThrow({ where: { businessId: s.biz.id } });
    const pi = `pi_${tag()}`;
    const p = (await recordPayment({ id: null, businessId: s.biz.id }, { invoiceId: inv.id, method: "CARD", amountCents: 4500, tipCents: 701, stripePaymentIntentId: pi }))!;
    const shares = () => db.tipShare.findMany({ where: { paymentId: p.id }, orderBy: { cents: "desc" } });
    expect((await shares()).map((x) => x.cents)).toEqual([351, 350]);
    expect(new Set((await shares()).map((x) => x.userId))).toEqual(new Set([s.max.id, s.ana.id]));
    expect(await db.invoice.findUniqueOrThrow({ where: { id: inv.id } })).toMatchObject({ status: "PAID", amountPaidCents: 4500 });
    // Changing who was on it later moves no money.
    await db.visitAssignee.deleteMany({ where: { visitId: s.visits[0].id } });
    expect((await tipsByPerson(s.biz.id, todayLocal(), todayLocal())).get(s.max.id)).toBeGreaterThanOrEqual(350);
    await syncStripeRefund(pi, 301);
    expect((await shares()).map((x) => x.cents)).toEqual([200, 200]);
    await syncStripeRefund(pi, 301); // replay
    expect((await shares()).map((x) => x.cents)).toEqual([200, 200]);
  }, 30_000);

  it("an e-Transfer over by exactly the tip they picked is the tip; any other extra, a suggested amount too, is credit", async () => {
    const s = await setup();
    const make = async () => { const i = await createCustomInvoice(s.owner, { clientId: s.client.id, jobId: s.job.id, subject: "x", lines: [{ name: "Driveway", quantity: 1, unitPriceCents: 4500 }] }); await sendInvoice(s.owner, i.id); return i; };
    const pay = async (cents: number, chosen?: number) => {
      const inv = await make();
      if (chosen) await db.invoice.update({ where: { id: inv.id }, data: { tipChosenCents: chosen } });
      const p = (await recordPayment({ id: null, businessId: s.biz.id }, { invoiceId: inv.id, method: "ETRANSFER", amountCents: cents }))!;
      return { tip: p.tipCents, credit: await db.clientCredit.count({ where: { paymentId: p.id } }), shares: (await db.tipShare.findMany({ where: { paymentId: p.id } })).length };
    };
    expect(await pay(5200, 700)).toEqual({ tip: 700, credit: 0, shares: 2 });
    expect(await pay(5350, 850)).toEqual({ tip: 850, credit: 0, shares: 2 });
    expect(await pay(5200)).toEqual({ tip: null, credit: 1, shares: 0 });
  }, 30_000);
});
