// The phone app's crew and billing screens against a real database: a stop's checklist and signature only on the
// caller's own open visit, their own week of time, and the invoice lists, detail, ready-to-bill and payments.
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { saveClient } from "@/server/clients";
import { todayLocal, toDbDate } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { invoiceDetail, invoiceWhere, listInvoices, readyToBill, recentPayments } from "@/server/ops/app-billing";
import { myWeek, stopChecklist, stopDetail, stopSignature } from "@/server/ops/app-crew";
import { clockIn, clockOut } from "@/server/ops/costing";
import { recordPaymentKeepingExtra } from "@/server/ops/credits";
import { createCustomInvoice, invoiceUnbilled, markSent } from "@/server/ops/invoices";
import { nextNumber } from "@/server/records";
import { runStops } from "@/server/runner";

const tag = () => Math.random().toString(36).slice(2, 10);

async function setup() {
  const bid = await businessId();
  const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
  const t = tag();
  const mk = (who: string) => db.user.create({ data: { businessId: bid, email: `p2-${who}-${t}@example.test`, role: "CREW", name: `P2 ${who}` } });
  const [crew, other] = [await mk("crew"), await mk("other")];
  const clientId = await saveClient(owner, {
    firstName: "Phase", lastName: `Two${t}`, emails: [{ address: `p2-${t}@example.test`, label: "Main" }], phones: [], tags: [], contacts: [],
    followUpQuotes: false, followUpInvoices: false, visitReminders: false, marketingOptOut: true, smsOptIn: false, doNotService: false, property: { formatted: `${t} Phase Rd SW, Calgary` },
  });
  const property = await db.property.findFirstOrThrow({ where: { clientId } });
  const template = await db.checklistTemplate.create({ data: { businessId: bid, name: "Walk-through", items: [{ id: "gate", label: "Gate closed", type: "CHECKBOX", required: true, showClient: false }] } });
  const number = await nextNumber(db, bid, "JOB"); // the shared counter: a made-up number can collide with jobs other tests make
  const job = await db.job.create({ data: { businessId: bid, number, clientId, propertyId: property.id, kind: "ONE_OFF", title: "Clean-up", checklistTemplateId: template.id, requireSignature: true, instructions: "Side gate sticks" } });
  const visit = await db.visit.create({ data: { businessId: bid, jobId: job.id, propertyId: property.id, scheduledDate: toDbDate(todayLocal()), assignees: { create: { userId: crew.id } } } });
  return { bid, owner, crew, other, clientId, t, visit };
}

describe("app crew: a stop", () => {
  it("shows its notes, checklist and signature only to the person on it, and takes answers and a signature while open", async () => {
    const { bid, crew, other, visit } = await setup();
    expect(await stopDetail(other, visit.id)).toBeNull(); // not on their route
    // The route itself carries the notes and what Done waits for, so the phone has them with no signal.
    expect((await runStops(bid, todayLocal(), crew.id)).find((x) => x.visitId === visit.id)).toMatchObject({ notes: "Side gate sticks", needs: "the checklist and the client’s signature", checklist: { name: "Walk-through" } });
    const d = await stopDetail(crew, visit.id);
    expect(d).toMatchObject({ open: true, notes: "Side gate sticks", checklist: { name: "Walk-through", done: false }, signature: { required: true, signedBy: null } });
    expect(d!.checklist!.items.map((i) => i.id)).toEqual(["gate"]);
    await expect(stopChecklist(other, visit.id, { gate: true })).rejects.toThrow();

    await stopChecklist(crew, visit.id, { gate: true });
    expect((await stopDetail(crew, visit.id))!.checklist).toMatchObject({ answers: { gate: true }, done: true });

    const ink = await sharp({ create: { width: 300, height: 120, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } } }).png().toBuffer();
    await stopSignature(crew, visit.id, { name: "Pat Client", dataUrl: `data:image/png;base64,${ink.toString("base64")}`, ip: null, userAgent: "test" });
    expect((await stopDetail(crew, visit.id))!.signature).toMatchObject({ signedBy: "Pat Client" });

    await db.visit.update({ where: { id: visit.id }, data: { state: "COMPLETED" } });
    await expect(stopChecklist(crew, visit.id, { gate: false })).rejects.toThrow("already finished");
  }, 30_000);

  it("my week: the caller's own entries and totals, nobody else's", async () => {
    const { crew, other } = await setup();
    await clockIn(crew);
    await clockOut(crew);
    await clockIn(other);
    const w = await myWeek(crew);
    const today = w.days.find((x) => x.date === todayLocal())!;
    expect(today.entries).toHaveLength(1);
    expect(today.entries[0]).toMatchObject({ what: "Day clock" });
    expect(w.running).toBeNull();
    expect(w.totals.visitMinutes).toBe(0);
    expect(w.pace).toMatchObject({ done: 0, typical: null }); // their own stops, in words: never anyone else's
    expect(w.pace.words).toMatch(/No timed stops/);
    expect((await myWeek(other)).running).not.toBeNull();
    await clockOut(other);
  }, 30_000);
});

describe("app billing", () => {
  it("lists by filter and search, shows the detail, and tracks payments to paid", async () => {
    const { bid, owner, clientId, t } = await setup();
    const inv = await createCustomInvoice(owner, { clientId, subject: "Fall clean-up", lines: [{ name: "Leaves", quantity: 2, unitPriceCents: 2500 }] });
    expect((await listInvoices(bid, "draft", `two${t}`)).map((i) => i.id)).toEqual([inv.id]);
    expect(await listInvoices(bid, "open", `two${t}`)).toEqual([]);
    await markSent(owner, inv.id);
    expect((await listInvoices(bid, "open", `phase two${t}`)).map((i) => i.id)).toEqual([inv.id]);
    expect((await listInvoices(bid, "all", `#${inv.number}`)).map((i) => i.id)).toEqual([inv.id]);

    const d = await invoiceDetail(bid, inv.id);
    expect(d).toMatchObject({ number: inv.number, status: "AWAITING_PAYMENT", lines: [{ name: "Leaves", quantity: 2, unitPriceCents: 2500 }] });
    const total = d!.totalCents;
    await recordPaymentKeepingExtra(owner, { invoiceId: inv.id, method: "CASH", amountCents: 1000, keepExtra: false });
    expect(await invoiceDetail(bid, inv.id)).toMatchObject({ paidCents: 1000, balanceCents: total - 1000, payments: [{ method: "CASH", amountCents: 1000, refundable: 1000 }] });
    await recordPaymentKeepingExtra(owner, { invoiceId: inv.id, method: "ETRANSFER", amountCents: total - 1000, keepExtra: false });
    expect((await listInvoices(bid, "paid", `two${t}`)).map((i) => i.id)).toEqual([inv.id]);
    expect((await recentPayments(bid)).filter((p) => p.invoiceId === inv.id).map((p) => p.method).sort()).toEqual(["CASH", "ETRANSFER"]);
    expect(await invoiceDetail("someone-else", inv.id)).toBeNull();
  }, 30_000);

  it("ready to bill: clients with charges not on an invoice yet, gone once invoiced", async () => {
    const { bid, owner, clientId, visit } = await setup();
    await db.visitCharge.create({ data: { businessId: bid, visitId: visit.id, name: "Clean-up", unitPriceCents: 7000, totalCents: 7000 } });
    expect((await readyToBill(bid)).find((r) => r.clientId === clientId)).toMatchObject({ cents: 7000, charges: 1 });
    const inv = await invoiceUnbilled(owner, { clientId });
    expect((await invoiceDetail(bid, inv.id))!.lines.map((l) => l.totalCents)).toEqual([7000]);
    expect((await readyToBill(bid)).some((r) => r.clientId === clientId)).toBe(false);
  }, 30_000);

  it("overdue means awaiting payment past its due date, and an out-of-range number finds nothing", () => {
    expect(invoiceWhere("b", "overdue", "", "2026-12-01")).toMatchObject({ status: "AWAITING_PAYMENT", dueOn: { lt: new Date("2026-12-01T00:00:00Z") } });
    expect(invoiceWhere("b", "all", "99999999999")).toMatchObject({ id: "none" });
  });
});
