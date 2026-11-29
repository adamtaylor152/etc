// Tap to Pay against a real database, with Stripe faked: a tapped payment is recorded once whether the app or the
// webhook reports it first, Interac is labelled, and nothing else is recorded (not paid, not ours, another business).
import { beforeEach, describe, expect, it, vi } from "vitest";

const pis = new Map<string, Record<string, unknown>>();
const created = new Map<string, Record<string, unknown>>(); // idempotency key -> the creation response Stripe replays
let creates = 0;
// A fake Stripe. Creating with a key it has seen replays the original response (its status then, not now), like the
// real one; tapPi is the intent as it is now; clearing `created` is Stripe forgetting keys after 24 hours.
vi.mock("@/server/stripe", async (orig) => ({
  ...(await orig<typeof import("@/server/stripe")>()),
  tapPi: async (id: string) => pis.get(id),
  tapCancel: async (id: string) => Object.assign(pis.get(id)!, { status: "canceled" }),
  tapIntent: async (inv: { id: string; businessId: string; balanceCents: number; tipCents: number }, key: string) => {
    if (created.has(key)) return { ...created.get(key) };
    creates++;
    const id = `pi_${creates}_${Math.random().toString(36).slice(2, 8)}`;
    const fresh = { id, client_secret: `${id}_secret`, amount: inv.balanceCents + inv.tipCents, amount_received: 0, status: "requires_payment_method", metadata: { tap: "1", invoiceId: inv.id, businessId: inv.businessId, ...(inv.tipCents ? { tipCents: String(inv.tipCents) } : {}) }, latest_charge: null };
    pis.set(id, { ...fresh });
    created.set(key, fresh);
    return { ...fresh };
  },
}));

const { saveClient } = await import("@/server/clients");
const { businessId, db } = await import("@/server/db");
const { createCustomInvoice } = await import("@/server/ops/invoices");
const { openInvoices, settleTap, startTap, tapLabel } = await import("@/server/ops/tap");

const tag = () => Math.random().toString(36).slice(2, 10);
const pi = (id: string, invoiceId: string, bid: string, over: Record<string, unknown> = {}) => ({
  id, status: "succeeded", amount_received: 4500, metadata: { tap: "1", invoiceId, businessId: bid },
  latest_charge: { payment_method_details: { type: "interac_present" }, balance_transaction: { fee: 35 } }, ...over,
});

async function setup() {
  const bid = await businessId();
  const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
  const t = tag();
  const clientId = await saveClient(owner, {
    firstName: "Tap", lastName: `Payer${t}`, emails: [{ address: `tap-${t}@example.test`, label: "Main" }], phones: [], tags: [], contacts: [],
    followUpQuotes: false, followUpInvoices: false, visitReminders: false, marketingOptOut: true, smsOptIn: false, doNotService: false, property: { formatted: `${t} Tap Rd SW, Calgary` },
  });
  const inv = await createCustomInvoice(owner, { clientId, subject: "tap", lines: [{ name: "Shovel", quantity: 1, unitPriceCents: 4500 }] });
  return { bid, inv, t };
}

beforeEach(() => { pis.clear(); created.clear(); creates = 0; });

describe("Tap to Pay", () => {
  it("lists the open invoice, records the tap once, and drops it from the list", async () => {
    const { bid, inv, t } = await setup();
    expect((await openInvoices(bid, `Payer${t}`)).map((i) => i.id)).toEqual([inv.id]);
    expect((await openInvoices(bid, `#${inv.number}`)).map((i) => i.id)).toEqual([inv.id]);
    expect((await openInvoices(bid, `tap payer${t}`)).map((i) => i.id)).toEqual([inv.id]); // first and last name together
    expect(await openInvoices(bid, "99999999999")).toEqual([]); // past the Int range: empty, not an error
    pis.set(`pi_${t}`, pi(`pi_${t}`, inv.id, bid));
    expect(await settleTap(`pi_${t}`)).toMatchObject({ invoiceId: inv.id, recorded: true });
    expect(await settleTap(`pi_${t}`)).toMatchObject({ recorded: true }); // the webhook arriving after the app: no second row
    const rows = await db.payment.findMany({ where: { invoiceId: inv.id } });
    expect(rows.map((r) => [r.method, r.amountCents, r.reference, r.feeCents])).toEqual([["CARD", 4500, "Tap to Pay (Interac)", 35]]);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: inv.id } })).status).toBe("PAID");
    expect(await openInvoices(bid, `Payer${t}`)).toEqual([]);
  }, 30_000);

  it("records nothing that isn't a paid Tap to Pay intent for this business", async () => {
    const { bid, inv, t } = await setup();
    pis.set("pi_wait", pi("pi_wait", inv.id, bid, { status: "requires_payment_method" }));
    pis.set("pi_web", pi("pi_web", inv.id, bid, { metadata: { invoiceId: inv.id, businessId: bid } }));
    pis.set("pi_other", pi("pi_other", inv.id, "someone-else"));
    for (const id of ["pi_wait", "pi_web", "pi_other"]) expect(await settleTap(id)).toBeNull();
    expect(await db.payment.count({ where: { invoiceId: inv.id } })).toBe(0);
    expect(t).toBeTruthy();
  }, 30_000);

  it("one intent per invoice: every ask, at once or after Stripe forgets the key, gets the same one", async () => {
    const { bid, inv } = await setup();
    const [a, b] = await Promise.all([startTap(bid, inv.id), startTap(bid, inv.id)]); // two phones at once
    expect(a).toMatchObject({ ok: true, amountCents: 4500 });
    expect(b).toEqual(a);
    created.clear(); // more than 24 hours later
    expect(await startTap(bid, inv.id)).toEqual(a);
    expect(creates).toBe(1);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: inv.id } })).tapPaymentIntentId).toBe((a as { id: string }).id);
    expect(await startTap(bid, "nope")).toMatchObject({ ok: false, status: 404 });
  }, 30_000);

  it("an intent that went through but wasn't recorded is recorded, never charged again, even though a replayed create says it isn't paid", async () => {
    const { bid, inv } = await setup();
    const a = (await startTap(bid, inv.id)) as { id: string };
    pis.set(a.id, pi(a.id, inv.id, bid)); // paid now; the cached creation response still says requires_payment_method
    expect(await startTap(bid, inv.id)).toMatchObject({ ok: true, paid: true, number: inv.number, recorded: true });
    expect(await db.payment.count({ where: { invoiceId: inv.id } })).toBe(1);
    expect(await startTap(bid, inv.id)).toMatchObject({ ok: false, status: 409 }); // nothing owing
    expect(creates).toBe(1);

    // More is owed later (a line added): a new intent, not "paid" again on the old one.
    await db.invoice.update({ where: { id: inv.id }, data: { totalCents: 6000, status: "AWAITING_PAYMENT" } });
    expect(await startTap(bid, inv.id)).toMatchObject({ ok: true, amountCents: 1500 });
    expect(creates).toBe(2);
  }, 30_000);

  it("an invoice voided between tries gets no charge: its waiting intent is cancelled, but one that already went through is still recorded", async () => {
    const { bid, inv } = await setup();
    const a = (await startTap(bid, inv.id)) as { id: string };
    await db.invoice.update({ where: { id: inv.id }, data: { status: "VOID" } });
    expect(await startTap(bid, inv.id)).toMatchObject({ ok: false, status: 409, error: `Invoice #${inv.number} is void.` });
    expect(pis.get(a.id)?.status).toBe("canceled");
    expect(await startTap(bid, inv.id)).toMatchObject({ ok: false, status: 409 }); // and no new one after
    expect(creates).toBe(1);

    // Voided while a tap was going through, which then succeeded: recorded as "refund needed", never charged again.
    const { bid: bid2, inv: inv2 } = await setup();
    const b = (await startTap(bid2, inv2.id)) as { id: string };
    pis.set(b.id, pi(b.id, inv2.id, bid2));
    await db.invoice.update({ where: { id: inv2.id }, data: { status: "VOID" } });
    expect(await startTap(bid2, inv2.id)).toMatchObject({ ok: true, paid: true, recorded: false });
    expect(await db.payment.count({ where: { invoiceId: inv2.id } })).toBe(0);
    expect(creates).toBe(2);
  }, 30_000);

  it("a changed amount cancels the old intent and starts a new one", async () => {
    const { bid, inv } = await setup();
    const a = (await startTap(bid, inv.id)) as { id: string };
    await db.invoice.update({ where: { id: inv.id }, data: { totalCents: 6000 } });
    const b = await startTap(bid, inv.id);
    expect(b).toMatchObject({ ok: true, amountCents: 6000 });
    expect((b as { id: string }).id).not.toBe(a.id);
    expect(pis.get(a.id)?.status).toBe("canceled");
    pis.get((b as { id: string }).id)!.status = "processing"; // a tap going through right now: wait, don't replace it
    expect(await startTap(bid, inv.id)).toMatchObject({ ok: false, status: 409 });
  }, 30_000);

  it("a tip is charged on top, kept off the invoice, and changing it starts a new intent", async () => {
    const { bid, inv, t } = await setup();
    expect((await openInvoices(bid, `Payer${t}`))[0].tips).toEqual([{ pct: 15, cents: 700 }, { pct: 25, cents: 1100 }, { pct: 35, cents: 1600 }]);
    const a = await startTap(bid, inv.id, 700);
    expect(a).toMatchObject({ ok: true, amountCents: 5200, tipCents: 700 });
    expect(await startTap(bid, inv.id, 700)).toEqual(a);
    const b = (await startTap(bid, inv.id, 1100)) as { id: string };
    expect(b).toMatchObject({ amountCents: 5600, tipCents: 1100 });
    expect(pis.get((a as { id: string }).id)?.status).toBe("canceled");
    Object.assign(pis.get(b.id)!, { status: "succeeded", amount_received: 5600 });
    expect(await settleTap(b.id)).toMatchObject({ recorded: true });
    const p = await db.payment.findFirstOrThrow({ where: { invoiceId: inv.id } });
    expect([p.amountCents, p.tipCents]).toEqual([4500, 1100]);
    expect(await db.invoice.findUniqueOrThrow({ where: { id: inv.id } })).toMatchObject({ status: "PAID", amountPaidCents: 4500 });
    expect(await db.clientCredit.count({ where: { paymentId: p.id } })).toBe(0);
  }, 30_000);

  it("labels card brands", () => {
    expect(tapLabel({ type: "card_present", card_present: { brand: "visa" } })).toBe("Tap to Pay (Visa)");
    expect(tapLabel({ type: "interac_present" })).toBe("Tap to Pay (Interac)");
    expect(tapLabel(null)).toBe("Tap to Pay");
  });
});
