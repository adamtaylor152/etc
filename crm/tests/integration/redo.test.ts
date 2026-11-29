// Free redos against the real database: who can book, one at a time, never charged, jobs reopened and closed again.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bookRedo, type RedoInput } from "@/server/ops/redo";
import { jobProfit } from "@/server/ops/costing";
import { createStorm } from "@/server/ops/storms";
import { addVisitExtra, deleteVisit, setVisitLines, transitionVisit } from "@/server/ops/visits";
import { tools } from "@/server/ops/voice";
import { dateOnly, todayLocal, toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { jobsWithStatus } from "@/server/queries";

vi.mock("@/server/forecast", async (orig) => ({ ...(await orig<typeof import("@/server/forecast")>()), forecast: async () => [] }));
beforeEach(() => { vi.stubEnv("OWNER_EMAILS", "owner@example.com"); });
afterEach(() => { vi.unstubAllEnvs(); });

let n = 0;
const uid = () => `${Date.now().toString(36)}${n++}${Math.random().toString(36).slice(2, 6)}`;
const HOURS = Object.fromEntries(["0", "1", "2", "3", "4", "5", "6"].map((d) => [d, ["00:00", "23:59"]]));
const number = () => `+1587${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`;

async function setup(o: { settings?: object; hoursAgo?: number; job?: object } = {}) {
  const b = await db.business.create({ data: { slug: `r-${uid()}`, name: "T", settings: o.settings ?? {} } });
  const [a, other] = await Promise.all([1, 2].map(() => db.user.create({ data: { businessId: b.id, email: `${uid()}@example.com`, role: "OWNER", workHours: HOURS } })));
  const phone = number();
  const client = await db.client.create({ data: { businessId: b.id, firstName: "Pat", lastName: "Lee", email: `${uid()}@example.com`, phone, source: "PHONE" } });
  const property = await db.property.create({ data: { businessId: b.id, clientId: client.id, formatted: "5 Elm St SW, Calgary", normalized: uid() } });
  const job = await db.job.create({ data: { businessId: b.id, number: 1, clientId: client.id, propertyId: property.id, kind: "ONE_OFF", title: "Snow shovelling", billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT", lineItems: { create: [{ name: "Shovel", quantity: 1, unitPriceCents: 3500, totalCents: 3500, perVisit: true }] }, ...o.job } });
  const visit = await db.visit.create({ data: { businessId: b.id, jobId: job.id, propertyId: property.id, scheduledDate: toDbDate(todayLocal()), state: "COMPLETED", completedAt: new Date(Date.now() - (o.hoursAgo ?? 2) * 3_600_000), assignees: { create: { userId: a.id } } } });
  const mine: RedoInput = { businessId: b.id, visitId: visit.id, reason: "Missed the side walk", by: "client", clientId: client.id, via: "web" };
  const staff = (x: object = {}): RedoInput => ({ businessId: b.id, visitId: visit.id, reason: "Missed the side walk", by: "staff", userId: a.id, confirmLate: false, ...x }) as RedoInput;
  const first = async () => { const { days } = (await tools.redo_times(b.id, phone, {})) as { days: { date: string; windows: { key: string }[] }[] }; return { date: days[0].date, window: days[0].windows[0].key }; };
  return { bid: b.id, a, other, phone, client, property, job, visit, mine, staff, first };
}
const redos = (visitId: string) => db.visit.findMany({ where: { redoOfId: visitId }, include: { assignees: true, charges: true } });
const notices = (bid: string, template = "owner.notice") => db.emailMessage.findMany({ where: { businessId: bid, template } });

describe("booking a redo", () => {
  it("a client picks a time: same person, confirmed, owner and client told, job shows Redo", async () => {
    const s = await setup(), slot = await s.first();
    const { when } = await bookRedo({ ...s.mine, ...slot });
    const [r] = await redos(s.visit.id);
    expect(r).toMatchObject({ isRedo: true, state: "SCHEDULED", anytime: false, redoReason: "Missed the side walk", snowEventId: null });
    expect([dateOnly(r.scheduledDate), r.assignees.map((x) => x.userId)]).toEqual([slot.date, [s.a.id]]);
    expect(when).toContain("(");
    expect((await notices(s.bid))[0].props).toMatchObject({ body: expect.stringContaining("Missed the side walk") });
    expect(await notices(s.bid, "visit.scheduled")).toHaveLength(1);
    expect((await jobsWithStatus({ id: s.job.id }))[0].status).toBe("REDO");
  });
  it("no time works: booked without one, and the owner is told it needs one", async () => {
    const s = await setup();
    await bookRedo(s.mine);
    expect((await redos(s.visit.id))[0].scheduledDate).toBeNull();
    expect((await notices(s.bid))[0].props).toMatchObject({ title: expect.stringContaining("needs a time") });
    expect(await jobProfit(s.bid, s.job.id)).toMatchObject({ revenueCents: 3500, expected: false }); // the free redo adds nothing
  });
  it("clients are refused after 24 hours; staff are warned, then can", async () => {
    const s = await setup({ hoursAgo: 25 });
    await expect(bookRedo(s.mine)).rejects.toThrow("up to 24 hours");
    expect(((await tools.redo_times(s.bid, s.phone, {})) as { error: string }).error).toMatch(/Nothing finished/);
    expect(((await tools.book_redo(s.bid, s.phone, { visit_id: s.visit.id, reason: "Missed it" })) as { error: string }).error).toMatch(/up to 24 hours/);
    await expect(bookRedo(s.staff())).rejects.toThrow("more than 24 hours ago");
    expect(await redos(s.visit.id)).toEqual([]);
    await bookRedo(s.staff({ confirmLate: true, date: todayLocal() }));
    expect(await redos(s.visit.id)).toHaveLength(1);
    expect(await db.activityEvent.findFirst({ where: { businessId: s.bid, type: "visit.redo_booked" } })).toMatchObject({ actorUserId: s.a.id, data: { late: true, via: "staff" } });
  });
  it("deleting a redo that reopened its job closes the job again", async () => {
    const s = await setup();
    await db.job.update({ where: { id: s.job.id }, data: { closedAt: new Date() } });
    await bookRedo(s.mine);
    expect((await db.job.findUniqueOrThrow({ where: { id: s.job.id } })).closedAt).toBeNull();
    await deleteVisit({ id: s.a.id, businessId: s.bid } as never, (await redos(s.visit.id))[0].id);
    expect((await db.job.findUniqueOrThrow({ where: { id: s.job.id } })).closedAt).not.toBeNull();
  });
  it("within 24 hours staff aren't asked to confirm", async () => {
    const s = await setup();
    await bookRedo(s.staff());
    expect(await redos(s.visit.id)).toHaveLength(1);
  });
  it("only theirs, only once, only when it's on; a redo can't be redone by the client", async () => {
    const s = await setup(), stranger = await setup();
    await expect(bookRedo({ ...s.mine, clientId: stranger.client.id } as RedoInput)).rejects.toThrow("Visit not found");
    expect(await tools.book_redo(stranger.bid, stranger.phone, { visit_id: s.visit.id, reason: "Missed it" })).toHaveProperty("error");
    const tries = await Promise.allSettled([1, 2, 3].map(() => bookRedo(s.mine)));
    expect(tries.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const [r] = await redos(s.visit.id);
    await transitionVisit({ id: s.a.id, businessId: s.bid }, r.id, "COMPLETED");
    await expect(bookRedo(s.mine)).rejects.toThrow("already been redone");
    await expect(bookRedo({ ...s.mine, visitId: r.id })).rejects.toThrow("already been redone");
    const off = await setup({ settings: { clientRedo: false } });
    await expect(bookRedo(off.mine)).rejects.toThrow("right now");
    expect(((await tools.my_account(off.bid, off.phone, {})) as { redo: unknown[] }).redo).toEqual([]);
    await bookRedo(off.staff()); // staff still can
  });
  it("two clients can't take the last opening", async () => {
    const s = await setup();
    await db.user.updateMany({ where: { businessId: s.bid, id: s.other.id }, data: { active: false } });
    const slot = { ...(await s.first()), window: "evening" };
    const v2 = await db.visit.create({ data: { businessId: s.bid, jobId: s.job.id, propertyId: s.property.id, scheduledDate: toDbDate(todayLocal()), state: "COMPLETED", completedAt: new Date() } });
    const r = await Promise.allSettled([bookRedo({ ...s.mine, ...slot }), bookRedo({ ...s.mine, ...slot, visitId: v2.id })]);
    expect(r.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
  });
});

describe("no extra charge, anywhere", () => {
  it("finishing a redo makes no charge and no invoice, even with ice melt; nothing can be added to it", async () => {
    const s = await setup();
    await bookRedo(s.staff({ date: todayLocal() }));
    const [r] = await redos(s.visit.id), user = { id: s.a.id, businessId: s.bid };
    const svc = await db.service.create({ data: { businessId: s.bid, key: uid(), name: "Extra", category: "SNOW", pricingMode: "FIXED", unitPriceCents: 900, active: true } });
    await expect(addVisitExtra(s.client, r.id, svc.id)).rejects.toThrow("can't be added");
    await expect(setVisitLines(user, r.id, [{ name: "Own", quantity: 1, unitPriceCents: 5000 }])).rejects.toThrow("never charged");
    await transitionVisit(user, r.id, "COMPLETED", { iceMeltApplied: true });
    expect((await redos(s.visit.id))[0].charges).toEqual([]);
    expect(await db.invoice.count({ where: { businessId: s.bid } })).toBe(0);
    expect((await jobsWithStatus({ id: s.job.id }))[0].status).not.toBe("REDO");
  });
  it("a closed one-off job opens for the redo and closes again; a closed plan isn't reopened", async () => {
    const s = await setup({ job: { closedAt: new Date() } });
    await bookRedo({ ...s.mine });
    expect((await db.job.findUniqueOrThrow({ where: { id: s.job.id } })).closedAt).toBeNull();
    const [r] = await redos(s.visit.id);
    await transitionVisit({ id: s.a.id, businessId: s.bid }, r.id, "COMPLETED");
    expect((await db.job.findUniqueOrThrow({ where: { id: s.job.id } })).closedAt).not.toBeNull();
    const plan = await setup({ job: { closedAt: new Date(), kind: "SNOW_PLAN", pricePerPushCents: 3000 } });
    for (const i of [plan.mine, plan.staff()]) await expect(bookRedo(i)).rejects.toThrow("ended");
  });
  it("a storm doesn't sweep a redo into its round", async () => {
    const s = await setup();
    await bookRedo(s.mine); // no date: exactly what a storm picks up
    const season = await db.season.create({ data: { businessId: s.bid, name: uid(), startsOn: toDbDate(todayLocal()), endsOn: toDbDate(todayLocal()) } });
    expect(season.id).toBeTruthy();
    const storm = await createStorm({ id: s.a.id, businessId: s.bid }, { forecastCm: 5 });
    const { startStorm } = await import("@/server/ops/storms");
    await startStorm({ id: s.a.id, businessId: s.bid }, storm.id, 10);
    expect((await redos(s.visit.id))[0]).toMatchObject({ snowEventId: null, scheduledDate: null });
  });
});

describe("with the assistant", () => {
  it("my_account lists what can be redone; redo_times and book_redo book it, free", async () => {
    const s = await setup();
    expect(((await tools.my_account(s.bid, s.phone, {})) as { redo: object[] }).redo).toMatchObject([{ visit_id: s.visit.id, what: "Snow shovelling" }]);
    const slot = await s.first();
    expect(await tools.book_redo(s.bid, s.phone, { visit_id: s.visit.id, reason: "Missed it", date: slot.date })).toHaveProperty("error"); // half a time
    expect(await tools.book_redo(s.bid, s.phone, { visit_id: s.visit.id, reason: "Missed it", ...slot })).toMatchObject({ ok: true, charge: "none" });
    expect(((await tools.my_account(s.bid, s.phone, {})) as { redo: object[] }).redo).toEqual([]);
    const [up] = ((await tools.my_account(s.bid, s.phone, {})) as { visits: { what: string; visit_id: string }[] }).visits;
    expect(up.what).toBe("Free redo: Snow shovelling");
    expect((await redos(s.visit.id))[0].id).toBe(up.visit_id);
  });
});
