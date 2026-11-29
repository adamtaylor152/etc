import { describe, expect, it } from "vitest";
import { carsPlanned, chargesForVisit, extrasOffered, meltPlanned } from "@/server/billing/charges";
import { plansTriggered } from "@/server/snow/select";
import { assertTransition, canTransition } from "@/server/status/visit";

describe("visit transitions", () => {
  it("allows the field flow and reopening", () => {
    expect(canTransition("SCHEDULED", "EN_ROUTE")).toBe(true);
    expect(canTransition("EN_ROUTE", "IN_PROGRESS")).toBe(true);
    expect(canTransition("IN_PROGRESS", "COMPLETED")).toBe(true);
    expect(canTransition("COMPLETED", "SCHEDULED")).toBe(true);
  });
  it("blocks nonsense", () => {
    expect(() => assertTransition("COMPLETED", "SKIPPED")).toThrow();
    expect(() => assertTransition("CANCELLED", "COMPLETED")).toThrow();
    expect(() => assertTransition("IN_PROGRESS", "CANCELLED")).toThrow();
  });
});

const plan = { kind: "SNOW_PLAN" as const, billingType: "PER_VISIT" as const, pricePerPushCents: 3000, iceMelt: true, addonsIncluded: false, lineItems: [] };
describe("chargesForVisit", () => {
  it("per push: $30 + ice melt every push", () => {
    expect(chargesForVisit({ ...plan, snowBillingMode: "PER_PUSH" }, { iceMeltApplied: null, stormCharged: true }, 500))
      .toEqual([
        { name: "Snow clearing (per push)", quantity: 1, unitPriceCents: 3000, totalCents: 3000 },
        { name: "Ice melt", quantity: 1, unitPriceCents: 500, totalCents: 500 },
      ]);
  });
  it("crew can say ice melt wasn't used", () => {
    expect(chargesForVisit({ ...plan, snowBillingMode: "PER_PUSH" }, { iceMeltApplied: false }, 500)).toHaveLength(1);
  });
  it("per event: one clearing charge per storm, whichever push is done first", () => {
    const event = { ...plan, snowBillingMode: "PER_EVENT" as const };
    expect(chargesForVisit(event, { iceMeltApplied: null }, 500).map((c) => [c.name, c.totalCents])).toEqual([["Snow clearing (storm)", 3000], ["Ice melt", 500]]);
    // Later pushes of a storm that's already charged: the clearing is free, ice melt is still per visit.
    expect(chargesForVisit(event, { iceMeltApplied: null, stormCharged: true }, 500).map((c) => c.name)).toEqual(["Ice melt"]);
    expect(chargesForVisit(event, { iceMeltApplied: false, stormCharged: true }, 500)).toEqual([]);
    expect(chargesForVisit({ ...event, iceMelt: false }, { iceMeltApplied: null, stormCharged: true }, 500)).toEqual([]);
  });
  it("seasonal: no clearing charge; ice melt only when it isn't included in the season price", () => {
    const seasonal = { ...plan, snowBillingMode: "SEASONAL" as const };
    expect(chargesForVisit({ ...seasonal, addonsIncluded: true }, { iceMeltApplied: true }, 500)).toEqual([]);
    expect(chargesForVisit(seasonal, { iceMeltApplied: true }, 500)).toEqual([{ name: "Ice melt", quantity: 1, unitPriceCents: 500, totalCents: 500 }]);
    expect(chargesForVisit(seasonal, { iceMeltApplied: false }, 500)).toEqual([]);
  });
  it("extra sidewalk is charged with every clearing the client pays for", () => {
    const walk = { ...plan, iceMelt: false, lineItems: [{ name: "Extra sidewalk (corner lot / long walk)", quantity: 1, unitPriceCents: 1000, perVisit: true }] };
    expect(chargesForVisit({ ...walk, snowBillingMode: "PER_PUSH" }, { iceMeltApplied: null }, 500).map((c) => c.totalCents)).toEqual([3000, 1000]);
    expect(chargesForVisit({ ...walk, snowBillingMode: "PER_EVENT" }, { iceMeltApplied: null }, 500).map((c) => c.totalCents)).toEqual([3000, 1000]);
    expect(chargesForVisit({ ...walk, snowBillingMode: "PER_EVENT" }, { iceMeltApplied: null, stormCharged: true }, 500)).toEqual([]);
    expect(chargesForVisit({ ...walk, snowBillingMode: "SEASONAL" }, { iceMeltApplied: null }, 500)).toEqual([]);
  });
  it("fixed price charges nothing per visit", () => {
    expect(chargesForVisit({ ...plan, kind: "ONE_OFF", billingType: "FIXED_PRICE", snowBillingMode: null }, { iceMeltApplied: null }, 500)).toEqual([]);
  });
  it("one-off per visit uses the job's per-visit line items", () => {
    const job = { ...plan, kind: "ONE_OFF" as const, snowBillingMode: null, lineItems: [
      { name: "Snow shovelling (one-time)", quantity: 1, unitPriceCents: 3500, perVisit: true },
      { name: "Ice melt", quantity: 1, unitPriceCents: 500, perVisit: true },
      { name: "Setup fee", quantity: 1, unitPriceCents: 1000, perVisit: false },
    ] };
    expect(chargesForVisit(job, { iceMeltApplied: null }, 500).map((c) => c.totalCents)).toEqual([3500, 500]);
    expect(chargesForVisit(job, { iceMeltApplied: false }, 500).map((c) => c.totalCents)).toEqual([3500]);
  });
  it("a plan's extra-sidewalk line is charged with each clearing", () => {
    const job = { ...plan, iceMelt: false, snowBillingMode: "PER_PUSH" as const, lineItems: [
      { name: "Snow shovelling, every snowfall (per push)", quantity: 1, unitPriceCents: 3000, perVisit: true },
      { name: "Extra sidewalk (corner lot / long walk)", quantity: 1, unitPriceCents: 1000, perVisit: true },
    ] };
    expect(chargesForVisit(job, { iceMeltApplied: null }, 500).map((c) => c.totalCents)).toEqual([3000, 1000]);
  });
  const iceExtra = { serviceKey: "ice_melt", name: "Ice melt (pet safe)", unitPriceCents: 600 };
  const gutters = { serviceKey: "gutters", name: "Gutter check", unitPriceCents: 2000 };
  it("a client's one-off extras are billed once, with the visit", () => {
    const noIce = { ...plan, iceMelt: false, snowBillingMode: "PER_PUSH" as const };
    expect(chargesForVisit(noIce, { iceMeltApplied: null }, 500, [iceExtra, gutters]).map((c) => c.totalCents)).toEqual([3000, 600, 2000]);
    // crew ticked "ice melt": the job's ice-melt charge stands in for the extra, never both
    expect(chargesForVisit(noIce, { iceMeltApplied: true }, 500, [iceExtra]).map((c) => c.name)).toEqual(["Snow clearing (per push)", "Ice melt"]);
    // crew said none went down: not billed
    expect(chargesForVisit(noIce, { iceMeltApplied: false }, 500, [iceExtra, gutters]).map((c) => c.totalCents)).toEqual([3000, 2000]);
    // seasonal plans and later pushes of a per-event storm still bill the extra
    expect(chargesForVisit({ ...noIce, snowBillingMode: "SEASONAL" }, { iceMeltApplied: null }, 500, [gutters]).map((c) => c.totalCents)).toEqual([2000]);
    expect(chargesForVisit({ ...noIce, snowBillingMode: "PER_EVENT" }, { iceMeltApplied: null, stormCharged: true }, 500, [gutters]).map((c) => c.totalCents)).toEqual([2000]);
  });
  it("offers only add-ons the job and visit don't already have", () => {
    const addOns = [{ key: "ice_melt", name: "Ice melt (pet safe)" }, { key: "extra_walk", name: "Extra sidewalk (corner lot / long walk)" }, { key: "gutters", name: "Gutter check" }];
    const job = { billingType: "PER_VISIT" as const, iceMelt: false, lineItems: [{ name: "Extra sidewalk (corner lot / long walk)" }] };
    expect(extrasOffered(addOns, job, []).map((a) => a.key)).toEqual(["ice_melt", "gutters"]);
    expect(extrasOffered(addOns, { ...job, iceMelt: true }, [{ serviceKey: "gutters" }])).toEqual([]);
    expect(extrasOffered(addOns, { ...job, billingType: "FIXED_PRICE" }, [])).toEqual([]);
  });
});

describe("plansTriggered", () => {
  const p = (id: string, triggerCm: number | null, extra = {}) => ({ id, triggerCm, planPausedAt: null, closedAt: null, ...extra });
  const plans = [p("default", null), p("five", 5), p("paused", 1, { planPausedAt: new Date() }), p("closed", 1, { closedAt: new Date() })];
  it.each([[1, []], [2, ["default"]], [4, ["default"]], [5, ["default", "five"]]])("%i cm -> %j", (cm, ids) => {
    expect(plansTriggered(plans, cm as number, 2).map((x) => x.id)).toEqual(ids);
  });
});

import { signedMediaPath, verifyMediaSig } from "@/server/media";
describe("signed media URLs", () => {
  const parse = (p: string) => { const u = new URL(p, "http://x"); return [u.searchParams.get("exp"), u.searchParams.get("sig")] as const; };
  it("verifies, rejects tampering, other variants and expiry", () => {
    const now = Date.UTC(2026, 10, 27);
    const [exp, sig] = parse(signedMediaPath("abc", "md", 1, now));
    expect(verifyMediaSig("abc", "md", exp, sig, now)).toBe(true);
    expect(verifyMediaSig("abd", "md", exp, sig, now)).toBe(false);
    expect(verifyMediaSig("abc", "lg", exp, sig, now)).toBe(false);
    expect(verifyMediaSig("abc", "md", String(Number(exp) + 1), sig, now)).toBe(false);
    expect(verifyMediaSig("abc", "md", exp, sig, now + 2 * 86_400_000)).toBe(false);
    expect(verifyMediaSig("abc", "md", null, null, now)).toBe(false);
  });
});

describe("cleaning off cars", () => {
  const base = { ...plan, iceMelt: false, snowBillingMode: "PER_PUSH" as const };
  const two = { ...base, lineItems: [{ name: "Clean off cars", quantity: 2, unitPriceCents: 300, perVisit: true }] };
  const cars = (l: { name: string; quantity: number; totalCents: number }[]) => l.filter((x) => /cars/i.test(x.name)).map((x) => [x.quantity, x.totalCents]);
  const extra = { serviceKey: "clean_off_cars", name: "Clean off Cars", unitPriceCents: 300, quantity: 3 };
  it("charges each car, every clearing, whatever the billing", () => {
    expect(cars(chargesForVisit(two, { iceMeltApplied: null }, 500))).toEqual([[2, 600]]);
    expect(cars(chargesForVisit({ ...two, snowBillingMode: "PER_EVENT" }, { iceMeltApplied: null, stormCharged: true }, 500))).toEqual([[2, 600]]);
    expect(cars(chargesForVisit({ ...two, snowBillingMode: "SEASONAL" }, { iceMeltApplied: null }, 500))).toEqual([[2, 600]]);
    expect(chargesForVisit({ ...two, snowBillingMode: "SEASONAL", addonsIncluded: true }, { iceMeltApplied: null }, 500)).toEqual([]);
    expect(cars(chargesForVisit({ ...two, kind: "ONE_OFF", snowBillingMode: null }, { iceMeltApplied: null }, 500))).toEqual([[2, 600]]);
    expect(cars(chargesForVisit(two, { iceMeltApplied: null, isReturn: true }, 500))).toEqual([]);
    expect(chargesForVisit(two, { iceMeltApplied: null, isRedo: true }, 500, [extra])).toEqual([]);
  });
  it("bills only the cars that were there, never more than asked for", () => {
    for (const [n, want] of [[0, []], [1, [[1, 300]]], [2, [[2, 600]]], [9, [[2, 600]]]] as const) expect(cars(chargesForVisit(two, { iceMeltApplied: null, carsCleared: n }, 500))).toEqual(want);
    expect(chargesForVisit(two, { iceMeltApplied: null, carsCleared: 0 }, 500).map((l) => l.totalCents)).toEqual([3000]); // the clearing itself still is
  });
  it("two car lines share the count the crew gave", () => {
    const job = { ...two, lineItems: [...two.lineItems, { name: "Clean off cars (truck)", quantity: 2, unitPriceCents: 400, perVisit: true }] };
    expect(cars(chargesForVisit(job, { iceMeltApplied: null, carsCleared: 2 }, 500)).reduce((n, [q]) => n + q, 0)).toBe(2);
  });
  it("what the crew is asked to do: cars on a fixed price too, whole cars, and ice melt however it was ordered", () => {
    const line = (name: string, quantity: number, perVisit = true) => ({ name, quantity, perVisit });
    expect(carsPlanned({ billingType: "FIXED_PRICE", lineItems: [line("Clean off cars", 3, false)] }, {}, [])).toBe(3);
    expect(carsPlanned({ billingType: "PER_VISIT", lineItems: [line("Clean off cars", 1.5)] }, {}, [])).toBe(2);
    expect(carsPlanned({ billingType: "PER_VISIT", lineItems: [line("Clean off cars", 12)] }, {}, [])).toBe(12);
    const plan = { iceMelt: true, lineItems: [] }, none = { iceMelt: false, lineItems: [] };
    expect([meltPlanned(plan, {}, []), meltPlanned(none, {}, []), meltPlanned(none, {}, [{ serviceKey: "ice_melt" }]), meltPlanned({ iceMelt: false, lineItems: [line("Ice melt", 1)] }, {}, [])]).toEqual([true, false, true, true]);
    expect([meltPlanned(plan, { isRedo: true }, []), meltPlanned(plan, { isReturn: true }, [])]).toEqual([false, false]);
  });
  it("an extra on one visit: per car, and never on top of the plan's", () => {
    expect(cars(chargesForVisit(base, { iceMeltApplied: null }, 500, [extra]))).toEqual([[3, 900]]);
    expect(cars(chargesForVisit(base, { iceMeltApplied: null, carsCleared: 1 }, 500, [extra]))).toEqual([[1, 300]]);
    expect(cars(chargesForVisit(base, { iceMeltApplied: null, carsCleared: 0 }, 500, [extra]))).toEqual([]);
    expect(cars(chargesForVisit(two, { iceMeltApplied: null }, 500, [extra]))).toEqual([[2, 600]]);
    expect(cars(chargesForVisit(two, { iceMeltApplied: null, carsCleared: 0 }, 500, [extra]))).toEqual([]);
    expect(extrasOffered([{ key: "clean_off_cars", name: "Clean off Cars" }], two, [])).toEqual([]);
    expect(extrasOffered([{ key: "clean_off_cars", name: "Vehicles" }], two, [])).toEqual([]); // whatever the owner calls it
    expect(extrasOffered([{ key: "clean_off_cars", name: "Clean off Cars" }], base, [])).toHaveLength(1);
  });
  it("tells the crew how many", () => {
    expect(carsPlanned(two, {}, [])).toBe(2);
    expect(carsPlanned(base, {}, [extra])).toBe(3);
    expect(carsPlanned(two, { isRedo: true }, [extra])).toBe(0);
    expect(carsPlanned(two, { isReturn: true }, [])).toBe(0);
    expect(carsPlanned(two, { overrides: [{ name: "Shovelling", quantity: 1, unitPriceCents: 2000 }] }, [])).toBe(0);
  });
});
