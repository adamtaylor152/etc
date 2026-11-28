import { describe, expect, it } from "vitest";
import { chargesForVisit } from "@/server/billing/charges";
import { REDO_HOURS, redoRefusal } from "@/server/ops/redo";
import { computeJobStatus } from "@/server/status/job";

const now = new Date("2026-11-28T12:00:00Z"), ago = (h: number) => new Date(now.getTime() - h * 3_600_000);
const visit = (o: object = {}) => ({ state: "COMPLETED", completedAt: ago(2), isRedo: false, redos: [], job: { kind: "ONE_OFF", closedAt: null }, ...o }) as Parameters<typeof redoRefusal>[0];

describe("who can book a redo", () => {
  it("clients: up to 24 hours, once, never a redo of a redo", () => {
    expect(REDO_HOURS).toBe(24);
    expect(redoRefusal(visit({ completedAt: ago(24) }), "client", now)).toBeNull();
    expect(redoRefusal(visit({ completedAt: ago(24.01) }), "client", now)).toMatch(/up to 24 hours/);
    expect(redoRefusal(visit({ redos: [{ state: "COMPLETED" }] }), "client", now)).toMatch(/already been redone/);
    expect(redoRefusal(visit({ isRedo: true }), "client", now)).toMatch(/already been redone/);
  });
  it("staff: any time, and again, but not while one is open", () => {
    expect(redoRefusal(visit({ completedAt: ago(5000), isRedo: true, redos: [{ state: "COMPLETED" }] }), "staff", now)).toBeNull();
    for (const by of ["client", "staff"] as const) {
      expect(redoRefusal(visit({ redos: [{ state: "SCHEDULED" }] }), by, now)).toMatch(/already booked/);
      expect(redoRefusal(visit({ state: "SKIPPED" }), by, now)).toMatch(/done/);
      // Reopening these would restart storms, repeats and invoices.
      for (const kind of ["SNOW_PLAN", "RECURRING"]) expect(redoRefusal(visit({ job: { kind, closedAt: now } }), by, now)).toMatch(/ended/);
      expect(redoRefusal(visit({ job: { kind: "ONE_OFF", closedAt: now } }), by, now)).toBeNull();
    }
  });
});

describe("a redo never charges", () => {
  const extras = [{ serviceKey: "walk", name: "Extra", unitPriceCents: 900 }], line = [{ name: "Work", quantity: 1, unitPriceCents: 5000, perVisit: true }];
  it.each([
    ["SNOW_PLAN", "PER_VISIT", "PER_PUSH"], ["SNOW_PLAN", "PER_VISIT", "PER_EVENT"], ["SNOW_PLAN", "PER_VISIT", "SEASONAL"],
    ["ONE_OFF", "PER_VISIT", null], ["ONE_OFF", "FIXED_PRICE", null], ["RECURRING", "PER_VISIT", null],
  ] as const)("%s %s %s", (kind, billingType, snowBillingMode) => {
    const job = { kind, billingType, snowBillingMode, pricePerPushCents: 3000, iceMelt: true, addonsIncluded: false, lineItems: line };
    const all = { iceMeltApplied: true, overrides: [{ name: "Own", quantity: 1, unitPriceCents: 7000 }], depthCm: 40, isReturn: true, returnPriceCents: 1500 };
    expect(chargesForVisit(job, { ...all, isRedo: true }, 500, extras)).toEqual([]);
    expect(chargesForVisit(job, all, 500, extras).length).toBeGreaterThan(0); // the same visit, not a redo, does charge
  });
});

describe("the Redo job status", () => {
  const job = { kind: "ONE_OFF" as const, closedAt: null, planPausedAt: null, asNeeded: false, billingType: "PER_VISIT" as const, hasInvoice: true, unbilledCharges: 0 };
  it("comes before everything else while a redo is open, and goes when it's done", () => {
    const done = { state: "COMPLETED" as const, scheduledDate: "2026-11-27" };
    for (const d of ["2026-11-20", "2026-11-28", "2026-12-01", null]) expect(computeJobStatus({ ...job, unbilledCharges: 2 }, [done, { state: "SCHEDULED", scheduledDate: d, isRedo: true }], "2026-11-28")).toBe("REDO");
    expect(computeJobStatus(job, [done, { state: "COMPLETED", scheduledDate: "2026-11-28", isRedo: true }], "2026-11-28")).not.toBe("REDO");
    expect(computeJobStatus({ ...job, closedAt: new Date() }, [{ state: "SCHEDULED", scheduledDate: null, isRedo: true }], "2026-11-28")).toBe("ARCHIVED");
  });
});
