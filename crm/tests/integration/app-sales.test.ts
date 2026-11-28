// The phone app's sales screens against a real database: which quotes the app may edit, jobs (list, detail, invoice,
// close), and the client's card on file as the client screen shows it.
import { describe, expect, it } from "vitest";
import { saveClient } from "@/server/clients";
import { businessId, db } from "@/server/db";
import { clientDetail } from "@/server/ops/app-owner";
import { appCanEditQuote, jobDetail, jobList } from "@/server/ops/app-sales";
import { invoiceFixedJob } from "@/server/ops/invoices";
import { createOneOffJob, setJobClosed } from "@/server/ops/jobs";
import { createQuote, sendQuote } from "@/server/ops/quotes";

const tag = () => Math.random().toString(36).slice(2, 10);
async function setup() {
  const bid = await businessId();
  const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
  const t = tag();
  const clientId = await saveClient(owner, {
    firstName: "Sales", lastName: `App${t}`, emails: [{ address: `sales-${t}@example.test`, label: "Main" }], phones: [], tags: [], contacts: [],
    followUpQuotes: false, followUpInvoices: false, visitReminders: false, marketingOptOut: true, smsOptIn: false, doNotService: false, property: { formatted: `${t} Sales Rd SW, Calgary` },
  });
  const property = await db.property.findFirstOrThrow({ where: { clientId } });
  return { bid, owner, clientId, property, t };
}

describe("app sales", () => {
  it("edits only a draft (or changes-requested) quote, options or not", async () => {
    const { owner, clientId } = await setup();
    const q = await createQuote(owner, { clientId, title: "Fence", lines: [{ name: "Stain", quantity: 1, unitPriceCents: 40000, isOptional: false, isSelected: true }] });
    const row = () => db.quote.findUniqueOrThrow({ where: { id: q.id }, select: { status: true, options: true } });
    expect(appCanEditQuote(await row())).toBe(true);
    expect(appCanEditQuote({ status: "CHANGES_REQUESTED" })).toBe(true); // options are edited in the app too (app-quotes2.test.ts)
    await sendQuote(owner, q.id);
    expect(appCanEditQuote(await row())).toBe(false); // awaiting the client
  }, 30_000);

  it("a fixed-price job invoices its price once, shows its invoice, and closing cancels its planned visits", async () => {
    const { bid, owner, clientId, property, t } = await setup();
    const job = await createOneOffJob(owner, { clientId, propertyId: property.id, title: `Hedges ${t}`, lines: [{ name: "Trim", quantity: 2, unitPriceCents: 5000 }], date: "2026-12-10", billingType: "FIXED_PRICE" });
    expect((await jobList(bid, "open")).some((j) => j.id === job.id)).toBe(true);
    const d = (await jobDetail(bid, job.id))!;
    expect(d).toMatchObject({ title: `Hedges ${t}`, billingType: "FIXED_PRICE", canInvoiceFixed: true, closed: false, lines: [{ name: "Trim", quantity: 2, totalCents: 10000 }] });
    expect(d.visits).toHaveLength(1);

    const inv = await invoiceFixedJob(owner, job.id);
    const after = (await jobDetail(bid, job.id))!;
    expect(after.canInvoiceFixed).toBe(false);
    expect(after.invoices.map((i) => i.id)).toEqual([inv.id]);

    await setJobClosed(owner, job.id, true, "Client moved");
    expect(await jobDetail(bid, job.id)).toMatchObject({ closed: true, closeReason: "Client moved", visits: [{ state: "CANCELLED" }] });
    expect((await jobList(bid, "closed")).some((j) => j.id === job.id)).toBe(true);
    expect(await jobDetail("someone-else", job.id)).toBeNull();
  }, 30_000);

  it("the client screen shows the card on file and whether auto-pay is on, with no card number", async () => {
    const { bid, clientId } = await setup();
    expect((await clientDetail(bid, clientId))!.card).toBeNull();
    await db.client.update({ where: { id: clientId }, data: { cardBrand: "visa", cardLast4: "4242", cardExpMonth: 4, cardExpYear: 2030, cardPaymentMethodId: "pm_test", autoPayConsentAt: new Date() } });
    expect((await clientDetail(bid, clientId))!.card).toEqual({ label: "Visa •••• 4242", expMonth: 4, expYear: 2030, autoPay: true });
  }, 30_000);
});
