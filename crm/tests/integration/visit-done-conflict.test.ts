// A visit's Done must go through even when its per-visit invoice can't be made at that moment (a payment just took the
// deposit or credit it would use). The charges then wait, unbilled, for the billing run.
import { describe, expect, it, vi } from "vitest";
import { saveClient } from "@/server/clients";
import { todayLocal } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { approveQuote, convertQuote, createQuote, sendQuote } from "@/server/ops/quotes";
import { transitionVisit } from "@/server/ops/visits";
import { TransitionError } from "@/server/status/visit";

vi.mock("@/server/ops/invoices", async (orig) => ({
  ...(await orig<typeof import("@/server/ops/invoices")>()),
  invoiceUnbilled: vi.fn(async () => { throw new TransitionError("A deposit or credit was just used on another invoice. Refresh and try again."); }),
}));

describe("visit Done and a conflicting invoice", () => {
  it("completes the visit and leaves its charges for the billing run", async () => {
    const bid = await businessId();
    const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
    const t = Math.random().toString(36).slice(2, 10);
    const clientId = await saveClient(owner, {
      firstName: "Done", lastName: `Conflict${t}`, emails: [{ address: `done-${t}@example.test`, label: "Main" }], phones: [], tags: [], contacts: [],
      followUpQuotes: false, followUpInvoices: false, visitReminders: false, marketingOptOut: true, smsOptIn: false, doNotService: false, property: { formatted: `${t} Done Rd SW, Calgary` },
    });
    const q = await createQuote(owner, { clientId, title: "Yard", lines: [{ name: "Clean-up", quantity: 1, unitPriceCents: 10000, isOptional: false, isSelected: true }] });
    await sendQuote(owner, q.id);
    await approveQuote(q.id, { name: "Tester", selected: [], ip: null });
    const job = await convertQuote(owner, q.id, { date: todayLocal(), billingType: "PER_VISIT" });
    const visit = await db.visit.findFirstOrThrow({ where: { jobId: job.id } });

    await transitionVisit(owner, visit.id, "COMPLETED");

    expect((await db.visit.findUniqueOrThrow({ where: { id: visit.id } })).state).toBe("COMPLETED");
    const charges = await db.visitCharge.findMany({ where: { visitId: visit.id } });
    expect(charges.length).toBeGreaterThan(0);
    expect(charges.every((c) => c.invoiceLineItemId === null)).toBe(true);
    expect(await db.invoice.count({ where: { jobId: job.id, kind: "STANDARD" } })).toBe(0);
    expect(await db.activityEvent.count({ where: { entityId: visit.id, type: "invoice.deferred" } })).toBe(1); // the owner can see why
  }, 30_000);
});
