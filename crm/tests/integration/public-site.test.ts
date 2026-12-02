// etccrew.ca's tracker counts jobs booked: open jobs, and closed ones that had a completed visit.
// A job closed with every visit cancelled or skipped didn't happen and doesn't count.
import { expect, it } from "vitest";
import { GET } from "@/app/api/public/site/route";
import { todayLocal, toDbDate } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { createClient } from "@/server/ops/app-owner";
import { nextNumber } from "@/server/records";

const booked = async () => (await (await GET(new Request("http://x/api/public/site"))).json()).jobsBooked as number;

it("counts open jobs and closed jobs that were done, not closed ones that never happened", async () => {
  const bid = await businessId();
  const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
  const t = Date.now().toString(36);
  const clientId = await createClient(owner, { firstName: "Site", lastName: `Count${t}`, email: `site-${t}@example.test`, phone: "403-555-0188", address: `${t} Count Way SW, Calgary` });
  const property = await db.property.findFirstOrThrow({ where: { clientId } });
  const before = await booked();
  const add = async (closed: boolean, state: "SCHEDULED" | "COMPLETED" | "CANCELLED") => {
    const job = await db.job.create({ data: { businessId: bid, number: await nextNumber(db, bid, "JOB"), clientId, propertyId: property.id, kind: "ONE_OFF", title: `Count ${t}`, closedAt: closed ? new Date() : null } });
    await db.visit.create({ data: { businessId: bid, jobId: job.id, propertyId: property.id, scheduledDate: toDbDate(todayLocal()), state, completedAt: state === "COMPLETED" ? new Date() : null } });
  };
  await add(false, "SCHEDULED"); // open: booked
  await add(true, "COMPLETED"); // done: booked
  await add(true, "CANCELLED"); // closed, never happened: not booked
  expect(await booked()).toBe(before + 2);
});
