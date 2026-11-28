// The phone app's team screens against a real database: the week's time sheet (per person, by day, running clocks,
// approvals), stopping a forgotten clock and adding time by hand; and a month of expenses with a receipt, by category.
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { saveClient } from "@/server/clients";
import { addDays, mondayOf, todayLocal } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { nextNumber } from "@/server/records";
import { expenseForm, expenseMonth, timesheetWeek } from "@/server/ops/app-team";
import { addExpense, addTime, approveTime, clockIn, clockOut, deleteExpense, deleteTime, parseHours, stopEntry, unapproveTime } from "@/server/ops/costing";

const tag = () => Math.random().toString(36).slice(2, 10);

async function setup() {
  const bid = await businessId();
  const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
  const t = tag();
  const mk = (who: string) => db.user.create({ data: { businessId: bid, email: `team-${who}-${t}@example.test`, role: "CREW", name: `Team ${who} ${t}` } });
  const [crew, other] = [await mk("crew"), await mk("other")];
  const clientId = await saveClient(owner, {
    firstName: "Team", lastName: `Sheet${t}`, emails: [], phones: [], tags: [], contacts: [],
    followUpQuotes: false, followUpInvoices: false, visitReminders: false, marketingOptOut: true, smsOptIn: false, doNotService: false, property: { formatted: `${t} Team Rd SW, Calgary` },
  });
  const property = await db.property.findFirstOrThrow({ where: { clientId } });
  const number = await nextNumber(db, bid, "JOB");
  const job = await db.job.create({ data: { businessId: bid, number, clientId, propertyId: property.id, kind: "ONE_OFF", title: `Salt run ${t}` } });
  return { bid, owner, crew, other, job, t };
}

describe("app team: time sheets", () => {
  it("shows the week by person and by day, approves a person's week, stops a forgotten clock and adds time by hand", async () => {
    const { bid, owner, crew, other } = await setup();
    const today = todayLocal();
    await clockIn(crew);
    await clockOut(crew);
    await addTime(owner, { userId: crew.id, date: today, minutes: parseHours("1:30"), note: "Shovelling" });
    await clockIn(other); // left running

    let w = await timesheetWeek(bid);
    expect(w).toMatchObject({ monday: mondayOf(today), sunday: addDays(mondayOf(today), 6), thisWeek: true, prev: addDays(mondayOf(today), -7) });
    const me = w.people.find((p) => p.id === crew.id)!;
    expect(me.days).toHaveLength(7);
    expect(me.days.find((d) => d.date === today)!.minutes).toBeGreaterThanOrEqual(91);
    expect(me).toMatchObject({ canApprove: true, canUnapprove: false, approvedMinutes: 0, running: false });
    const theirs = w.days.find((d) => d.date === today)!.entries.filter((e) => e.userId === other.id);
    expect(theirs).toMatchObject([{ running: true, approved: false, job: null }]);
    expect(w.people.find((p) => p.id === other.id)!.running).toBe(true);

    // Approve one person's week: theirs locks, the other person's is untouched.
    await approveTime(owner, { userId: crew.id, from: w.monday, to: w.sunday });
    w = await timesheetWeek(bid, today);
    const after = w.people.find((p) => p.id === crew.id)!;
    expect(after).toMatchObject({ canApprove: false, canUnapprove: true, openMinutes: 0 });
    expect(after.approvedMinutes).toBe(after.totalMinutes);
    const approved = w.days.flatMap((d) => d.entries).filter((e) => e.userId === crew.id);
    expect(approved.every((e) => e.approved)).toBe(true);
    await expect(deleteTime(owner, approved[0].id)).rejects.toThrow("approved");
    await unapproveTime(owner, { userId: crew.id, from: w.monday, to: w.sunday });
    expect((await timesheetWeek(bid)).people.find((p) => p.id === crew.id)!.canApprove).toBe(true);

    // Stop the forgotten clock: it finishes and can then be approved.
    await stopEntry(owner, theirs[0].id);
    w = await timesheetWeek(bid);
    expect(w.days.flatMap((d) => d.entries).find((e) => e.id === theirs[0].id)).toMatchObject({ running: false });
    expect(w.people.find((p) => p.id === other.id)).toMatchObject({ running: false, canApprove: true });

    // Another week is empty for them, and a bad week string falls back to this week.
    expect((await timesheetWeek(bid, addDays(today, -14))).people.find((p) => p.id === crew.id)!.totalMinutes).toBe(0);
    expect((await timesheetWeek(bid, "nope")).monday).toBe(mondayOf(today));
    expect(await timesheetWeek("someone-else")).toMatchObject({ people: [], days: [] });
  }, 30_000);

  it("adds time only for someone on the team, within a day", async () => {
    const { owner, crew } = await setup();
    await expect(addTime(owner, { userId: "nobody", date: todayLocal(), minutes: 60 })).rejects.toThrow("Pick someone");
    await expect(addTime(owner, { userId: crew.id, date: todayLocal(), minutes: parseHours("25") })).rejects.toThrow("up to 24 hours");
    expect([parseHours("1.5"), parseHours("1:30"), parseHours("90m")]).toEqual([90, 90, 90]);
  });
});

describe("app team: expenses", () => {
  it("lists a month newest first, filters by category, opens the receipt, and deletes", async () => {
    const { bid, owner, job, t } = await setup();
    const month = todayLocal().slice(0, 7);
    const photo = await sharp({ create: { width: 40, height: 40, channels: 3, background: { r: 200, g: 100, b: 50 } } }).jpeg().toBuffer();
    const salt = await addExpense(owner, { date: `${month}-01`, category: "Ice melt / salt", description: `Salt ${t}`, amountCents: 4599, gstCents: 219, vendor: "Co-op", jobId: job.id, receipt: { bytes: photo, contentType: "image/jpeg", filename: "r.jpg" } });
    const fuel = await addExpense(owner, { date: `${month}-02`, category: "Fuel", description: `Gas ${t}`, amountCents: 6000 });
    await expect(addExpense(owner, { date: `${month}-02`, category: "Fuel", description: "x", amountCents: 100, gstCents: 200 })).rejects.toThrow("GST");
    await expect(addExpense(owner, { date: `${month}-02`, category: "Fuel", description: "x", amountCents: 100, jobId: "gone" })).rejects.toThrow("job is gone");

    const all = await expenseMonth(bid, { month });
    const mine = all.expenses.filter((e) => e.description.endsWith(t));
    expect(mine.map((e) => e.id)).toEqual([fuel.id, salt.id]); // newest date first
    expect(mine[1]).toMatchObject({ category: "Ice melt / salt", vendor: "Co-op", gstCents: 219, jobId: job.id, job: `#${job.number} Salt run ${t}` });
    expect(mine[1].receiptUrl).toMatch(new RegExp(`^/api/media/${salt.attachmentId}/lg\\?exp=\\d+&sig=`));
    expect(mine[0].receiptUrl).toBeNull();
    expect(all.totalCents).toBeGreaterThanOrEqual(10599);

    const fuelOnly = await expenseMonth(bid, { month, category: "Fuel" });
    expect(fuelOnly.category).toBe("Fuel");
    expect(fuelOnly.expenses.every((e) => e.category === "Fuel")).toBe(true);
    expect(fuelOnly.expenses.some((e) => e.id === salt.id)).toBe(false);
    expect((await expenseMonth(bid, { month, category: "Not a category" })).category).toBeNull();
    expect((await expenseMonth(bid, { month: "2026-13" })).month).toBe(month);
    expect((await expenseMonth(bid, { month: "2026-01" })).prev).toBe("2025-12");

    const form = await expenseForm(bid);
    expect(form.categories).toContain("Fuel");
    expect(form.jobs.find((j) => j.id === job.id)).toMatchObject({ number: job.number, client: `Team Sheet${t}` });

    await deleteExpense({ id: "x", businessId: "someone-else" }, fuel.id); // another business can't
    expect((await expenseMonth(bid, { month })).expenses.some((e) => e.id === fuel.id)).toBe(true);
    await deleteExpense(owner, fuel.id);
    expect((await expenseMonth(bid, { month })).expenses.some((e) => e.id === fuel.id)).toBe(false);
  }, 30_000);
});
