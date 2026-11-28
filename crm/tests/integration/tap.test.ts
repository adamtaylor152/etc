// Tap to Pay against a real database, with Stripe faked: a tapped payment is recorded once whether the app or the
// webhook reports it first, Interac is labelled, and nothing else is recorded (not paid, not ours, another business).
import { beforeEach, describe, expect, it, vi } from "vitest";

const pis = new Map<string, unknown>();
const keys: string[] = [];
// A fake Stripe: one intent per idempotency key, like the real one; its status is whatever pis holds for its id.
vi.mock("@/server/stripe", async (orig) => ({
  ...(await orig<typeof import("@/server/stripe")>()),
  tapPi: async (id: string) => pis.get(id),
  tapIntent: async (inv: { balanceCents: number }, key: string) => {
    keys.push(key);
    const id = `pi_${key.replace(/\W/g, "_")}`;
    return { id, client_secret: `${id}_secret`, amount: inv.balanceCents, amount_received: 0, status: "requires_payment_method", ...(pis.get(id) as object) };
  },
}));

const { saveClient } = await import("@/server/clients");
const { businessId, db } = await import("@/server/db");
const { createCustomInvoice } = await import("@/server/ops/invoices");
const { openInvoices, settleTap, startTap, tapIntentKey, tapLabel } = await import("@/server/ops/tap");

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

beforeEach(() => { pis.clear(); keys.length = 0; });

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

  it("one intent per invoice balance: asked again (another phone, a restart) it's the same one, and one that went through is recorded, not charged again", async () => {
    const { bid, inv } = await setup();
    const a = await startTap(bid, inv.id), b = await startTap(bid, inv.id);
    expect(a).toMatchObject({ ok: true, amountCents: 4500 });
    expect(b).toEqual(a);
    expect(new Set(keys)).toEqual(new Set([tapIntentKey(inv)]));

    // The tap went through but nothing recorded it yet (no signal, webhook late): the next ask records it instead.
    const id = (a as { id: string }).id;
    pis.set(id, pi(id, inv.id, bid));
    expect(await startTap(bid, inv.id)).toMatchObject({ ok: true, paid: true, number: inv.number, recorded: true });
    expect(await db.payment.count({ where: { invoiceId: inv.id } })).toBe(1);
    expect(await startTap(bid, inv.id)).toMatchObject({ ok: false, status: 409 }); // nothing owing now

    const paid = await db.invoice.findUniqueOrThrow({ where: { id: inv.id } });
    expect(tapIntentKey(paid)).not.toBe(tapIntentKey(inv)); // a new balance gets a new intent
    expect(await startTap(bid, "nope")).toMatchObject({ ok: false, status: 404 });
  }, 30_000);

  it("labels card brands", () => {
    expect(tapLabel({ type: "card_present", card_present: { brand: "visa" } })).toBe("Tap to Pay (Visa)");
    expect(tapLabel({ type: "interac_present" })).toBe("Tap to Pay (Interac)");
    expect(tapLabel(null)).toBe("Tap to Pay");
  });
});
