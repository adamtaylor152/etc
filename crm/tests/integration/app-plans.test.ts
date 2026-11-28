// The phone app's recurring jobs and snow plans against a real database: the app's input becomes the same rule, billing
// and tiers the web forms build, and the job screen (jobDetail) shows the schedule, pause, invoicing and plan terms.
import { describe, expect, it } from "vitest";
import { addDays, todayLocal } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { PlanTermsIn, RepeatIn, keepPeople, planDefaults, toPlanBilling, toRepeat, toTiers } from "@/server/ops/app-plans";
import { jobDetail } from "@/server/ops/app-sales";
import { createRecurringJob, createSnowPlan, setPlanPaused, setRecurringInvoicing, setRecurringPause, updatePlan, updateRecurrence } from "@/server/ops/jobs";
import { TransitionError } from "@/server/status/visit";

async function setup(tag: string) {
  const bid = await businessId();
  const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
  const t = `${tag}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const client = await db.client.create({ data: { businessId: bid, firstName: "Plans", lastName: t, email: `plans-${t}@example.com`, source: "MANUAL" } });
  const formatted = `${t} Plan Rd SW, Calgary`;
  const property = await db.property.create({ data: { businessId: bid, clientId: client.id, formatted, normalized: formatted.toLowerCase() } });
  return { bid, owner, ids: { clientId: client.id, propertyId: property.id }, today: todayLocal() };
}

describe("app plans", () => {
  it("reads the repeat rule the way the web form does", () => {
    const today = "2026-12-01";
    expect(toRepeat(RepeatIn.parse(null))).toBeNull(); // as needed
    expect(toRepeat(RepeatIn.parse({ freq: "WEEKLY", interval: 2, byDay: [1, 3], monthDay: 5, nth: 2, startsOn: today, endsOn: "2027-01-01", count: 6 })))
      .toEqual({ freq: "WEEKLY", interval: 2, byDay: [1, 3], monthDay: null, nth: null, startsOn: today, endsOn: null, count: 6 });
    expect(toRepeat(RepeatIn.parse({ freq: "MONTHLY", byDay: [4, 5], nth: -1, monthDay: 10, startsOn: today })))
      .toEqual({ freq: "MONTHLY", interval: 1, byDay: [4], monthDay: null, nth: -1, startsOn: today, endsOn: null, count: null });
    expect(toRepeat(RepeatIn.parse({ freq: "MONTHLY", byDay: [2], monthDay: -1, startsOn: today })))
      .toMatchObject({ byDay: [], monthDay: -1, nth: null });
    expect(RepeatIn.safeParse({ freq: "MONTHLY", monthDay: 31, startsOn: today }).success).toBe(false);
    expect(toTiers([{ overCm: 20, addCents: 900 }, { overCm: 10, addCents: 500 }])).toEqual([{ overCm: 10, addCents: 500 }, { overCm: 20, addCents: 900 }]); // sorted, as the web form
    expect(() => toTiers([{ overCm: 10, addCents: 500 }, { overCm: 10, addCents: 900 }])).toThrow(TransitionError);
    expect(toPlanBilling({ mode: "PER_EVENT", seasonalPriceCents: 5000, instalments: 3, firstDueOn: null, addonsIncluded: true })).toEqual({ mode: "PER_EVENT" });
  });

  it("a recurring job: every two weeks at a time, schedule change keeps its people, pause / resume, invoicing", async () => {
    const { bid, owner, ids, today } = await setup("r");
    const job = await createRecurringJob(owner, {
      ...ids, title: "Bins", lines: [{ name: "Bin cleaning", quantity: 1, unitPriceCents: 2500 }],
      repeat: toRepeat(RepeatIn.parse({ freq: "WEEKLY", interval: 2, byDay: [], startsOn: today })), defaults: { startTime: "08:00", endTime: "09:30", assigneeIds: [owner.id] },
      billing: { method: "PER_VISIT", when: "MONTHLY", invoiceDay: 10 },
    });
    let d = (await jobDetail(bid, job.id))!;
    expect(d.plan).toBeNull();
    expect(d.recurring).toMatchObject({ asNeeded: false, rule: { freq: "WEEKLY", interval: 2, startsOn: today }, startTime: "08:00", endTime: "09:30", invoiceWhen: "MONTHLY", invoiceDay: 10, fixedMonthly: false, pausedNow: false });
    const before = d.visits.length;
    expect(before).toBeGreaterThanOrEqual(6);

    // The app sends only the rule and the time: the job keeps its people.
    const row = await db.job.findUniqueOrThrow({ where: { id: job.id } });
    await updateRecurrence(owner, job.id, toRepeat(RepeatIn.parse({ freq: "WEEKLY", byDay: [], startsOn: today })), keepPeople({ startTime: null, endTime: null }, row));
    d = (await jobDetail(bid, job.id))!;
    expect(d.recurring).toMatchObject({ rule: { interval: 1 }, startTime: null, endTime: null });
    expect(d.visits.length).toBeGreaterThan(before);
    expect((await db.job.findUniqueOrThrow({ where: { id: job.id } })).defaultAssigneeIds).toEqual([owner.id]);
    expect(d.visits.every((v) => v.people.length === 1)).toBe(true);

    const from = addDays(today, 1), until = addDays(today, 30);
    await setRecurringPause(owner, job.id, from, until);
    d = (await jobDetail(bid, job.id))!;
    expect(d.recurring).toMatchObject({ pausedFrom: from, pausedUntil: until, pausedNow: true });
    expect(d.visits.some((v) => v.date && v.date >= from && v.date <= until)).toBe(false);
    await setRecurringPause(owner, job.id, null, null);
    d = (await jobDetail(bid, job.id))!;
    expect(d.recurring).toMatchObject({ pausedFrom: null, pausedNow: false });
    expect(d.visits.some((v) => v.date && v.date >= from && v.date <= until)).toBe(true);

    await setRecurringInvoicing(owner, job.id, "AFTER_EACH_VISIT", null);
    expect((await jobDetail(bid, job.id))!.recurring).toMatchObject({ invoiceWhen: "AFTER_EACH_VISIT", invoiceDay: null });
  }, 30_000);

  it("a fixed monthly price can't be invoiced after each visit; as needed makes no visits", async () => {
    const { bid, owner, ids } = await setup("f");
    const job = await createRecurringJob(owner, { ...ids, title: "Lawn", lines: [{ name: "Mow", quantity: 1, unitPriceCents: 12000 }], repeat: null, billing: { method: "FIXED_PRICE", when: "MONTHLY", invoiceDay: null } });
    const d = (await jobDetail(bid, job.id))!;
    expect(d.recurring).toMatchObject({ asNeeded: true, rule: null, describe: "As needed", fixedMonthly: true, monthlyPriceCents: 12000 });
    expect(d.visits).toHaveLength(0);
    await expect(setRecurringInvoicing(owner, job.id, "AFTER_EACH_VISIT", null)).rejects.toThrow(TransitionError);
  }, 30_000);

  it("a snow plan: tiers and billing as sent, edit, pause / resume, and the form's defaults", async () => {
    const { bid, owner, ids } = await setup("s");
    const t = PlanTermsIn.parse({ triggerCm: 5, pricePerPushCents: 3500, iceMelt: true, depthTiers: [{ overCm: 15, addCents: 1000 }], billing: { mode: "PER_EVENT" } });
    const job = await createSnowPlan(owner, { ...ids, triggerCm: t.triggerCm, pricePerPushCents: t.pricePerPushCents, iceMelt: t.iceMelt, billing: toPlanBilling(t.billing), depthTiers: toTiers(t.depthTiers) });
    let d = (await jobDetail(bid, job.id))!;
    expect(d.recurring).toBeNull();
    expect(d.plan).toMatchObject({ triggerCm: 5, pricePerPushCents: 3500, iceMelt: true, extraWalk: false, paused: false, depthTiers: [{ overCm: 15, addCents: 1000 }], billing: { mode: "PER_EVENT" }, billingLocked: false });
    expect(d.plan!.season).toBeTruthy();

    await updatePlan(owner, job.id, { triggerCm: null, pricePerPushCents: 4000, iceMelt: false, extraWalk: false, billing: toPlanBilling({ mode: "PER_PUSH", seasonalPriceCents: null, instalments: 1, firstDueOn: null, addonsIncluded: false }), depthTiers: toTiers([]) });
    d = (await jobDetail(bid, job.id))!;
    expect(d.plan).toMatchObject({ triggerCm: null, pricePerPushCents: 4000, iceMelt: false, depthTiers: [], billing: { mode: "PER_PUSH" } });
    expect(d.lines[0]).toMatchObject({ unitPriceCents: 4000 }); // the per-push line follows the price

    await setPlanPaused(owner, job.id, true);
    expect((await jobDetail(bid, job.id))!.plan!.paused).toBe(true);
    await setPlanPaused(owner, job.id, false);
    expect((await jobDetail(bid, job.id))!.plan!.paused).toBe(false);

    // One open plan per property a season: asking again returns it.
    expect((await createSnowPlan(owner, { ...ids, triggerCm: null, pricePerPushCents: 3000, iceMelt: false })).id).toBe(job.id);
    const defaults = await planDefaults(bid);
    expect(defaults.season?.name).toBe(d.plan!.season);
    expect(Array.isArray(defaults.depthTiers)).toBe(true);
  }, 30_000);
});
