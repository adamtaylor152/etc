// Ahead or behind on a live route: what the crew's phone is sent to work it out, and the owner's line per person.
import { beforeAll, expect, it } from "vitest";
import { localDayStart, todayLocal, toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { teamPace } from "@/server/ops/team-pace";
import { routeVisits } from "@/server/routing";
import { runStops } from "@/server/runner";

const uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const noon = localDayStart(todayLocal()).getTime() + 12 * 3_600_000, at = (min: number) => new Date(noon + min * 60_000);
let bid: string, casey: { id: string }, robin: { id: string }, ids: string[];
beforeAll(async () => {
  bid = (await db.business.create({ data: { slug: `rp-${uid()}`, name: "T", settings: { goalSnowStandardMin: 10, serviceMinutes: 12 } } })).id;
  const user = (name: string) => db.user.create({ data: { businessId: bid, email: `${uid()}@example.com`, name, role: "CREW" } });
  [casey, robin] = [await user("Casey"), await user("Robin")];
  const season = await db.season.create({ data: { businessId: bid, name: uid(), startsOn: toDbDate("2026-01-01"), endsOn: toDbDate("2030-01-01"), defaultTriggerCm: 2 } });
  const c = await db.client.create({ data: { businessId: bid, firstName: "Pat", lastName: "Lee", email: `${uid()}@example.com`, source: "PHONE" } });
  // Six driveways in a row, 4 minutes apart in a straight line. Casey: two done 3 min quicker each, one skipped, on site at the fourth. Robin: one done.
  const stop = async (i: number, who: { id: string }, x: object) => {
    const p = await db.property.create({ data: { businessId: bid, clientId: c.id, formatted: `${i} Elm St SW`, normalized: uid(), lat: 50.9 + i * 0.018, lng: -114.1, driveSize: "STANDARD", routeSort: i } });
    const j = await db.job.create({ data: { businessId: bid, number: i, clientId: c.id, propertyId: p.id, seasonId: season.id, kind: "SNOW_PLAN", title: "Snow", billingType: "PER_VISIT", invoiceSchedule: "PER_SNOW_EVENT", snowBillingMode: "PER_PUSH", pricePerPushCents: 3000 } });
    return (await db.visit.create({ data: { businessId: bid, jobId: j.id, propertyId: p.id, scheduledDate: toDbDate(todayLocal()), assignees: { create: { userId: who.id } }, ...x } })).id;
  };
  const done = (from: number, to: number, by: { id: string }) => ({ state: "COMPLETED" as const, arrivedAt: at(from), completedAt: at(to), completedById: by.id });
  ids = [
    await stop(1, casey, done(0, 7, casey)), await stop(2, casey, done(11, 18, casey)), await stop(3, casey, { state: "SKIPPED", skippedAt: at(20), skipReason: "NO_ACCESS" }),
    await stop(4, casey, { state: "IN_PROGRESS", arrivedAt: at(26) }), await stop(5, casey, {}),
    await stop(6, robin, done(0, 30, robin)), await stop(7, robin, {}),
  ];
});

it("sends the crew each stop's target minutes and its own times, and still no money", async () => {
  const stops = await runStops(bid, todayLocal(), casey.id);
  expect(stops.map((s) => s.visitId)).toEqual(ids.slice(0, 5)); // only Casey's
  expect(stops[0]).toMatchObject({ targetMin: 10, arrivedAt: at(0).getTime(), doneAt: at(7).getTime(), doneBy: casey.id }); // no usual time yet: the owner's goal for a standard driveway
  expect(stops[2]).toMatchObject({ state: "SKIPPED", doneAt: null, doneBy: null });
  expect(stops[3]).toMatchObject({ arrivedAt: at(26).getTime(), doneAt: null });
  expect(JSON.stringify(stops)).not.toMatch(/cents|price/i);
});

it("tells the owner who is ahead or behind and when their last stop should be done", async () => {
  const { visits } = await routeVisits(bid, { scheduledDate: toDbDate(todayLocal()) });
  const rows = await teamPace(bid, visits, at(30));
  // Casey: 7 and 7 against 10 and 10 = 6 ahead (the skipped stop says nothing). Left: 3 more minutes here (7 at this
  // pace, 4 gone), a 4 minute drive, 7 there = 14: 12:44, said as 12:45.
  expect(rows.find((r) => r.id === casey.id)).toMatchObject({ name: "Casey", left: 2, timed: 2, aheadMin: 6, finishAt: at(45).getTime() });
  // Robin: one stop is not a pace. The stop left at its target, 4 minutes away: 12:44.
  expect(rows.find((r) => r.id === robin.id)).toMatchObject({ timed: 1, aheadMin: null, finishAt: at(45).getTime() });
});
