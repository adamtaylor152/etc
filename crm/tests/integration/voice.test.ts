// The phone assistant's tools against the real database, and the signed routes. Nothing is sent (no outbox under vitest).
import { generateKeyPairSync, sign } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { addDays, todayLocal, toDbDate } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { followUpMissed } from "@/server/ops/calls";
import { callStart, recordCall, sayNumber, tools } from "@/server/ops/voice";
import { booked } from "./phone-book";
import { parseSettings } from "@/server/settings";
import type { Prisma } from "@/generated/prisma/client";

// No network: a clear forecast (the snow wording is unit-tested in tests/unit/voice.test.ts).
vi.mock("@/server/forecast", async (orig) => ({ ...(await orig<typeof import("@/server/forecast")>()), forecast: async () => [] }));

const tag = `1${String(Date.now()).slice(-7)}`; // digits: it's the house number in these addresses (never a leading 0: no house number has one, and it isn't read back as written)
const caller = `+1403${String(Date.now()).slice(-7)}`;
const other = `+1587${String(Date.now()).slice(-7)}`;

describe("phone assistant tools", () => {
  afterAll(async () => { await db.rateLimit.deleteMany({ where: { OR: [{ key: { contains: caller } }, { key: { contains: other } }] } }); });

  it("books a new caller, then knows them by caller ID", async () => {
    const bid = await businessId();
    expect(await tools.lookup_caller(bid, caller, {})).toEqual({ known: false });
    expect((await callStart(bid, caller)).greeting).toContain("Are you a new or an existing client?");

    const base = { address: `${tag} Everwillow Park SW, Calgary`, services: ["Snow shovelling"], plan: "One-time visit", payment: "Cash", size: "Standard" };
    expect((await booked(bid, "anonymous", { name: `Voice ${tag}`, ...base })).error).toMatch(/email/); // a hidden number: the email is the only way to reach them
    expect(await booked(bid, caller, { name: `Voice ${tag}`, email: `voice-${tag}@example.com`, ...base })).toMatchObject({ ok: true, estimate: "$35" });
    const client = await db.client.findFirstOrThrow({ where: { businessId: bid, email: `voice-${tag}@example.com` } });
    expect(client.source).toBe("PHONE");
    expect(client.smsOptIn).toBe(true); // booked by text: gets the on my way / all done texts

    const start = await callStart(bid, caller);
    expect(start).toMatchObject({ first_name: "Voice", caller_status: "existing client", addresses: `${sayNumber(tag)} Everwillow Park Southwest` }); // read aloud
    expect(start.extra_instructions).toContain('128 is "one twenty-eight"'); // on a call, house numbers in words
    expect(start.extra_instructions).toContain("Confirming means you accept our standard terms, available on our website.");
    expect((await callStart(bid, caller, false)).extra_instructions).toContain("Confirming means you accept our standard terms");
    expect((await callStart(bid, caller, false)).extra_instructions).not.toContain("twenty-eight"); // in a text, digits are fine
    expect(start.greeting).toMatch(/^Hi Voice\./);
    expect(await tools.my_account(bid, caller, {})).toMatchObject({ name: `Voice ${tag}`, balance: "$0", addresses: [`${tag} Everwillow Park Southwest`] });
    expect(await tools.my_account(bid, caller, {}, "v3:call")).toMatchObject({ addresses: [`${sayNumber(tag)} Everwillow Park Southwest`] });

    // Booking again for "Everwillow Pk" lands on the saved property (no duplicate), no name or email needed.
    const day = addDays(todayLocal(), 2);
    expect(await booked(bid, caller, { ...base, address: `${sayNumber(tag)} everwillow park southwest`, date: day })).toMatchObject({ ok: true, where: `${tag} Everwillow Park Southwest`, when: day });
    expect(await db.visit.count({ where: { job: { clientId: client.id }, scheduledDate: toDbDate(day) } })).toBe(1); // the day they asked for
    expect(await db.property.count({ where: { clientId: client.id } })).toBe(1);
    expect((await tools.my_account(bid, caller, {})).visits).toHaveLength(2);
    await db.property.create({ data: { businessId: bid, clientId: client.id, formatted: `${tag} Everwillow Green SW, Calgary`, normalized: `${tag} everwillow green sw calgary` } });
    expect((await booked(bid, caller, { ...base, address: `${tag} Everwillow` })).error).toMatch(/Everwillow Park Southwest or .*Everwillow Green Southwest/);

    // Same client calling from another phone: found by address, then everything takes the account.
    expect(await tools.my_account(bid, other, {})).toHaveProperty("error");
    expect((await tools.identify(bid, other, { address: "1 Nowhere St" })).error).toMatch(/No account/);
    const found = await tools.identify(bid, other, { address: `${tag} Everwillow Park` });
    expect(found).toMatchObject({ account: client.id, first_name: "Voice" });
    expect(await tools.identify(bid, other, { phone: caller })).toMatchObject({ account: client.id });
    expect(await tools.my_account(bid, other, { account: client.id })).toMatchObject({ name: `Voice ${tag}` });

    expect(await tools.request_callback(bid, caller, { reason: "Wants a quote for gutters" })).toMatchObject({ ok: true });
    await tools.request_callback(bid, caller, { reason: "again" });
    expect(await db.task.count({ where: { businessId: bid, clientId: client.id, title: `Call back Voice ${tag}`, completedAt: null } })).toBe(1);
  }, 30_000); // ~20 tool calls, each matching the caller against every client (slow on a dev database full of test rows)
});

describe("call log", () => {
  it("logs one row when the same callback arrives twice at once", async () => {
    const sid = `test-${tag}-${Math.random().toString(36).slice(2)}`;
    const form = new URLSearchParams({ CallSid: sid, From: caller, DialCallStatus: "no-answer" });
    const [a, b] = await Promise.all([recordCall(form, "assistant"), recordCall(form, "assistant")]);
    expect(a?.id).toBe(b?.id);
    expect(await db.callLog.count({ where: { providerId: sid } })).toBe(1);
    await db.callLog.deleteMany({ where: { providerId: sid } });
  });
});

describe("missed-call follow-up", () => {
  it("two follow-ups for the same missed call at once make one text and one task", async () => {
    const bid = await businessId(), biz = await db.business.findUniqueOrThrow({ where: { id: bid } });
    await db.business.update({ where: { id: bid }, data: { settings: { ...parseSettings(biz.settings), missedCallText: true } } });
    const from = `+1825${String(Date.now()).slice(-7)}`;
    try {
      const call = await db.callLog.create({ data: { businessId: bid, providerId: `test-missed-${from}`, direction: "IN", from, to: "+14036568200", status: "missed", startedAt: new Date() } });
      await Promise.all([followUpMissed(bid, [call]), followUpMissed(bid, [call])]);
      expect(await db.task.count({ where: { businessId: bid, title: `Call back ${from}`, completedAt: null } })).toBe(1);
      expect(await db.emailMessage.count({ where: { businessId: bid, template: "sms.missed_call", to: from } })).toBe(1);
    } finally {
      await db.business.update({ where: { id: bid }, data: { settings: biz.settings as Prisma.InputJsonValue } });
      await db.task.deleteMany({ where: { businessId: bid, title: `Call back ${from}` } });
      await db.emailMessage.deleteMany({ where: { businessId: bid, to: from } });
      await db.callLog.deleteMany({ where: { providerId: `test-missed-${from}` } });
    }
  });
});

describe("signed routes", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const signed = (body: string, ts = String(Math.floor(Date.now() / 1000))) => ({
    "telnyx-timestamp": ts, "telnyx-signature-ed25519": sign(null, Buffer.from(`${ts}|${body}`), privateKey).toString("base64"),
  });
  const stub = () => {
    vi.stubEnv("TELNYX_PUBLIC_KEY", publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64"));
    vi.stubEnv("TELNYX_ASSISTANT_ID", "asst_test");
  };

  it("tools need a valid signature and a real tool", async () => {
    stub();
    const { POST } = await import("@/app/api/telnyx/assistant/[tool]/route");
    const call = (tool: string, body: string, headers: Record<string, string>) =>
      POST(new Request(`http://x/api/telnyx/assistant/${tool}?caller=${encodeURIComponent(caller)}`, { method: "POST", body, headers }), { params: Promise.resolve({ tool }) } as never);
    expect((await call("lookup_caller", "{}", { ...signed("{}"), "telnyx-signature-ed25519": "AAAA" })).status).toBe(401);
    expect((await call("constructor", "{}", signed("{}"))).status).toBe(404);
    const res = await call("lookup_caller", "{}", signed("{}"));
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty("known");
    vi.unstubAllEnvs();
  });

  it("the ring callback arriving twice at once answers both with TeXML and logs one call", async () => {
    stub();
    const { POST } = await import("@/app/api/telnyx/voice/after/route");
    const sid = `test-${tag}-${Math.random().toString(36).slice(2)}`;
    const body = new URLSearchParams({ CallSid: sid, From: caller, DialCallStatus: "no-answer" }).toString();
    const send = () => POST(new Request("http://x/api/telnyx/voice/after", { method: "POST", body, headers: { "Content-Type": "application/x-www-form-urlencoded", ...signed(body) } }));
    const res = await Promise.all([send(), send()]);
    for (const r of res) {
      expect(r.status).toBe(200);
      expect(await r.text()).toContain('<AIAssistant id="asst_test"/>');
    }
    expect(await db.callLog.count({ where: { providerId: sid, status: "assistant" } })).toBe(1);
    await db.callLog.deleteMany({ where: { providerId: sid } });
    vi.unstubAllEnvs();
  });

  it("call start answers Telnyx's initialization event with the greeting", async () => {
    stub();
    const { POST } = await import("@/app/api/telnyx/assistant/start/route");
    const body = JSON.stringify({ data: { event_type: "assistant.initialization", payload: { telnyx_end_user_target: caller, telnyx_conversation_channel: "phone_call" } } });
    expect((await POST(new Request("http://x", { method: "POST", body, headers: { ...signed(body), "telnyx-signature-ed25519": "AAAA" } }))).status).toBe(401);
    const res = await POST(new Request("http://x", { method: "POST", body, headers: signed(body) }));
    const { dynamic_variables: v } = await res.json();
    expect(v.greeting).toMatch(/^Hi /);
    expect(Object.values(v).every((x) => typeof x === "string")).toBe(true);
    vi.unstubAllEnvs();
  });
});
