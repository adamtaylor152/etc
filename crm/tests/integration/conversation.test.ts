// The conversation follows a request onto its quote, and every edit says who made it.
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { activityFeed } from "@/server/activity";
import { db } from "@/server/db";
import { createQuote, archiveQuote, updateQuote } from "@/server/ops/quotes";
import sharp from "sharp";
import { fetchTextMedia, receiveText } from "@/server/ops/texts";
import { tools } from "@/server/ops/voice";

let n = 0;
const uid = () => `${Date.now().toString(36)}${n++}${Math.random().toString(36).slice(2, 6)}`;
const number = () => `+1587${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`;
const OURS = "+14036568200";
const inbound = (bid: string, from: string, text: string) => receiveText(bid, { id: uid(), from, to: OURS, text });

beforeEach(() => { vi.stubEnv("OWNER_EMAILS", "owner@example.com"); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function setup() {
  const { id: bid } = await db.business.create({ data: { slug: `t-${uid()}`, name: "Test" } });
  const owner = await db.user.create({ data: { businessId: bid, email: `${uid()}@example.com`, name: "Dana", role: "OWNER" } });
  return { bid, owner, from: number() };
}
const line = (name: string, unitPriceCents: number) => ({ name, quantity: 1, unitPriceCents, isOptional: false, isSelected: true });

describe("conversation", () => {
  it("what led to a photo link, the link, and the replies are on the request and its quote", async () => {
    const { bid, owner, from } = await setup();
    await inbound(bid, from, "Can you fix my gate?");
    await db.callLog.create({ data: { businessId: bid, direction: "IN", from, to: OURS, status: "assistant" } });
    await db.textMessage.create({ data: { businessId: bid, direction: "OUT", from: OURS, to: from, body: "On our way" } }); // automatic: not part of it
    await tools.photo_link(bid, from, { name: "Sam Roe", what: "Fix a gate" });
    const r = await db.request.findFirstOrThrow({ where: { businessId: bid } });
    expect(await db.emailMessage.findFirst({ where: { businessId: bid, template: "sms.photo_link" } })).toMatchObject({ entityType: "Request", entityId: r.id });
    await inbound(bid, from, "Here they come");
    expect(await db.textMessage.count({ where: { businessId: bid, clientId: r.clientId } })).toBe(3); // the number's earlier texts are the new client's
    const said = async (scope: object) => (await activityFeed({ businessId: bid, ...scope }, { types: ["text", "call"] })).map((i) => i.detail ?? i.object).sort();
    const all = ["Can you fix my gate?", "Here they come", "call"];
    expect(await said({ requestId: r.id })).toEqual(all);
    const q = await createQuote(owner, { clientId: r.clientId, requestId: r.id, title: "Gate", lines: [line("Gate", 5000)] });
    expect(await said({ quoteId: q.id })).toEqual(all);
    await db.request.update({ where: { id: r.id }, data: { status: "ARCHIVED" } });
    await archiveQuote(owner, q.id);
    await inbound(bid, from, "Unrelated, months later");
    expect(await said({ requestId: r.id })).toEqual(all); // closed: new texts aren't about it
  });
  it("another client's conversation never lands on the request, nor one about something else", async () => {
    const { bid, owner, from } = await setup();
    const c = await db.client.create({ data: { businessId: bid, firstName: "Pat", email: "", phone: from, source: "PHONE" } });
    await inbound(bid, number(), "Somebody else");
    const a = await createQuote(owner, { clientId: c.id, title: "Fence", lines: [line("Fence", 100)] });
    await inbound(bid, from, "About the fence");
    const b = await createQuote(owner, { clientId: c.id, title: "Deck", lines: [line("Deck", 100)] });
    expect(await db.textMessage.findMany({ where: { businessId: bid, quoteId: { not: null } } })).toMatchObject([{ body: "About the fence", quoteId: a.id }]);
    expect(await activityFeed({ businessId: bid, quoteId: b.id }, { types: ["text"] })).toEqual([]);
  });
});

describe("photos texted instead of using the link", () => {
  const jpeg = () => sharp({ create: { width: 40, height: 40, channels: 3, background: "#888" } }).jpeg().toBuffer();
  const picture = (bid: string, from: string) => db.textMessage.create({ data: { businessId: bid, direction: "IN", from, to: OURS, body: "", status: "received", type: "MMS", mediaPending: [{ url: "https://media.example/a.jpg", contentType: "image/jpeg" }] } });
  it("a picture message after the link lands on the request by itself", async () => {
    const { bid, from } = await setup();
    const bytes = await jpeg();
    vi.stubGlobal("fetch", async () => new Response(new Uint8Array(bytes), { headers: { "content-type": "image/jpeg" } }));
    await tools.photo_link(bid, from, { name: "Sam Roe", what: "Fix a gate" });
    const r = await db.request.findFirstOrThrow({ where: { businessId: bid } });
    await receiveText(bid, { id: uid(), from, to: OURS, text: "", media: [{ url: "https://media.example/a.jpg", contentType: "image/jpeg" }] });
    await vi.waitFor(async () => expect(await db.attachment.findMany({ where: { businessId: bid } })).toMatchObject([{ requestId: r.id, clientId: r.clientId, kind: "TEXT_PHOTO" }]), { timeout: 10_000 });
  });
  it("nor is one lost that was still downloading when the request was made", async () => {
    const { bid, from } = await setup();
    const bytes = await jpeg(), msg = await picture(bid, from);
    vi.stubGlobal("fetch", async () => {
      vi.unstubAllGlobals();
      await tools.photo_link(bid, from, { name: "Sam Roe", what: "Fix a gate" }); // mid-download
      return new Response(new Uint8Array(bytes), { headers: { "content-type": "image/jpeg" } });
    });
    await fetchTextMedia(msg.id);
    const r = await db.request.findFirstOrThrow({ where: { businessId: bid } });
    expect(await db.attachment.findMany({ where: { businessId: bid } })).toMatchObject([{ requestId: r.id, clientId: r.clientId }]);
  });
});

describe("history", () => {
  it("says who edited a quote and what they changed, on the quote and its request", async () => {
    const { bid, owner, from } = await setup();
    await tools.photo_link(bid, from, { name: "Sam Roe", what: "Fix a gate" });
    const r = await db.request.findFirstOrThrow({ where: { businessId: bid } });
    const q = await createQuote(owner, { clientId: r.clientId, requestId: r.id, title: "Gate", lines: [line("Gate", 5000)] });
    const edit = (cents: number) => updateQuote(owner, q.id, { title: "Gate", validUntil: q.validUntil!.toISOString().slice(0, 10), discount: { type: "FIXED", value: 0 }, lines: [line("Gate", cents)] });
    await edit(5000); // nothing changed: nothing to record
    await edit(6000);
    await archiveQuote(owner, q.id);
    for (const scope of [{ quoteId: q.id }, { requestId: r.id }]) {
      const h = await activityFeed({ businessId: bid, ...scope }, { types: ["work", "money"] });
      expect(h.map((i) => i.title.split(" · ")[0]).sort()).toEqual(["Quote archived", "Quote created", "Quote edited", "Request created"]);
      expect(h.find((i) => i.title.startsWith("Quote edited"))).toMatchObject({ by: "Dana", changes: ["Gate: 1 × $50.00 → 1 × $60.00", "Total: $50.00 → $60.00"] });
      expect(h.find((i) => i.title.startsWith("Request created"))).toMatchObject({ by: "Client, with the assistant" });
    }
  });
});
