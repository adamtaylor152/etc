// Against a real database: a property's profit (integer cents; shared stops; estimates; a season price spread by days;
// discounts) and each person's pace, and that a crew member's own pace carries no money.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { businessId, db } from "@/server/db";
import { doneStops, myPace, propertyProfit, seasonShareCents, staffPace } from "@/server/ops/profit";
import { patchSettings } from "@/server/ops/settings";
import { REPORTS } from "@/server/reports";
import { getSettings } from "@/server/settings";

// For the Team goals page: an owner, a save that says where it went, and suggestions to offer whatever the database holds.
const session = { owner: null as unknown };
vi.mock("@/server/auth", () => ({ requireOwner: async () => session.owner }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Error(`to:${to}`); } }));
vi.mock("@/server/ops/profit", async (real) => ({ ...(await real<typeof import("@/server/ops/profit")>()), paceSuggestions: async () => ({ groups: { SNOW_STANDARD: { n: 40, median: 15 }, OTHER: { n: 30, median: 84 } }, all: { withUsual: 60, withinPct: 71 } }) }));

const tag = `pp${Date.now().toString(36)}`;
let n = 7_000_000 + Math.floor(Math.random() * 900_000);
const at = (day: string, hhmm = "19:00") => new Date(`2019-01-${day}T${hhmm}:00Z`); // 19:00Z = noon in Calgary
const JAN = { from: "2019-01-01", to: "2019-01-31" }, SEASON = { from: "2019-01-01", to: "2019-04-10" }; // a 100-day season
let bid: string, a: string, b: string, clientId: string;
const P: Record<string, string> = {}, J: Record<string, string> = {};

async function place(key: string, job: Record<string, unknown> = {}, property: Record<string, unknown> = {}) {
  const formatted = `${key} ${tag} Ledger Rd SW, Calgary`;
  P[key] = (await db.property.create({ data: { businessId: bid, clientId, formatted, normalized: formatted.toLowerCase(), ...property } })).id;
  J[key] = (await db.job.create({ data: { businessId: bid, number: ++n, clientId, propertyId: P[key], kind: "ONE_OFF", title: `Work ${key}`, ...job } })).id;
}
/** A completed visit: minutes on site (0 = no Arrived tap), who was on it, what it charged. */
async function visit(key: string, day: string, onSite: number, people: string[], chargeCents = 0, extra: Record<string, unknown> = {}) {
  const done = at(day);
  const v = await db.visit.create({ data: { businessId: bid, jobId: J[key], propertyId: P[key], state: "COMPLETED", completedAt: done, arrivedAt: onSite ? new Date(done.getTime() - onSite * 60_000) : null, completedById: people[0] ?? null, assignees: { create: people.map((userId) => ({ userId })) }, ...extra } });
  if (chargeCents) await db.visitCharge.create({ data: { businessId: bid, visitId: v.id, name: "Clearing", unitPriceCents: chargeCents, totalCents: chargeCents } });
  return v;
}
const invoice = (day: string, lines: { jobId: string; totalCents: number }[], extra: Record<string, unknown> = {}) => db.invoice.create({ data: {
  businessId: bid, clientId, number: ++n, etransferRef: `${tag}-${n}`, status: "AWAITING_PAYMENT", issuedOn: new Date(`2019-01-${day}T00:00:00Z`), totalCents: lines.reduce((s, l) => s + l.totalCents, 0),
  lineItems: { create: lines.map((l) => ({ ...l, name: "Work", unitPriceCents: l.totalCents })) }, ...extra,
} });

beforeAll(async () => {
  bid = await businessId();
  const mk = (who: string, hourlyCostCents: number) => db.user.create({ data: { businessId: bid, email: `${tag}-${who}@example.test`, role: "CREW", name: `${who} ${tag}`, hourlyCostCents } });
  [a, b] = (await Promise.all([mk("Ada", 3000), mk("Bo", 2501)])).map((u) => u.id);
  clientId = (await db.client.create({ data: { businessId: bid, firstName: "Ledger", lastName: tag, email: `${tag}@example.com`, source: "MANUAL" } })).id;

  // p1: a shared stop timed by Arrived/Done, one with a timer, one with nothing recorded, and an expense.
  await place("p1");
  await visit("p1", "10", 20, [a, b], 5000);
  const timed = await visit("p1", "11", 25, [a], 4000);
  await db.timeEntry.create({ data: { businessId: bid, userId: a, jobId: J.p1, visitId: timed.id, startedAt: at("11", "18:00"), endedAt: at("11", "18:30"), minutes: 30 } });
  await visit("p1", "12", 0, [b], 1000);
  await db.expense.create({ data: { businessId: bid, jobId: J.p1, date: new Date("2019-01-11T00:00:00Z"), description: "Salt", amountCents: 700 } });

  // p2: a snow plan on a large driveway with three timed visits (so it has a usual time: 12) and one nobody timed.
  await place("p2", { kind: "SNOW_PLAN", snowBillingMode: "PER_PUSH" }, { driveSize: "LARGE" });
  for (const [day, min] of [["07", 10], ["08", 12], ["09", 14]] as const) await visit("p2", day, min, [a], 3000);
  await visit("p2", "10", 0, [a], 3000);

  // p3: a seasonal plan: $500 over a 100-day season, its instalment invoiced in full in January, and one extra charge.
  const season = await db.season.create({ data: { businessId: bid, name: `Season ${tag}`, startsOn: new Date(`${SEASON.from}T00:00:00Z`), endsOn: new Date(`${SEASON.to}T00:00:00Z`) } });
  await place("p3", { kind: "SNOW_PLAN", snowBillingMode: "SEASONAL", seasonalPriceCents: 50_000, seasonId: season.id });
  await invoice("05", [{ jobId: J.p3, totalCents: 50_000 }], { instalmentKey: `${J.p3}:1` });
  await visit("p3", "15", 0, [], 1500);

  // p4 + p5: fixed-price work on one invoice with a $10 discount; a void invoice and a deposit that must not count.
  await place("p4"); await place("p5");
  await invoice("15", [{ jobId: J.p4, totalCents: 6000 }, { jobId: J.p5, totalCents: 4000 }], { discountCents: 1000 });
  await invoice("16", [{ jobId: J.p4, totalCents: 9999 }], { status: "VOID" });
  await invoice("17", [{ jobId: J.p4, totalCents: 2500 }], { kind: "DEPOSIT" });
});

describe("profit by property", () => {
  const run = async (r = JAN) => new Map((await propertyProfit(bid, r, { propertyIds: Object.values(P) })).map((p) => [p.property.id, p]));

  it("revenue is what the visits charged; labour is timers, else time on site × everyone on the stop; all in whole cents", async () => {
    const p1 = (await run()).get(P.p1)!;
    // Shared stop: 20 min × ($30.00 + $25.01) = 1000 + 833.67; the timed visit: its 30-minute timer, not its 25 minutes on site.
    expect(p1).toMatchObject({ visits: 3, avgMinutes: 23, revenueCents: 10_000, labourCents: 3334, expenseCents: 700, profitCents: 5966, marginPct: 60 });
    expect(p1.est).toEqual({ seasonCents: 0, onSite: 1, usual: 0, none: 1, uncosted: false });
    expect(p1.estimated).toBe("1 visit costed from time on site; 1 visit with no time: no labour counted");
    for (const v of [p1.revenueCents, p1.labourCents, p1.expenseCents, p1.profitCents]) expect(Number.isInteger(v)).toBe(true);
  });

  it("a visit with no times is costed from the property's usual time, and says so", async () => {
    const p2 = (await run()).get(P.p2)!;
    expect(p2).toMatchObject({ visits: 4, avgMinutes: 12, revenueCents: 12_000, labourCents: 2400, profitCents: 9600 }); // (10 + 12 + 14 + usual 12) min × $30/h
    expect(p2.est).toMatchObject({ onSite: 3, usual: 1, none: 0 });
  });

  it("a season price is spread by days, in place of its instalment invoices", async () => {
    expect(seasonShareCents(50_000, SEASON, JAN)).toBe(15_500); // 31 of 100 days
    expect(seasonShareCents(50_000, SEASON, { from: "2018-06-01", to: "2019-12-31" })).toBe(50_000);
    expect(seasonShareCents(50_000, SEASON, { from: "2019-04-10", to: "2019-04-30" })).toBe(500);
    expect(seasonShareCents(50_000, SEASON, { from: "2019-05-01", to: "2019-05-31" })).toBe(0);
    const p3 = (await run()).get(P.p3)!;
    expect(p3).toMatchObject({ revenueCents: 17_000, labourCents: 0, visits: 1 }); // 15,500 of the season + the $15 charge; not the $500 invoice
    expect(p3.est).toMatchObject({ seasonCents: 15_500, none: 1 });
    expect(p3.estimated).toMatch(/^season price spread by days/);
    expect((await run(SEASON)).get(P.p3)!.revenueCents).toBe(51_500);
  });

  it("invoiced work without a visit charge counts by invoice date, less its share of the discount; void and deposit invoices never", async () => {
    const rows = await run();
    expect(rows.get(P.p4)).toMatchObject({ revenueCents: 5400, visits: 0, estimated: "" });
    expect(rows.get(P.p5)!.revenueCents).toBe(3600);
    expect((await run({ from: "2019-02-01", to: "2019-02-28" })).has(P.p4)).toBe(false);
  });

  it("the report lists the least profitable first, with the estimates column", async () => {
    const t = await REPORTS["property-profit"].run(bid, JAN);
    const mine = t.rows.filter((r) => String(r[0]).includes(tag));
    expect(mine.map((r) => r[7])).toEqual([3600, 5400, 5966, 9600, 17_000]);
    expect(mine[2].slice(2)).toEqual([3, "23", 10_000, 3334, 700, 5966, "60%", "1 visit costed from time on site; 1 visit with no time: no labour counted"]);
  });
});

describe("pace", () => {
  it("each person's stops against the usual time; a shared stop counts for both; too few stops give a count and nothing else", async () => {
    const { people, untimed } = await staffPace(bid, JAN);
    const ada = people.find((p) => p.id === a)!, bo = people.find((p) => p.id === b)!;
    expect(ada.all).toMatchObject({ n: 5, enough: true, median: 14, withUsual: 3, overUsual: null, withinPct: null }); // 10, 12, 14, 20, 25
    expect(ada.groups.map((g) => [g.group, g.n, g.enough, g.median])).toEqual([["SNOW_LARGE", 3, false, null], ["OTHER", 2, false, null]]);
    expect(bo.all).toEqual({ n: 1, enough: false, median: null, withUsual: 0, overUsual: null, withinPct: null });
    expect(untimed).toBeGreaterThanOrEqual(3);
    const t = await REPORTS["staff-pace"].run(bid, JAN);
    expect(t.rows.find((r) => r[0] === `Bo ${tag}`)).toEqual([`Bo ${tag}`, "All stops", 1, "", "", "", "", "", "Not enough stops yet"]);
    expect(t.rows.find((r) => r[0] === `Ada ${tag}` && r[1] === "All stops")!.slice(2, 4)).toEqual([5, "14"]);
  });

  it("the goal shows against the group it is for", async () => {
    const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
    const before = await getSettings(db, bid);
    try {
      await patchSettings(owner, { goalSnowLargeMin: 15, goalWithinUsualPct: 80 });
      const large = (await staffPace(bid, JAN)).people.find((p) => p.id === a)!.groups[0];
      expect(large).toMatchObject({ label: "Snow · large driveway", goal: 15 });
      await expect(patchSettings(owner, { goalSnowLargeMin: 0 })).rejects.toThrow();
    } finally {
      await patchSettings(owner, { goalSnowLargeMin: before.goalSnowLargeMin, goalWithinUsualPct: before.goalWithinUsualPct });
    }
  });

  it("Team goals: a suggestion is offered, never typed in, so an untouched box saves no goal", async () => {
    const owner = session.owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
    const before = await getSettings(db, bid);
    const { default: Page } = await import("@/app/(owner)/settings/goals/page");
    const { saveGoals } = await import("@/app/(owner)/settings/actions");
    try {
      await patchSettings(owner, { goalSnowStandardMin: null, goalSnowLargeMin: 22, goalSnowOversizedMin: null, goalOtherMin: null, goalWithinUsualPct: null });
      const html = renderToStaticMarkup(await Page({ params: Promise.resolve({}), searchParams: Promise.resolve({}) }));
      expect(html).toContain(">Use 15<");
      // Save the page as it opened: every box as the browser would send it, with nothing typed.
      const form = new FormData();
      for (const [box, name] of html.matchAll(/<input[^>]*name="(goal\w+)"[^>]*>/g)) form.set(name, /\svalue="([^"]*)"/.exec(box)?.[1] ?? "");
      expect([...form.keys()]).toHaveLength(5);
      await expect(saveGoals(form)).rejects.toThrow("to:/settings/goals?saved=1");
      expect(await getSettings(db, bid)).toMatchObject({ goalSnowStandardMin: null, goalSnowLargeMin: 22, goalSnowOversizedMin: null, goalOtherMin: null, goalWithinUsualPct: null });
    } finally {
      await patchSettings(owner, { goalSnowStandardMin: before.goalSnowStandardMin, goalSnowLargeMin: before.goalSnowLargeMin, goalSnowOversizedMin: before.goalSnowOversizedMin, goalOtherMin: before.goalOtherMin, goalWithinUsualPct: before.goalWithinUsualPct });
    }
  });

  it("a crew member's own week: their stops only, in plain words, and no money anywhere in the data", async () => {
    const mine = await myPace({ id: a, businessId: bid }, "2019-01-07");
    expect(mine).toMatchObject({ done: 6, stops: 5, typical: 14, target: 12, enough: true });
    expect(mine.words).toBe("Right around the usual time for these stops. Solid work.");
    expect(await myPace({ id: b, businessId: bid }, "2019-01-07")).toMatchObject({ done: 2, stops: 1, typical: null, target: null });
    const { stops } = await doneStops(bid, { from: "2019-01-07", to: "2019-01-13" }, { userId: b });
    expect(stops.map((s) => s.propertyId).sort()).toEqual([P.p1, P.p1]); // never someone else's stops
    for (const data of [mine, stops]) expect(JSON.stringify(data)).not.toMatch(/price|cents|cost|\$/i);
  });
});
