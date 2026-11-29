import { describe, expect, it } from "vitest";
import { parseInsight, toTranscript } from "@/server/ops/call-summary";

const event = (payload: Record<string, unknown>) => ({ record_type: "event", event_type: "conversation_insight_result", payload: { conversation_id: "c-1", status: "completed", metadata: {}, ...payload } });

describe("call summary", () => {
  it("reads our structured insight over a plain one, with what's left to do", () => {
    const got = parseInsight(event({
      results: [{ insight_id: "d", result: "Default summary" }, { insight_id: "x", result: JSON.stringify({ summary: "Wants gutters cleaned.", needs_follow_up: true, follow_up: "Quote it.", outcome: "callback" }) }],
      metadata: { call_log_id: "log1", telnyx_end_user_target: "+14035550101", telnyx_conversation_channel: "phone_call" },
    }));
    expect(got).toEqual({ conversationId: "c-1", summary: "Wants gutters cleaned. To do: Quote it.", needsFollowUp: true, dropped: false, outcome: "callback", callLogId: "log1", callId: "", target: "+14035550101" });
  });
  it("falls back to plain text, keeps failed ones without a summary, ignores everything else", () => {
    expect(parseInsight(event({ results: [{ result: "Booked a shovel." }] }))).toMatchObject({ summary: "Booked a shovel.", needsFollowUp: false });
    expect(parseInsight({ data: event({ results: [{ result: "Wrapped." }] }) })?.summary).toBe("Wrapped.");
    expect(parseInsight(event({ status: "failed", results: [{ result: "x" }] }))).toMatchObject({ summary: "" });
    expect(parseInsight(event({ metadata: { telnyx_conversation_channel: "web_chat" }, results: [] }))).toBeNull();
    expect(parseInsight(event({ conversation_id: "../x" }))).toBeNull();
    for (const x of [null, [], "x", {}, { event_type: "call.hangup" }]) expect(parseInsight(x)).toBeNull();
  });
  it("turns messages into a transcript: what was said, oldest first", () => {
    expect(toTranscript([
      { role: "user", text: "Hi", sent_at: "2026-11-28T10:00:05Z" }, { role: "tool", text: "{}", sent_at: "2026-11-28T10:00:06Z" },
      { role: "assistant", text: null, tool_calls: [], sent_at: "2026-11-28T10:00:06Z" }, { role: "assistant", text: "Hi AJ.", created_at: "2026-11-28T10:00:01Z" }, null,
    ])).toEqual([{ role: "assistant", text: "Hi AJ.", at: "2026-11-28T10:00:01Z" }, { role: "caller", text: "Hi", at: "2026-11-28T10:00:05Z" }]);
  });
});
