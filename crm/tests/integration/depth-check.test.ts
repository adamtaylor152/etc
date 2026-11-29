// "Booked after a large snowfall: check the depth": which stops get it, that it carries no money to the crew, that Done
// asks the crew for a depth there, and that the depth they enter prices that visit's deep-snow tier (per visit only).
import { describe, expect, it, vi } from "vitest";
import { addDays, todayLocal, toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { depthReminders } from "@/server/ops/depth-check";
import { runStops } from "@/server/runner";

vi.mock("@/server/forecast", async (orig) => ({ ...(await orig<typeof import("@/server/forecast")>()), forecast: async () => [] }));
const me = { current: null as unknown };
vi.mock("@/server/auth", () => ({ currentUser: async () => me.current }));

let n = 0;
const uid = () => `${Date.now().toString(36)}${n++}${Math.random().toString(36).slice(2, 6)}`;
const today = todayLocal(), H = 3_600_000, ago = (h: number) => new Date(Date.now() - h * H);
const send = async (body: object) => (await import("@/app/api/run/route")).POST(new Request("http://x/api/run", { method: "POST", body: JSON.stringify(body) }));

/** A storm that finished two days ago at 8 cm, and one that started three hours ago at 6 cm. */
async function setup(settings: object = {}) {
  const bid = (await db.business.create({ data: { slug: `dc-${uid()}`, name: "T", settings } })).id;
  const user = (role: "OWNER" | "CREW") => db.user.create({ data: { businessId: bid, email: `${uid()}@example.com`, role } });
  const [owner, crew] = [await user("OWNER"), await user("CREW")];
  const season = await db.season.create({ data: { businessId: bid, name: uid(), startsOn: toDbDate(addDays(today, -60)), endsOn: toDbDate(addDays(today, 60)), defaultTriggerCm: 2 } });
  const storm = (x: object) => db.snowEvent.create({ data: { businessId: bid, seasonId: season.id, number: 1000 + n++, name: "S", ...x } });
  const before = await storm({ status: "COMPLETED", measuredCm: 8, activatedAt: ago(58), completedAt: ago(48) });
  const on = await storm({ status: "ACTIVE", measuredCm: 6, activatedAt: ago(3) });
  const place = async () => {
    const c = await db.client.create({ data: { businessId: bid, firstName: "Pat", lastName: "Lee", email: `${uid()}@example.com`, source: "PHONE" } });
    const p = await db.property.create({ data: { businessId: bid, clientId: c.id, formatted: `${n} Birch St SW, Calgary, AB`, normalized: uid() } });
    return { clientId: c.id, propertyId: p.id };
  };
  /** A plan at $30 a push, $15 more over 10 cm, with a stop on today's storm. `cleared`: hours ago its driveway was last done (in the earlier storm). */
  const plan = async (cleared?: number, job: object = {}) => {
    const j = await db.job.create({ data: { businessId: bid, number: 1000 + n++, ...(await place()), seasonId: season.id, kind: "SNOW_PLAN", title: "Every snowfall", billingType: "PER_VISIT", invoiceSchedule: "PER_SNOW_EVENT", snowBillingMode: "PER_PUSH", pricePerPushCents: 3000, depthTiers: [{ overCm: 10, addCents: 1500 }], ...job } });
    const visit = (x: object) => db.visit.create({ data: { businessId: bid, jobId: j.id, propertyId: j.propertyId, pushNumber: 1, source: "SNOW_EVENT", ...x } });
    if (cleared != null) await visit({ snowEventId: before.id, scheduledDate: toDbDate(addDays(today, -2)), state: "COMPLETED", completedAt: ago(cleared) });
    return visit({ snowEventId: on.id, scheduledDate: toDbDate(today), assignees: { create: { userId: crew.id } } });
  };
  const stop = async (visitId: string) => (await runStops(bid, today, crew.id)).find((s) => s.visitId === visitId)!;
  const charged = async (visitId: string) => (await db.visitCharge.findMany({ where: { visitId } })).reduce((t, c) => t + c.totalCents, 0);
  return { bid, owner, crew, season, before, on, place, plan, stop, charged };
}

describe("which stops are flagged", () => {
  it("one never cleared, with two storms' snow on it; not one cleared in the last storm; and nothing about money reaches the crew", async () => {
    const s = await setup();
    const fresh = await s.plan(), kept = await s.plan(50), day = await s.plan(undefined, {});
    await db.visit.update({ where: { id: day.id }, data: { depthCm: 4 } }); // an extra day's visit already carries its own new snow
    expect((await s.stop(fresh.id)).depthCheck).toBe(true);
    expect((await s.stop(kept.id)).depthCheck).toBe(false);
    expect((await s.stop(day.id)).depthCheck).toBe(false);
    const sees = JSON.stringify(await runStops(s.bid, today, s.crew.id));
    expect(sees).toContain('"depthCheck":true');
    expect(sees).not.toMatch(/price|cents|\$|"cm"/i);
    // The owner's page has the estimate: 8 cm then, 6 cm so far today.
    const rows = await db.visit.findMany({ where: { id: { in: [fresh.id, kept.id] } }, include: { job: true } });
    expect([...(await depthReminders(s.bid, rows))]).toEqual([[fresh.id, 14]]);
  });

  it("a one-time shovel booked after a deep storm ended, with no storm on: flagged by the business's first deep-snow depth", async () => {
    const s = await setup({ depthTiers: [{ overCm: 10, addCents: 1500 }] });
    await db.snowEvent.update({ where: { id: s.on.id }, data: { status: "COMPLETED", measuredCm: 25, completedAt: ago(1) } });
    await db.snowEvent.update({ where: { id: s.before.id }, data: { status: "CANCELLED" } });
    const at = await s.place();
    const job = await db.job.create({ data: { businessId: s.bid, number: 1000 + n++, ...at, kind: "ONE_OFF", title: "Snow shovelling", billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT" } });
    const v = await db.visit.create({ data: { businessId: s.bid, jobId: job.id, propertyId: at.propertyId, scheduledDate: toDbDate(today), source: "BOOKING", assignees: { create: { userId: s.crew.id } } } });
    expect((await s.stop(v.id)).depthCheck).toBe(true);
    await db.snowEvent.update({ where: { id: s.on.id }, data: { measuredCm: 9 } });
    expect((await s.stop(v.id)).depthCheck).toBe(false);
  });
});

describe("Done on a flagged stop", () => {
  it("asks the crew's phone for a depth; the depth entered is the visit's and prices its deep-snow tier", async () => {
    const s = await setup(), v = await s.plan();
    me.current = s.crew;
    const r = await send({ visitId: v.id, to: "COMPLETED", iceMeltApplied: false, depthAsk: true });
    expect([r.status, await r.json()]).toEqual([409, { error: "Enter the snow depth first" }]);
    expect((await db.visit.findUniqueOrThrow({ where: { id: v.id } })).state).toBe("SCHEDULED");
    expect(await (await send({ visitId: v.id, to: "COMPLETED", iceMeltApplied: false, depthAsk: true, depthCm: 18 })).json()).toEqual({ ok: true, state: "COMPLETED" });
    expect(await db.visit.findUniqueOrThrow({ where: { id: v.id } })).toMatchObject({ state: "COMPLETED", depthCm: 18 });
    expect(await s.charged(v.id)).toBe(4500);
    // Per visit only: the next stop at another address is the plain price at the storm's own 6 cm.
    const other = await s.plan(50);
    await send({ visitId: other.id, to: "COMPLETED", iceMeltApplied: false, depthAsk: true });
    expect(await s.charged(other.id)).toBe(3000);
  });

  it("is still taken from the owner, from a phone that can't ask, and when it was tapped a while ago with no signal", async () => {
    const s = await setup();
    const [a, b, c] = [await s.plan(), await s.plan(), await s.plan()];
    me.current = s.owner;
    expect((await send({ visitId: a.id, to: "COMPLETED", depthAsk: true })).status).toBe(200);
    me.current = s.crew;
    expect((await send({ visitId: b.id, to: "COMPLETED" })).status).toBe(200);
    expect((await send({ visitId: c.id, to: "COMPLETED", depthAsk: true, agoMs: 20 * 60_000 })).status).toBe(200);
    // No depth entered: the storm's own 6 cm, nothing charged from the estimate.
    for (const v of [a, b, c]) expect(await s.charged(v.id)).toBe(3000);
    // The owner's page still says so, with the estimate as it stood when the stop was done.
    const done = await db.visit.findMany({ where: { id: a.id }, include: { job: true } });
    expect([...(await depthReminders(s.bid, done, done[0].completedAt!))]).toEqual([[a.id, 14]]);
  });
});
