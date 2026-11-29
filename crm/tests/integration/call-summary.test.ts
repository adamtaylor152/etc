// A finished assistant call, through the signed routes: summary, notice, transcript. And moving a visit by phone.
import { generateKeyPairSync, sign } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dateOnly } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { fetchTranscript, retryTranscripts } from "@/server/ops/call-summary";
import { recordCall, tools } from "@/server/ops/voice";
import { booked } from "./phone-book";
import { getSettings } from "@/server/settings";

vi.mock("@/server/forecast", async (orig) => ({ ...(await orig<typeof import("@/server/forecast")>()), forecast: async () => [] }));

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
let n = 0;
const number = () => `+1368${String(Date.now() + n++).slice(-7)}`;
const post = async (route: "start" | "insights", data: unknown, ok = true) => {
  const { POST } = route === "start" ? await import("@/app/api/telnyx/assistant/start/route") : await import("@/app/api/telnyx/assistant/insights/route");
  const body = JSON.stringify(data), ts = String(Math.floor(Date.now() / 1000));
  return POST(new Request("http://x", { method: "POST", body, headers: { "telnyx-timestamp": ts, "telnyx-signature-ed25519": ok ? sign(null, Buffer.from(`${ts}|${body}`), privateKey).toString("base64") : "AAAA" } }));
};
const insight = (id: string, metadata: Record<string, string>, result: Record<string, unknown>) =>
  ({ record_type: "event", event_type: "conversation_insight_result", payload: { conversation_id: id, status: "completed", metadata, results: [{ insight_id: "i", result: JSON.stringify(result) }] } });
const notices = (conv: string) => db.emailMessage.count({ where: { dedupeKey: { startsWith: `call-summary:${conv}:` } } });

beforeEach(() => {
  vi.stubGlobal("fetch", async () => new Response("no", { status: 500 })); // never the real Telnyx
  vi.stubEnv("TELNYX_PUBLIC_KEY", publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64"));
  vi.stubEnv("TELNYX_ASSISTANT_ID", "asst_test");
  vi.stubEnv("TELNYX_API_KEY", "");
  vi.stubEnv("OWNER_EMAILS", "owner@example.com");
});
afterEach(() => { vi.unstubAllEnvs(); }); // fetch stays stubbed: a transcript fetch may still be running

describe("call summaries", () => {
  it("lands on the call it came from, once, and tells the owner when something is left to do", async () => {
    const from = number(), conv = `conv-${from.slice(1)}`;
    const call = (await recordCall(new URLSearchParams({ CallSid: `s-${conv}`, CallSidLegacy: `cc-${conv}`, From: from }), "assistant"))!;
    const start = await (await post("start", { data: { payload: { telnyx_end_user_target: from, call_control_id: `cc-${conv}` } } })).json();
    expect(start.conversation.metadata).toEqual({ call_log_id: call.id });

    const done = insight(conv, start.conversation.metadata, { summary: "Asked about gutters.", needs_follow_up: true, follow_up: "Quote it." });
    expect((await post("insights", done, false)).status).toBe(401);
    const both = await Promise.all([post("insights", done), post("insights", done)]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(await db.callLog.findMany({ where: { from } })).toMatchObject([{ id: call.id, conversationId: conv, summary: "Asked about gutters. To do: Quote it.", needsFollowUp: true }]);
    expect(await notices(conv)).toBe(1);
  });

  it("no second notice when a call back was already asked for on the call", async () => {
    const bid = await businessId(), from = number(), conv = `conv-${from.slice(1)}`;
    const call = (await recordCall(new URLSearchParams({ CallSid: `s-${conv}`, From: from }), "assistant"))!;
    await tools.request_callback(bid, from, { reason: "Gutters" });
    await post("insights", insight(conv, { call_log_id: call.id }, { summary: "Wants a call back.", needs_follow_up: true }));
    expect((await db.callLog.findUniqueOrThrow({ where: { id: call.id } })).summary).toBe("Wants a call back.");
    expect(await notices(conv)).toBe(0);
  });

  it("keeps the summary of a call that was never logged, and ignores one with no caller", async () => {
    const from = number(), conv = `conv-${from.slice(1)}`;
    await post("insights", insight(conv, { telnyx_end_user_target: from }, { summary: "Booked." }));
    expect(await db.callLog.findMany({ where: { from } })).toMatchObject([{ conversationId: conv, summary: "Booked.", status: "assistant" }]);
    await post("insights", insight(`${conv}-x`, {}, { summary: "Nobody." }));
    expect(await db.callLog.count({ where: { conversationId: `${conv}-x` } })).toBe(0);
  });

  it("two calls from one number at once keep their own summaries: by Telnyx's id, or not guessed at", async () => {
    const from = number(), conv = `conv-${from.slice(1)}`;
    const [a, b] = [(await recordCall(new URLSearchParams({ CallSid: `${conv}-a`, From: from }), "assistant"))!, (await recordCall(new URLSearchParams({ CallSid: `${conv}-b`, From: from }), "assistant"))!];
    const start = async (call_control_id?: string) => (await (await post("start", { data: { payload: { telnyx_end_user_target: from, call_control_id } } })).json()).conversation.metadata;
    expect(await start(`${conv}-a`)).toEqual({ call_log_id: a.id });
    expect(await start(`${conv}-b`)).toEqual({ call_log_id: b.id });
    expect(await start()).toEqual({});
    await post("insights", insight(conv, { telnyx_end_user_target: from }, { summary: "Which one?" }));
    expect(await db.callLog.findMany({ where: { id: { in: [a.id, b.id] } } })).toMatchObject([{ summary: null }, { summary: null }]);
    expect(await db.callLog.findMany({ where: { conversationId: conv } })).toMatchObject([{ from, summary: "Which one?" }]);
  });

  it("a call that was never logged leaves an earlier one from the same number alone, however recent: start, identify, summary", async () => {
    const bid = await businessId(), from = number(), conv = `conv-${from.slice(1)}`, own = number();
    await db.client.create({ data: { businessId: bid, firstName: "Own", lastName: "Phone", email: `${conv}@example.com`, phone: own, source: "PHONE" } });
    const earlier = (await recordCall(new URLSearchParams({ CallSid: `s-${conv}`, CallSidLegacy: `earlier-${conv}`, From: from }), "assistant"))!; // just now
    const { conversation } = await (await post("start", { data: { payload: { telnyx_end_user_target: from, call_control_id: `cc-${conv}` } } })).json();
    expect(conversation.metadata).toEqual({});
    expect(await tools.identify(bid, from, { phone: own }, `cc-${conv}`)).toHaveProperty("account");
    await post("insights", insight(conv, { telnyx_end_user_target: from, call_control_id: `cc-${conv}` }, { summary: "The later call." }));
    expect(await db.callLog.findUniqueOrThrow({ where: { id: earlier.id } })).toMatchObject({ clientId: null, summary: null, conversationId: null });
    expect(await db.callLog.findMany({ where: { conversationId: conv } })).toMatchObject([{ from, summary: "The later call." }]);
  });

  it("goes by either id Telnyx gave for the call, through start, identify and the summary", async () => {
    const bid = await businessId();
    for (const idOf of ["CallSid", "CallSidLegacy"]) {
      const from = number(), conv = `conv-${from.slice(1)}`, own = number(), ids = { CallSid: `s-${conv}`, CallSidLegacy: `l-${conv}` } as Record<string, string>;
      const c = await db.client.create({ data: { businessId: bid, firstName: "Own", lastName: "Phone", email: `${conv}@example.com`, phone: own, source: "PHONE" } });
      const call = (await recordCall(new URLSearchParams({ ...ids, From: from }), "assistant"))!;
      for (let i = 0; i < 2; i++) expect((await (await post("start", { data: { payload: { telnyx_end_user_target: from, call_control_id: ids[idOf] } } })).json()).conversation.metadata).toEqual({ call_log_id: call.id });
      await tools.identify(bid, from, { phone: own }, ids[idOf]);
      // Our metadata didn't make it (a slow start): Telnyx's own call id still finds the call.
      await post("insights", insight(conv, { telnyx_end_user_target: from, call_control_id: ids[idOf] }, { summary: "By id." }));
      expect(await db.callLog.findMany({ where: { from } })).toMatchObject([{ id: call.id, summary: "By id.", clientId: c.id }]);
    }
  });

  it("stuck transcripts take turns with the rest", async () => {
    vi.stubEnv("TELNYX_API_KEY", "k");
    const bid = await businessId(), tag = number().slice(1), asked = new Set<string>();
    await db.callLog.createMany({ data: Array.from({ length: 25 }, (_, i) => ({ businessId: bid, direction: "IN" as const, from: `+${tag}`, to: "x", status: "assistant", conversationId: `stuck-${tag}-${i}` })) });
    vi.stubGlobal("fetch", async (url: string) => { asked.add(url.match(/conversations\/([^/]+)/)![1]); return new Response("no", { status: 500 }); });
    const total = await db.callLog.count({ where: { conversationId: { not: null }, createdAt: { gt: new Date(Date.now() - 86_400_000) } } });
    for (let i = 0; i < Math.ceil(total / 10) + 2; i++) await retryTranscripts();
    expect([...asked].filter((c) => c.startsWith(`stuck-${tag}-`))).toHaveLength(25);
    await db.callLog.deleteMany({ where: { conversationId: { startsWith: `stuck-${tag}-` } } });
  });

  it("fetches every page of the transcript, and the tick picks up one that failed", async () => {
    const from = number(), conv = `conv-${from.slice(1)}`;
    const call = (await recordCall(new URLSearchParams({ CallSid: `s-${conv}`, From: from }), "assistant"))!;
    await post("insights", insight(conv, { call_log_id: call.id }, { summary: "Hi." }));
    vi.stubEnv("TELNYX_API_KEY", "k");
    vi.stubGlobal("fetch", async () => new Response("no", { status: 500 }));
    await expect(fetchTranscript(call.id)).rejects.toThrow("Telnyx 500");
    vi.stubGlobal("fetch", async (url: string) => Response.json(url.includes(conv) ? { data: [{ role: url.endsWith("=1") ? "assistant" : "user", text: url.endsWith("=1") ? "Hi AJ." : "Hello", sent_at: url.slice(-1) }], meta: { total_pages: 2 } } : { data: [] }));
    for (let i = 0; i < 20 && !(await db.callLog.findUniqueOrThrow({ where: { id: call.id } })).transcript; i++) await retryTranscripts(); // others may go first
    expect((await db.callLog.findUniqueOrThrow({ where: { id: call.id } })).transcript).toMatchObject([{ role: "assistant", text: "Hi AJ." }, { role: "caller", text: "Hello" }]);
  });
});

describe("rescheduling by phone", () => {
  it("is on by default, and moves only the caller's own visit to an open time", async () => {
    const bid = await businessId(), from = number(), tag = from.slice(-7);
    expect((await getSettings(db, bid)).clientReschedule).toBe(true);
    await booked(bid, from, { name: `Move ${tag}`, email: `move-${tag}@example.com`, address: `${tag} Everwillow Park SW`, services: ["Snow shovelling"], plan: "One-time visit", payment: "Cash", size: "Standard" });
    const visit_id = ((await tools.my_account(bid, from, {})).visits as { visit_id: string }[])[0].visit_id;
    const { days } = (await tools.reschedule_times(bid, from, { visit_id })) as { days: { date: string; windows: { key: string }[] }[] };
    const date = days[0].date, window = days[0].windows[0].key;
    expect(await tools.move_visit(bid, number(), { visit_id, date, window })).toHaveProperty("error"); // someone else
    expect(await tools.move_visit(bid, from, { visit_id, date: "2020-01-01", window })).toHaveProperty("error");
    expect(await tools.move_visit(bid, from, { visit_id, date, window })).toMatchObject({ ok: true });
    const v = await db.visit.findUniqueOrThrow({ where: { id: visit_id } });
    expect([dateOnly(v.scheduledDate), v.anytime]).toEqual([date, false]);
  }, 30_000);
});
