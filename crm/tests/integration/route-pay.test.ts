// My route, for an owner: what each stop bills, and cash or an e-Transfer (with a tip) taken at the door.
import { describe, expect, it } from "vitest";
import { todayLocal, toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { payAtStop } from "@/server/ops/credits";
import { transitionVisit } from "@/server/ops/visits";
import { runStops } from "@/server/runner";

const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const today = todayLocal();
async function setup(role: "OWNER" | "CREW" = "OWNER") {
  const t = tag();
  const businessId = (await db.business.create({ data: { slug: `rp-${t}`, name: "T" } })).id;
  const owner = await db.user.create({ data: { businessId, email: `o-${t}@example.test`, name: "O", role } });
  const c = await db.client.create({ data: { businessId, firstName: "Dana", lastName: "Fox", email: "", phone: "403-555-0142", source: "MANUAL" } });
  const property = await db.property.create({ data: { businessId, clientId: c.id, formatted: `${t} Pay Rd SW, Calgary`, normalized: t } });
  const job = await db.job.create({ data: { businessId, number: 1, clientId: c.id, propertyId: property.id, kind: "ONE_OFF", title: "Snow shovelling", billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT", lineItems: { create: { name: "Snow shovelling", unitPriceCents: 3500, totalCents: 3500, perVisit: true } } } });
  const visit = await db.visit.create({ data: { businessId, jobId: job.id, propertyId: property.id, scheduledDate: toDbDate(today), assignees: { create: { userId: owner.id } } } });
  return { businessId, owner, visit, stop: async () => (await runStops(businessId, today, owner.id)).find((s) => s.visitId === visit.id)! };
}

describe("taking payment on the route", () => {
  it("shows the owner what the stop bills, then takes cash and a tip on its invoice", async () => {
    const s = await setup();
    expect((await s.stop()).bill).toMatchObject({ expected: true, lines: [{ name: "Snow shovelling", cents: 3500 }], invoice: null });
    await expect(payAtStop(s.owner, s.visit.id, { method: "CASH", amountCents: 3500, tipCents: 0 })).rejects.toThrow(/done first/);
    await transitionVisit(s.owner, s.visit.id, "COMPLETED");
    const done = (await s.stop()).bill!;
    expect(done).toMatchObject({ expected: false, invoice: { owingCents: 3500 } });
    await expect(payAtStop(s.owner, s.visit.id, { method: "CASH", amountCents: 4000, tipCents: 0 })).rejects.toThrow(/under Tip/);
    await payAtStop(s.owner, s.visit.id, { method: "CASH", amountCents: 3500, tipCents: 500 });
    const inv = await db.invoice.findUniqueOrThrow({ where: { id: done.invoice!.id }, include: { payments: true } });
    expect(inv.status).toBe("PAID");
    expect(inv.payments).toMatchObject([{ method: "CASH", amountCents: 3500, tipCents: 500 }]);
    expect((await s.stop()).bill!.invoice!.owingCents).toBe(0);
  });

  it("never shows prices to crew", async () => {
    const s = await setup("CREW");
    expect((await s.stop()).bill).toBeUndefined();
  });
});
