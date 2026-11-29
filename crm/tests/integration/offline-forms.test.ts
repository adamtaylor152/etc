// What a crew phone with no signal sends once it's back: a stop's checklist answers and the client's signature, ahead of
// that stop's Done; and an "on my way" that is too old to tell the client about.
import sharp from "sharp";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { todayLocal, toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { runStops } from "@/server/runner";

const me = { current: null as unknown };
vi.mock("@/server/auth", () => ({ currentUser: async () => me.current }));
const uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

let bid: string, crew: { id: string; businessId: string; role: string }, other: typeof crew, job: { id: string; propertyId: string; clientId: string }, signature: string;
const visit = (who = crew.id) => db.visit.create({ data: { businessId: bid, jobId: job.id, propertyId: job.propertyId, scheduledDate: toDbDate(todayLocal()), assignees: { create: { userId: who } } } });
const send = async (body: object) => (await import("@/app/api/run/route")).POST(new Request("http://x/api/run", { method: "POST", body: JSON.stringify(body), headers: { "user-agent": "phone" } }));
const queued = (visitId: string) => db.emailMessage.findMany({ where: { businessId: bid, entityId: visitId, template: { in: ["visit.on_my_way", "sms.on_my_way"] } }, select: { template: true } }).then((l) => l.map((m) => m.template).sort());

beforeAll(async () => {
  bid = (await db.business.create({ data: { slug: `of-${uid()}`, name: "T", settings: { onMyWayEmail: true, smsUpdates: true } } })).id;
  const user = () => db.user.create({ data: { businessId: bid, email: `${uid()}@example.com`, role: "CREW" } });
  [crew, other] = [await user(), await user()];
  const c = await db.client.create({ data: { businessId: bid, firstName: "Pat", lastName: "Lee", email: `${uid()}@example.com`, phone: "403-555-0188", smsOptIn: true, source: "PHONE" } });
  const p = await db.property.create({ data: { businessId: bid, clientId: c.id, formatted: "5 Elm St SW", normalized: uid() } });
  const tpl = await db.checklistTemplate.create({ data: { businessId: bid, name: "Walk", items: [{ id: "a", label: "Gate shut", type: "CHECKBOX", required: true }, { id: "b", label: "Bags used", type: "NUMBER", required: false }] } });
  job = await db.job.create({ data: { businessId: bid, number: 1, clientId: c.id, propertyId: p.id, kind: "ONE_OFF", title: "Walk", billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT", checklistTemplateId: tpl.id, requireSignature: true, lineItems: { create: [{ name: "Walk", quantity: 1, unitPriceCents: 4500, totalCents: 4500 }] } } });
  // A drawn line, as the pad sends it: dark ink on a clear PNG.
  const png = await sharp({ create: { width: 300, height: 120, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite([{ input: { create: { width: 200, height: 4, channels: 4, background: { r: 20, g: 33, b: 61, alpha: 1 } } }, left: 40, top: 60 }]).png().toBuffer();
  signature = `data:image/png;base64,${png.toString("base64")}`;
});

describe("checklists and signatures from a phone with no signal", () => {
  it("the route carries the checklist and what the client signs, and no prices", async () => {
    const v = await visit();
    const stop = (await runStops(bid, todayLocal(), crew.id)).find((s) => s.visitId === v.id)!;
    expect(stop.checklist).toEqual({ name: "Walk", items: [{ id: "a", label: "Gate shut", type: "CHECKBOX", required: true }, { id: "b", label: "Bags used", type: "NUMBER", required: false }], answers: {}, photos: [] });
    expect(stop.sign).toBe("The work was completed to my satisfaction.");
    expect(JSON.stringify(stop)).not.toMatch(/price|cents|4500/i);
    expect(await db.visitChecklist.count({ where: { visitId: v.id } })).toBe(0); // reading the route starts nothing
  });

  it("answers and the signature sent ahead of Done are saved, and Done then goes through", async () => {
    const v = await visit();
    me.current = crew;
    // Neither is in: Done is still refused by the server, whatever the phone thought.
    expect(await (await send({ visitId: v.id, to: "COMPLETED" })).json()).toEqual({ error: expect.stringContaining("Finish the checklist first") });
    expect((await send({ visitId: v.id, to: "CHECKLIST", answers: { a: true, b: 1.5, zz: "not an item" }, agoMs: 40 * 60_000 })).status).toBe(200);
    expect((await db.visitChecklist.findUniqueOrThrow({ where: { visitId: v.id } })).answers).toEqual({ a: true, b: 1.5 });
    expect(await (await send({ visitId: v.id, to: "COMPLETED" })).json()).toEqual({ error: "Get the client's signature first" });
    expect((await send({ visitId: v.id, to: "SIGN", name: "Pat Lee", signature, agoMs: 30 * 60_000 })).status).toBe(200);
    expect((await send({ visitId: v.id, to: "SIGN", name: "Pat Lee", signature, agoMs: 30 * 60_000 })).status).toBe(200); // sent twice: the answer to the first was lost
    const signed = await db.signature.findMany({ where: { visitId: v.id, kind: "VISIT" } });
    expect(signed).toHaveLength(1);
    expect(signed[0]).toMatchObject({ signerName: "Pat Lee", inPerson: true, userAgent: "phone" });
    expect(Date.now() - signed[0].signedAt.getTime()).toBeGreaterThan(29 * 60_000); // when the client signed, not when it arrived
    const stop = (await runStops(bid, todayLocal(), crew.id)).find((s) => s.visitId === v.id)!;
    expect(stop).toMatchObject({ needs: null, sign: null, checklist: { answers: { a: true, b: 1.5 } } });
    expect((await send({ visitId: v.id, to: "COMPLETED", agoMs: 20 * 60_000 })).status).toBe(200);
    expect((await db.visit.findUniqueOrThrow({ where: { id: v.id } })).state).toBe("COMPLETED");
  });

  it("refuses them for a stop that isn't theirs, a finished one, and a signature that is no signature", async () => {
    me.current = crew;
    const theirs = await visit(other.id);
    expect((await send({ visitId: theirs.id, to: "CHECKLIST", answers: { a: true } })).status).toBe(404);
    expect((await send({ visitId: theirs.id, to: "SIGN", name: "Pat", signature })).status).toBe(404);
    expect(await db.visitChecklist.count({ where: { visitId: theirs.id } })).toBe(0);
    const v = await visit();
    for (const bad of [{ name: "Pat", signature: "" }, { name: "Pat", signature: "data:image/png;base64,AAAA" }, { name: " ", signature }]) {
      const r = await send({ visitId: v.id, to: "SIGN", ...bad });
      expect(r.status).toBe(409);
      expect((await r.json()).error).toMatch(/sign in the box|Type your name/);
    }
    expect(await db.signature.count({ where: { visitId: v.id } })).toBe(0);
    await db.visit.update({ where: { id: v.id }, data: { state: "SKIPPED", skipReason: "NO_ACCESS", skippedAt: new Date() } });
    expect(await (await send({ visitId: v.id, to: "CHECKLIST", answers: { a: true } })).json()).toEqual({ error: "it was already finished" });
    expect((await send({ visitId: v.id, to: "SIGN", name: "Pat", signature })).status).toBe(409);
    expect(await db.signature.count({ where: { visitId: v.id } })).toBe(0);
  });
});

describe("an \"on my way\" that arrives late", () => {
  it("tells the client when it's fresh", async () => {
    const v = await visit();
    me.current = crew;
    expect((await send({ visitId: v.id, to: "EN_ROUTE", agoMs: 2 * 60_000 })).status).toBe(200);
    expect(await queued(v.id)).toEqual(["sms.on_my_way", "visit.on_my_way"]);
  });
  it("keeps the time and tells nobody when it was tapped long before it reached us", async () => {
    const v = await visit();
    me.current = crew;
    expect(await (await send({ visitId: v.id, to: "EN_ROUTE", agoMs: 25 * 60_000 })).json()).toEqual({ ok: true, state: "EN_ROUTE" });
    const now = await db.visit.findUniqueOrThrow({ where: { id: v.id } });
    expect(now.state).toBe("EN_ROUTE");
    expect(Math.round((Date.now() - now.enRouteAt!.getTime()) / 60_000)).toBe(25);
    expect(await queued(v.id)).toEqual([]);
  });
  it("tells nobody when the phone already has them arrived, done or gone", async () => {
    const v = await visit();
    me.current = crew;
    expect((await send({ visitId: v.id, to: "EN_ROUTE", agoMs: 3 * 60_000, passed: true })).status).toBe(200);
    expect((await db.visit.findUniqueOrThrow({ where: { id: v.id } })).enRouteAt).not.toBeNull();
    expect(await queued(v.id)).toEqual([]);
    // The server's own view: already arrived, so a late "on my way" changes nothing and sends nothing.
    const there = await visit();
    expect((await send({ visitId: there.id, to: "IN_PROGRESS" })).status).toBe(200);
    expect(await (await send({ visitId: there.id, to: "EN_ROUTE", agoMs: 60_000 })).json()).toMatchObject({ noop: true, state: "IN_PROGRESS" });
    expect(await queued(there.id)).toEqual([]);
  });
});
