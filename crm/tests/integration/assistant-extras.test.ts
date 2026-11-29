// Photo links, storm mode, cut-off bookings and the text assistant. Each test has its own business, so nothing leaks.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { todayLocal, toDbDate } from "@/server/dates";
import { db, type Db } from "@/server/db";
import { enqueueSms } from "@/server/email/outbox";
import { saveInsight } from "@/server/ops/call-summary";
import { stormStatus } from "@/server/ops/storm-status";
import { answerText } from "@/server/ops/text-assistant";
import { receiveText } from "@/server/ops/texts";
import { transitionVisit } from "@/server/ops/visits";
import { callStart, tools } from "@/server/ops/voice";
import { booked } from "./phone-book";
import { runStops } from "@/server/runner";

vi.mock("@/server/forecast", async (orig) => ({ ...(await orig<typeof import("@/server/forecast")>()), forecast: async () => [] }));
// Real road times: 10 minutes between any two points.
vi.mock("@/server/routing-matrix", async (orig) => ({ ...(await orig<typeof import("@/server/routing-matrix")>()), travelMatrix: async (p: unknown[]) => ({ road: true, minutes: p.map(() => p.map(() => 10)), km: p.map(() => p.map(() => 5)) }) }));

let n = 0;
const uid = () => `${Date.now().toString(36)}${n++}${Math.random().toString(36).slice(2, 6)}`;
const number = () => `+1587${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`;
const business = (settings: object = {}) => db.business.create({ data: { slug: `t-${uid()}`, name: "Test", settings } });
const person = (businessId: string, phone: string) => db.client.create({ data: { businessId, firstName: "Pat", lastName: "Lee", email: `${uid()}@example.com`, phone, source: "PHONE" } });
const texts = (businessId: string, template: string) => db.emailMessage.findMany({ where: { businessId, template } });

beforeEach(() => { vi.stubEnv("OWNER_EMAILS", "owner@example.com"); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("photo link", () => {
  it("makes one quote request and texts the caller, client or not", async () => {
    const { id: bid } = await business(), from = number();
    expect((await tools.photo_link(bid, from, { what: "Fix a gate" })).error).toMatch(/name/);
    expect(await tools.photo_link(bid, from, { name: "Sam Roe", what: "Fix a gate", address: "5 Elm St" })).toMatchObject({ ok: true });
    const req = await db.request.findMany({ where: { businessId: bid }, include: { client: true } });
    expect(req).toMatchObject([{ title: "Fix a gate", source: "PHONE", client: { firstName: "Sam", phone: from } }]);
    expect(req[0].notes).toContain("5 Elm St");
    expect(await tools.photo_link(bid, from, { what: "Same gate" })).toMatchObject({ ok: true, request_number: req[0].number }); // same call: same request
    expect(await db.request.count({ where: { businessId: bid } })).toBe(1);
    expect(await texts(bid, "sms.photo_link")).toMatchObject([{ to: from, props: { requestId: req[0].id } }]);
    expect(await texts(bid, "owner.notice")).toHaveLength(1);
  });
  it("never texts a number that said STOP", async () => {
    const { id: bid } = await business(), from = number();
    await db.textMessage.create({ data: { businessId: bid, direction: "IN", from, to: "+14036568200", body: "STOP", status: "received" } });
    expect((await tools.photo_link(bid, from, { name: "Sam", what: "Gate" })).error).toMatch(/STOP/);
    expect(await db.request.count({ where: { businessId: bid } })).toBe(0);
  });
});

describe("storm mode", () => {
  it("tells a caller their place on their own crew's route, buffered, and ends with the storm", async () => {
    const { id: bid } = await business(), day = toDbDate(todayLocal()), phone = number();
    expect(await stormStatus(bid, null)).toBeNull();
    const season = await db.season.create({ data: { businessId: bid, name: uid(), startsOn: day, endsOn: day } });
    const ev = await db.snowEvent.create({ data: { businessId: bid, seasonId: season.id, number: 1, name: "Storm", status: "ACTIVE", activatedAt: new Date() } });
    const [a, b] = await Promise.all(["a", "b"].map(() => db.user.create({ data: { businessId: bid, email: `${uid()}@example.com`, role: "CREW" } })));
    const stop = async (routeSort: number, userId: string, state: "SCHEDULED" | "COMPLETED", own?: string) => {
      const c = await person(bid, own ?? number());
      const property = await db.property.create({ data: { businessId: bid, clientId: c.id, formatted: `${routeSort} Elm St SW, Calgary`, normalized: uid(), lat: 51, lng: -114, routeSort } });
      const job = await db.job.create({ data: { businessId: bid, number: ++n + 1000, clientId: c.id, propertyId: property.id, kind: "SNOW_PLAN", title: "Snow" } });
      const v = await db.visit.create({ data: { businessId: bid, jobId: job.id, propertyId: property.id, snowEventId: ev.id, pushNumber: 1, scheduledDate: day, state, ...(state === "COMPLETED" ? { completedAt: new Date() } : {}), assignees: { create: { userId } } } });
      return { c, v };
    };
    await stop(1, a.id, "COMPLETED"); await stop(2, a.id, "SCHEDULED"); await stop(3, a.id, "SCHEDULED");
    await stop(4, b.id, "SCHEDULED"); // another crew's route: not ahead of them
    const me = await stop(5, a.id, "SCHEDULED", phone);
    await stop(6, a.id, "SCHEDULED");
    const said = (await stormStatus(bid, me.c.id))!;
    expect(said).toMatch(/about 20 percent done\. There are up to 7 stops ahead of you, so expect us roughly between \d+:\d\d[ap]m and \d+:\d\d[ap]m\.$/); // 2 really ahead + 5
    expect((await callStart(bid, phone)).greeting).toContain("Hi Pat. We're out clearing snow right now");
    expect((await callStart(bid, number())).storm).toBe("We're out clearing snow right now, and this round is about 20 percent done.");
    expect((await tools.storm_status(bid, phone, {})).status).toBe(said);
    await db.visit.update({ where: { id: me.v.id }, data: { state: "COMPLETED", completedAt: new Date() } });
    expect(await stormStatus(bid, me.c.id)).toContain("already been cleared");
    expect(await stormStatus(bid, null, new Date(Date.now() + 25 * 3_600_000))).toBeNull(); // forgotten storm
    await db.snowEvent.update({ where: { id: ev.id }, data: { status: "COMPLETED" } });
    expect(await stormStatus(bid, me.c.id)).toBeNull();
  }, 30_000);
});

describe("cut-off booking", () => {
  const call = async (bid: string, from: string, dropped = true) => {
    const log = await db.callLog.create({ data: { businessId: bid, direction: "IN", from, to: "+14036568200", status: "assistant" } });
    await saveInsight(bid, { conversationId: uid(), summary: "Was booking.", needsFollowUp: false, dropped, callLogId: log.id, callId: "", target: from });
    return texts(bid, "sms.finish_booking");
  };
  it("texts a link once a day, with their own page for a client", async () => {
    const { id: bid } = await business(), from = number(), c = await person(bid, from);
    expect(await call(bid, from, false)).toHaveLength(0);
    expect(await call(bid, from)).toMatchObject([{ to: from, props: { clientId: c.id } }]);
    expect(await call(bid, from)).toHaveLength(1);
    const { id: b2 } = await business();
    expect(await call(b2, number())).toMatchObject([{ props: {} }]); // not a client: the website form
  });
  it("not when they booked, were promised a call back, said STOP, work here, or it's off", async () => {
    const from = number();
    const { id: booked } = await business(), log = await db.callLog.create({ data: { businessId: booked, direction: "IN", from, to: "x", status: "assistant" } });
    const c = await person(booked, from);
    await db.request.create({ data: { businessId: booked, number: 1, clientId: c.id, source: "PHONE", title: "x", services: [] } });
    await saveInsight(booked, { conversationId: uid(), summary: "s", needsFollowUp: false, dropped: true, callLogId: log.id, callId: "", target: from });
    expect(await texts(booked, "sms.finish_booking")).toHaveLength(0);
    const { id: back } = await business(), log2 = await db.callLog.create({ data: { businessId: back, direction: "IN", from, to: "x", status: "assistant" } });
    await tools.request_callback(back, from, { reason: "r" });
    await saveInsight(back, { conversationId: uid(), summary: "s", needsFollowUp: false, dropped: true, callLogId: log2.id, callId: "", target: from });
    expect(await texts(back, "sms.finish_booking")).toHaveLength(0);
    const { id: stop } = await business();
    await db.textMessage.create({ data: { businessId: stop, direction: "IN", from, to: "x", body: "stop", status: "received" } });
    expect(await call(stop, from)).toHaveLength(0);
    const { id: staff } = await business();
    await db.user.create({ data: { businessId: staff, email: `${uid()}@example.com`, role: "CREW", phone: from } });
    expect(await call(staff, from)).toHaveLength(0);
    expect(await call((await business({ droppedBookingText: false })).id, from)).toHaveLength(0);
  });
});

describe("text assistant", () => {
  type Sent = { url: string; body: Record<string, unknown> };
  const setup = async (settings: object = { textAssistant: true }, onChat?: () => Promise<unknown>) => {
    for (const [k, v] of [["TELNYX_API_KEY", "k"], ["TELNYX_FROM", "+14036568200"], ["TELNYX_ASSISTANT_ID", "asst"], ["TELNYX_RCS_AGENT_ID", ""]]) vi.stubEnv(k, v);
    const sent: Sent[] = [];
    vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
      sent.push({ url, body: JSON.parse(init.body) });
      if (url.endsWith("/chat")) { await onChat?.(); return Response.json({ content: "Sure, Friday works." }); }
      return Response.json({ data: { id: `id-${uid()}` } });
    });
    return { bid: (await business(settings)).id, sent, from: number(), chats: () => sent.filter((s) => s.url.endsWith("/chat")), replies: () => sent.filter((s) => s.url.endsWith("/v2/messages")).map((s) => s.body.text) };
  };
  const text = (bid: string, from: string, body: string) => receiveText(bid, { id: uid(), from, to: "+14036568200", text: body });

  it("answers texts sent close together once, as the same assistant, in one conversation", async () => {
    const t = await setup();
    expect(await text(t.bid, t.from, "Hi")).toBe(true);
    await text(t.bid, t.from, "can you come Friday?");
    await Promise.all([answerText(t.bid, t.from, 0), answerText(t.bid, t.from, 0)]);
    expect(t.chats()).toHaveLength(1);
    expect(t.chats()[0].url).toContain("/assistants/asst/chat");
    expect(t.chats()[0].body.content).toBe("Hi\ncan you come Friday?");
    expect(t.sent[0].body.metadata).toMatchObject({ telnyx_end_user_target: t.from, telnyx_conversation_channel: "sms_chat" });
    expect(t.replies()).toEqual(["Sure, Friday works. - etc. assistant"]);
    expect(await db.textMessage.findMany({ where: { businessId: t.bid, direction: "OUT" } })).toMatchObject([{ to: t.from, body: "Sure, Friday works. - etc. assistant", status: "sent" }]);
    await text(t.bid, t.from, "yes"); // START to the carriers, an answer here
    await answerText(t.bid, t.from, 0);
    expect(t.chats()[1].body).toEqual({ conversation_id: t.chats()[0].body.conversation_id, content: "yes" });
  });
  it("stays out when off, after STOP, for staff, and when a person is in the conversation", async () => {
    const off = await setup({});
    await text(off.bid, off.from, "Hi"); await answerText(off.bid, off.from, 0);
    expect(off.sent).toEqual([]);
    const t = await setup();
    await text(t.bid, t.from, "STOP"); await answerText(t.bid, t.from, 0);
    const staff = number(), client = number();
    const u = await db.user.create({ data: { businessId: t.bid, email: `${uid()}@example.com`, role: "OWNER", phone: staff } });
    await text(t.bid, staff, "Hi"); await answerText(t.bid, staff, 0);
    await db.textMessage.create({ data: { businessId: t.bid, direction: "OUT", from: "+14036568200", to: client, body: "AJ here", sentById: u.id } });
    await text(t.bid, client, "Hi"); await answerText(t.bid, client, 0);
    expect(t.sent).toEqual([]);
  });
  it("drops its answer when someone on the team replied while it was thinking", async () => {
    const t: Awaited<ReturnType<typeof setup>> = await setup({ textAssistant: true }, async () => { await db.textMessage.create({ data: { businessId: t.bid, direction: "OUT", from: "+14036568200", to: t.from, body: "I've got this", sentById: "u" } }); });
    await text(t.bid, t.from, "Hi"); await answerText(t.bid, t.from, 0);
    expect(t.chats()).toHaveLength(1);
    expect(t.replies()).toEqual([]);
  });
});

describe("another phone", () => {
  it("identify marks only this call, and a booking doesn't save that number on the account", async () => {
    const { id: bid } = await business(), own = number(), other = number();
    const c = await person(bid, own);
    const [earlier, now] = await Promise.all(["e", "n"].map((x) => db.callLog.create({ data: { businessId: bid, direction: "IN", from: other, to: "x", status: "assistant", providerId: `${x}-${uid()}` } })));
    await tools.identify(bid, other, { phone: own }, now.providerId!);
    expect((await db.callLog.findUniqueOrThrow({ where: { id: now.id } })).clientId).toBe(c.id);
    expect((await db.callLog.findUniqueOrThrow({ where: { id: earlier.id } })).clientId).toBeNull();
    await db.callLog.update({ where: { id: now.id }, data: { clientId: null } });
    for (const id of ["unlogged-call", ""]) await tools.identify(bid, other, { phone: own }, id); // this call has no row: nobody else's is touched
    expect(await db.callLog.count({ where: { businessId: bid, clientId: { not: null } } })).toBe(0);
    await db.client.update({ where: { id: c.id }, data: { phone: null } });
    expect(await booked(bid, other, { account: c.id, address: "5 Elm St", services: ["Something else"], payment: "Cash" })).toMatchObject({ ok: true });
    expect((await db.client.findUniqueOrThrow({ where: { id: c.id } })).phone).toBeNull();
    expect((await db.request.findFirstOrThrow({ where: { businessId: bid } })).notes).toContain(other);
    expect(await tools.text_link(bid, other, { account: c.id })).toHaveProperty("error");
  });
  it("two call-back requests at once make one task, two photo requests one client", async () => {
    const { id: bid } = await business(), from = number();
    await Promise.all([1, 2, 3].map(() => tools.request_callback(bid, from, { reason: "r" })));
    expect(await db.task.count({ where: { businessId: bid } })).toBe(1);
    expect(await texts(bid, "owner.notice")).toHaveLength(1);
    const b2 = (await business()).id;
    await Promise.all([1, 2, 3].map(() => tools.photo_link(b2, from, { name: "Sam", what: "Gate" })));
    expect([await db.client.count({ where: { businessId: b2 } }), await db.request.count({ where: { businessId: b2 } })]).toEqual([1, 1]);
  });
});

describe("the message queue", () => {
  it("one row per key when many ask at once, inside transactions too", async () => {
    const { id: bid } = await business(), to = number();
    const ask = (tx: Db, key: string) => enqueueSms(tx, { businessId: bid, template: "sms.missed_call", client: { id: null, phone: to, smsOptIn: true }, props: {}, dedupeKey: key });
    for (let i = 0; i < 5; i++) {
      const rows = await Promise.all(Array.from({ length: 8 }, (_, n) => (n % 2 ? ask(db, `q${i}`) : db.$transaction((tx) => ask(tx, `q${i}`)))));
      expect(new Set(rows.map((r) => r?.id)).size).toBe(1);
    }
    expect(await texts(bid, "sms.missed_call")).toHaveLength(5);
  });
});

describe("snow_forecast", () => {
  it("gives the amount, and whether this caller's plan or booking would come", async () => {
    const { snowAnswer } = await import("@/server/ops/snow-answer");
    const b = await db.business.create({ data: { slug: `snow-${Date.now().toString(36)}`, name: "T" } });
    const today = "2026-11-28", on = (d: string) => new Date(`${d}T00:00:00Z`);
    const season = await db.season.create({ data: { businessId: b.id, name: "W", startsOn: on("2026-10-01"), endsOn: on("2027-04-30"), defaultTriggerCm: 2 } });
    const client = await db.client.create({ data: { businessId: b.id, firstName: "Sue", lastName: "S", email: `${b.slug}@example.com`, source: "PHONE" } });
    const prop = (formatted: string) => db.property.create({ data: { businessId: b.id, clientId: client.id, formatted, normalized: formatted } });
    const [home, other, rental, cabin] = [await prop("128 Elm St SW, Calgary"), await prop("255 Oak Dr SW, Calgary"), await prop("12 Fir Pl SW, Calgary"), await prop("9 Ash Ct SW, Calgary")];
    let n = 0;
    const job = (propertyId: string, o: object) => db.job.create({ data: { businessId: b.id, number: ++n, clientId: client.id, propertyId, seasonId: season.id, kind: "SNOW_PLAN", title: "Every snowfall", billingType: "PER_VISIT", invoiceSchedule: "PER_SNOW_EVENT", ...o } });
    await job(home.id, {}); await job(other.id, { triggerCm: 5 }); await job(rental.id, { planPausedAt: new Date() });
    const once = await job(cabin.id, { kind: "ONE_OFF", title: "Snow shovelling", seasonId: null });
    await db.visit.create({ data: { businessId: b.id, jobId: once.id, propertyId: cabin.id, state: "SCHEDULED" } });
    const periods = [{ t: "2026-11-30T07:00:00Z", h: 6, s: "snow", p: 2.5, a: -5 }]; // 3.75 cm on Monday
    const r = await snowAnswer(b.id, client.id, periods, (f) => f.split(",")[0], today);
    expect(r.forecast).toContain("about 4 centimetres on Monday");
    expect(r.theirs?.sort()).toEqual([
      "Every-snowfall plan at 12 Fir Pl SW is paused, so it won't come until it's turned back on. Offer to start it again (change_plan, resume).",
      "Every-snowfall plan at 128 Elm St SW comes at 2 centimetres, so yes, if it comes in as forecast on Monday. It's automatic: they don't need to book.",
      "Every-snowfall plan at 255 Oak Dr SW comes at 5 centimetres; the forecast doesn't reach that this week, so not unless more falls. It's automatic: they don't need to book.",
      "One-time shovel at 9 Ash Ct SW is booked for the next snowfall we go out for.",
    ]);
    // Nobody we know: the general rule, and nothing of anyone's.
    const g = await snowAnswer(b.id, null, periods, (f) => f, today);
    expect(g).toMatchObject({ every_snowfall_plan: "comes at 2 centimetres, so yes, if it comes in as forecast on Monday" });
    expect(g).not.toHaveProperty("theirs");
    expect((await snowAnswer(b.id, null, periods, (f) => f, "2026-06-01")).every_snowfall_plan).toContain("isn't running");
  });
});

describe("snow size and add-ons", () => {
  const addOns = (businessId: string) => db.service.createMany({ data: [
    { businessId, key: "ice_melt", name: "Ice melt", category: "ADDON", isAddon: true, unitPriceCents: 500, pricingMode: "FIXED" },
    { businessId, key: "extra_walk", name: "Extra sidewalk (corner lot / long walk)", category: "ADDON", isAddon: true, unitPriceCents: 1000, pricingMode: "FIXED" },
  ] });
  const snow = async (businessId: string) => { await addOns(businessId); await db.service.create({ data: { businessId, key: "snow_once", name: "Snow shovelling", category: "SNOW", unitPriceCents: 3500, pricingMode: "FIXED", active: true, bookable: true } }); };
  const job = { services: ["Snow shovelling"], payment: "Cash", name: "Sam Roe" };
  const book = (bid: string, from: string, a: object) => booked(bid, from, { ...job, email: `${uid()}@example.com`, ...a });

  it("takes every booking: many in a row, other addresses, and no email needed when they call", async () => {
    const { id: bid } = await business();
    await snow(bid);
    const from = number(), a = { services: ["Snow shovelling"], payment: "e-Transfer", plan: "One-time visit", cars: 2 };
    expect((await callStart(bid, from)).prices).toContain("ice melt $5,");
    const other = await db.client.create({ data: { businessId: bid, firstName: "Old", lastName: "", email: "", phone: number(), source: "PHONE" } });
    for (let n = 1; n <= 6; n++) expect(await booked(bid, from, { ...a, name: "Adam Poe", address: `${n}00 Main St SW` })).toMatchObject({ ok: true, confirmation: expect.stringMatching(/Not emailed/) });
    const c = await db.client.findFirstOrThrow({ where: { businessId: bid, phone: from } });
    expect(c.id).not.toBe(other.id); // another client with no email isn't them
    expect(await db.request.count({ where: { clientId: c.id } })).toBe(6);
    expect(await db.property.count({ where: { clientId: c.id } })).toBe(6);
    expect(await booked(bid, from, { ...a, address: "11430 Main Street Southwest", email: "adam@example.com", cars: 3, corner_lot: false, icemelt: true })).toMatchObject({ ok: true, estimate: "$55", confirmation: "Emailed to adam@example.com." }); // the call that was refused
  });

  it("books by how many cars fit, with the corner lot and ice melt", async () => {
    const { id: bid } = await business();
    await snow(bid);
    const s = await tools.services(bid, "x", {});
    expect(s.snow_shovelling).toMatchObject({ one_time: { "1 or 2 cars": "$35", "3 or more cars": "$50" }, add_ons_each_visit: { "corner lot or extra sidewalk": "+$10", "ice melt": "+$5" } });
    const from = number(), once = { plan: "One-time visit", address: "5 Elm St SW" };
    expect(await book(bid, from, { ...once, cars: 2, corner_lot: false, icemelt: false })).toMatchObject({ ok: true, estimate: "$35" });
    expect(await book(bid, number(), { ...once, cars: "4", corner_lot: "true", icemelt: true })).toMatchObject({ ok: true, estimate: "$65", booked: ["Snow shovelling (One-time visit, large driveway, + extra sidewalk, + ice melt)"] });
    expect(await book(bid, number(), { ...once, cars: 6, size: "Oversized", corner_lot: true })).toMatchObject({ ok: true, estimate: "Quote" });
    const p = await db.property.findFirstOrThrow({ where: { businessId: bid, driveSize: "LARGE" } });
    expect(p.extraWalk).toBe(true);
    const lines = await db.jobLineItem.findMany({ where: { job: { propertyId: p.id } } });
    expect(lines.reduce((t, l) => t + l.totalCents, 0)).toBe(6500); // what the estimate said is what the job charges

    // Booking again: no answers keeps what we have; new answers replace it until someone has checked it on the map.
    const c = await db.client.findFirstOrThrow({ where: { businessId: bid, phone: from } });
    await db.property.updateMany({ where: { clientId: c.id }, data: { driveSize: "LARGE", extraWalk: true } });
    expect(await book(bid, from, { ...once, corner_lot: undefined })).toMatchObject({ estimate: "$60" });
    expect(await db.property.findFirstOrThrow({ where: { clientId: c.id } })).toMatchObject({ driveSize: "LARGE", extraWalk: true });
    await db.property.updateMany({ where: { clientId: c.id }, data: { sizeCheckedAt: new Date() } });
    expect(await book(bid, from, { ...once, cars: 1, corner_lot: false })).toMatchObject({ estimate: "$60" });
  });

  it("turns add-ons on and off for a plan, and adds one to a single visit", async () => {
    const { id: bid } = await business(), from = number();
    await snow(bid);
    const plan = { plan: "Every snowfall", address: "9 Oak St SW", cars: 2, date: todayLocal() };
    expect(await book(bid, from, plan)).toMatchObject({ ok: true, estimate: "$30 / snowfall" });
    const again = await book(bid, from, { ...plan, icemelt: true });
    expect(again.error).toMatch(/add_on/);
    expect(await db.job.count({ where: { businessId: bid } })).toBe(1);

    expect(await tools.add_on(bid, from, { add_on: "ice_melt" })).toMatchObject({ ok: true, now: "Ice melt is on, +$5 each visit, from the next visit." });
    expect((await tools.add_on(bid, from, { add_on: "ice_melt" })).say).toMatch(/already on/);
    expect(await tools.add_on(bid, from, { add_on: "extra_walk", address: "9 Oak St" })).toMatchObject({ ok: true });
    const j = await db.job.findFirstOrThrow({ where: { businessId: bid }, include: { lineItems: true, property: true } });
    expect(j.iceMelt).toBe(true);
    expect(j.property.extraWalk).toBe(true);
    expect(j.lineItems.some((l) => l.name.startsWith("Extra sidewalk") && l.unitPriceCents === 1000)).toBe(true);
    expect(await tools.add_on(bid, from, { add_on: "ice_melt", on: false })).toMatchObject({ ok: true });
    expect((await db.job.findUniqueOrThrow({ where: { id: j.id } })).iceMelt).toBe(false);
    await db.job.update({ where: { id: j.id }, data: { sizeHoldAt: new Date() } });
    expect((await tools.add_on(bid, from, { add_on: "ice_melt" })).error).toMatch(/price OK/);

    // One visit only, theirs only, and not twice.
    await book(bid, from, { plan: "One-time visit", address: "77 Fir St SW", cars: 1 });
    const visit = await db.visit.findFirstOrThrow({ where: { businessId: bid, job: { kind: "ONE_OFF" } } });
    expect(await tools.add_on(bid, from, { add_on: "ice_melt", visit_id: visit.id })).toMatchObject({ ok: true, price: "+$5" });
    expect((await tools.add_on(bid, from, { add_on: "ice_melt", visit_id: visit.id })).error).toMatch(/already part/);
    const stranger = number();
    await person(bid, stranger);
    expect((await tools.add_on(bid, stranger, { add_on: "extra_walk", visit_id: visit.id })).error).toMatch(/can't be added/);
    expect((await tools.add_on(bid, stranger, { add_on: "ice_melt" })).error).toMatch(/No every-snowfall plan/);
    expect((await tools.add_on(bid, number(), { add_on: "ice_melt" })).error).toMatch(/isn't on file/);
  });

  it("offers cleaning snow off cars by the car, only while it's in the price book", async () => {
    const { id: bid } = await business(), from = number();
    await snow(bid);
    const once = { plan: "One-time visit", address: "5 Elm St SW", cars: 2, clear_cars: 2 };
    expect((await callStart(bid, from)).prices).not.toContain("cars $");
    expect(JSON.stringify(await tools.services(bid, "x", {}))).not.toContain("clean the snow");
    expect(await book(bid, number(), once)).toMatchObject({ ok: true, estimate: "$35" }); // not offered: nothing charged for it
    const service = await db.service.create({ data: { businessId: bid, key: "clean_off_cars", name: "Clean off Cars", category: "SNOW", isAddon: true, bookable: false, unitPriceCents: 300, pricingMode: "FIXED" } });
    expect((await callStart(bid, from)).prices).toContain("cleaning the snow off cars $3 for each car");
    expect(JSON.stringify(await tools.services(bid, "x", {}))).toContain("for $3 a car? How many?");
    expect(await book(bid, number(), { ...once, icemelt: true })).toMatchObject({ ok: true, estimate: "$46", booked: ["Snow shovelling (One-time visit, + ice melt, + clean off 2 cars)"] });
    expect(await db.jobLineItem.findFirstOrThrow({ where: { job: { businessId: bid }, name: "Clean off cars" } })).toMatchObject({ totalCents: 600, perVisit: true });
    expect(await db.request.findFirstOrThrow({ where: { businessId: bid, clearCars: 2 } })).toBeTruthy();
    expect((await book(bid, number(), { ...once, clear_cars: 40 })).error).toMatch(/0 to 10/);

    // A plan: booked with it, then changed, then off. It asks how many.
    expect(await book(bid, from, { plan: "Every snowfall", address: "9 Oak St SW", cars: 2, clear_cars: "1", date: todayLocal() })).toMatchObject({ ok: true, estimate: "$33 / snowfall" });
    const lines = async () => (await db.jobLineItem.findMany({ where: { job: { businessId: bid, kind: "SNOW_PLAN" }, name: "Clean off cars" } })).map((l) => [Number(l.quantity), l.totalCents]);
    expect(await lines()).toEqual([[1, 300]]);
    expect((await tools.add_on(bid, from, { add_on: "clean_off_cars" })).error).toMatch(/how many/);
    expect(await tools.add_on(bid, from, { add_on: "clean_off_cars", cars: 3 })).toMatchObject({ ok: true, now: "Cleaning off 3 cars is on, +$9 each visit, from the next visit." });
    expect((await tools.add_on(bid, from, { add_on: "clean_off_cars", cars: 3 })).say).toMatch(/already on/);
    expect(await lines()).toEqual([[3, 900]]);

    // Done with one car away: only the two that were there are billed.
    const j = await db.job.findFirstOrThrow({ where: { businessId: bid, kind: "SNOW_PLAN" } });
    const user = await db.user.create({ data: { businessId: bid, email: `${uid()}@example.com`, role: "OWNER" } });
    const v = await db.visit.create({ data: { businessId: bid, jobId: j.id, propertyId: j.propertyId, scheduledDate: toDbDate(todayLocal()), source: "MANUAL" } });
    expect((await runStops(bid, todayLocal(), "all")).find((s) => s.visitId === v.id)).toMatchObject({ cars: 3, extras: ["clean off 3 cars"] });
    await transitionVisit(user, v.id, "COMPLETED", { carsCleared: 2 });
    expect((await db.visitCharge.findMany({ where: { visitId: v.id, name: "Clean off cars" } })).map((c) => c.totalCents)).toEqual([600]);

    // One visit only, by the car; and out of the price book, a plan can still drop it but nobody can add it.
    const visit = await db.visit.findFirstOrThrow({ where: { businessId: bid, job: { kind: "ONE_OFF", lineItems: { none: { name: "Clean off cars" } } } }, include: { job: { include: { client: true } } } });
    expect(await tools.add_on(bid, visit.job.client.phone!, { add_on: "clean_off_cars", visit_id: visit.id, cars: 2 })).toMatchObject({ ok: true, price: "+$6" });
    expect(await db.visitExtra.findFirstOrThrow({ where: { visitId: visit.id } })).toMatchObject({ quantity: 2, unitPriceCents: 300 });
    await db.service.update({ where: { id: service.id }, data: { active: false } });
    expect((await tools.add_on(bid, from, { add_on: "clean_off_cars", cars: 5 })).error).toMatch(/price book/);
    expect(await tools.add_on(bid, from, { add_on: "clean_off_cars", cars: 1 })).toMatchObject({ ok: true });
    expect(await tools.add_on(bid, from, { add_on: "clean_off_cars", on: false })).toMatchObject({ ok: true });
    expect(await lines()).toEqual([]);
  });
});
