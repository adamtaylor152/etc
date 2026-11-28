// The phone app's campaigns against a real database, through its route handlers: the audience count with the web's
// consent rules, writing a draft email or text, sending now or scheduling (with the confirmed count), cancelling, and
// what the app refuses. Messages only land in the outbox (tests never send); texting uses fake Telnyx keys.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { businessId, db } from "@/server/db";

const owner = vi.hoisted(() => ({ current: null as null | { id: string; businessId: string; role: string } }));
vi.mock("@/server/auth", () => ({ requireOwner: async () => owner.current, currentOwner: async () => owner.current }));

const { saveClient } = await import("@/server/clients");
const { createCampaign, nextTextWindow, starterBlocks } = await import("@/server/ops/campaigns");
const { bodyOf } = await import("@/server/ops/app-campaigns");
const list = await import("@/app/api/app/owner/campaigns/route");
const one = await import("@/app/api/app/owner/campaigns/[id]/route");

const t = `ac${Date.now().toString(36)}`;
const sms = { key: process.env.TELNYX_API_KEY, from: process.env.TELNYX_FROM };
let bid = "", mailing: string | null = null;
const ids: string[] = [];
const req = (body: unknown) => new Request("http://test/api", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) }) as never;
const act = (id: string, body: object) => one.POST(req(body), ctx(id));
const audience = { tags: [t] };
const outbox = (id: string) => db.emailMessage.findMany({ where: { businessId: bid, dedupeKey: { startsWith: `campaign:${id}:` } } });

async function client(name: string, o: { optOut?: boolean; email?: boolean; sms?: boolean }) {
  const u = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
  const id = await saveClient(u, {
    firstName: name, lastName: t, emails: o.email === false ? [] : [{ address: `${name.toLowerCase()}-${t}@example.test`, label: "Main" }],
    phones: o.sms ? [{ number: `403555${String(1000 + ids.length).slice(-4)}`, label: "Mobile", sms: true }] : [], tags: [t], contacts: [],
    followUpQuotes: false, followUpInvoices: false, visitReminders: false, marketingOptOut: !!o.optOut, smsOptIn: !!o.sms, doNotService: false, property: { formatted: `${ids.length} ${t} Rd SW, Calgary` },
  });
  if (!o.optOut) await db.client.update({ where: { id }, data: { emailMarketingConsentAt: new Date() } }); // express consent
  ids.push(id);
  return id;
}

beforeAll(async () => {
  bid = await businessId();
  const u = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
  owner.current = { id: u.id, businessId: bid, role: "OWNER" };
  mailing = (await db.business.findUniqueOrThrow({ where: { id: bid } })).mailingAddress;
  await db.business.update({ where: { id: bid }, data: { mailingAddress: "1 Test St, Calgary AB" } });
  await client("Yes", {});
  await client("Unsubscribed", { optOut: true });
  await client("Texts", { sms: true });
});
afterAll(async () => {
  await db.business.update({ where: { id: bid }, data: { mailingAddress: mailing } });
  for (const [k, v] of [["TELNYX_API_KEY", sms.key], ["TELNYX_FROM", sms.from]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

describe("app campaigns", () => {
  it("refuses a signed-out phone", async () => {
    const was = owner.current;
    owner.current = null;
    expect((await list.GET()).status).toBe(401);
    expect((await list.POST(req({ action: "count", channel: "EMAIL", audience }))).status).toBe(401);
    expect((await act("x", { action: "cancel" })).status).toBe(401);
    owner.current = was;
  });

  it("offers the web's tags and counts only clients who can receive it", async () => {
    expect((await (await list.GET()).json()).tags).toContain(t);
    expect(await (await list.POST(req({ action: "count", channel: "EMAIL", audience }))).json()).toEqual({ count: 2, days: 1 }); // not the unsubscribed one
    delete process.env.TELNYX_API_KEY;
    expect((await (await list.POST(req({ action: "count", channel: "SMS", audience }))).json()).count).toBe(1); // only the one who said yes to texts
    expect((await list.POST(req({ action: "count", channel: "FAX", audience }))).status).toBe(400);
  }, 30_000);

  it("writes a draft email, refuses a changed count or a past time, schedules it, then cancels what's waiting", async () => {
    const r = await list.POST(req({ action: "create", channel: "EMAIL", name: `Spring ${t}`, subject: "Spring spots", body: "Hi {first_name}, spring spots are open.", audience }));
    expect(r.status).toBe(200);
    const d = await r.json();
    expect(d).toMatchObject({ name: `Spring ${t}`, channel: "EMAIL", status: "DRAFT", subject: "Spring spots", body: "Hi {first_name}, spring spots are open.", bodyEditable: true, count: 2 });
    expect((await db.campaign.findUniqueOrThrow({ where: { id: d.id } })).blocks).toEqual([{ type: "text", text: "Hi {first_name}, spring spots are open.", url: "" }]);

    const changed = await act(d.id, { action: "send", expected: 3 });
    expect(changed.status).toBe(409);
    expect((await changed.json()).error).toMatch(/2 clients now/);
    expect((await act(d.id, { action: "send", at: new Date(Date.now() - 60_000).toISOString(), expected: 2 })).status).toBe(409);
    expect(await outbox(d.id)).toHaveLength(0);

    const at = new Date(Date.now() + 2 * 86_400_000);
    const sent = await act(d.id, { action: "send", at: at.toISOString(), expected: 2 });
    expect(sent.status).toBe(200);
    expect(await sent.json()).toMatchObject({ status: "SCHEDULED", queued: 2, days: 1, stats: { queued: 2 } });
    const queued = await outbox(d.id);
    expect(queued.map((m) => m.template)).toEqual(["campaign.email", "campaign.email"]);
    expect(queued.every((m) => m.status === "QUEUED" && m.nextAttemptAt.getTime() >= at.getTime() - 1000)).toBe(true);
    expect((await act(d.id, { action: "save", subject: "Too late" })).status).toBe(409);
    expect((await act(d.id, { action: "send" })).status).toBe(409); // already scheduled

    const c = await act(d.id, { action: "cancel" });
    expect(await c.json()).toMatchObject({ status: "CANCELLED", cancelled: 2 });
    expect((await outbox(d.id)).every((m) => m.status === "SUPPRESSED")).toBe(true);
    expect((await act(d.id, { action: "cancel" })).status).toBe(409);
  }, 30_000);

  it("sends now, and a test goes only to the owners", async () => {
    const d = await (await list.POST(req({ action: "create", channel: "EMAIL", name: `Now ${t}`, subject: "Now", body: "Hello", audience }))).json();
    const test = await act(d.id, { action: "test" });
    expect(await test.json()).toMatchObject({ status: "DRAFT", queued: expect.any(Number) });
    const r = await (await act(d.id, { action: "send", expected: 2 })).json();
    expect(r).toMatchObject({ status: "SENT", queued: 2 });
    const to = (await outbox(d.id)).map((m) => m.to).sort();
    expect(to).toEqual([`texts-${t}@example.test`, `yes-${t}@example.test`]);
  }, 30_000);

  it("a text needs texting set up, and goes out in the daytime window", async () => {
    delete process.env.TELNYX_API_KEY;
    const off = await list.POST(req({ action: "create", channel: "SMS", name: `Text ${t}`, body: "Snow plans are open", audience }));
    expect(off.status).toBe(409);
    process.env.TELNYX_API_KEY = "test-key";
    process.env.TELNYX_FROM = "+14036568200";
    const d = await (await list.POST(req({ action: "create", channel: "SMS", name: `Text ${t}`, body: "Snow plans are open", audience }))).json();
    expect(d).toMatchObject({ channel: "SMS", body: "Snow plans are open", bodyEditable: true, count: 1 });
    expect((await act(d.id, { action: "test" })).status).toBe(409); // tests are for emails
    const before = Date.now();
    expect(await (await act(d.id, { action: "send", expected: 1 })).json()).toMatchObject({ queued: 1 });
    const [m] = await outbox(d.id);
    expect(m.template).toBe("sms.campaign");
    expect(Math.abs(m.nextAttemptAt.getTime() - nextTextWindow(new Date(before)).getTime())).toBeLessThan(60_000);
  }, 30_000);

  it("keeps a web-made email's headings and buttons: edited block by block", async () => {
    expect(bodyOf(starterBlocks())).toBeNull();
    const c = await createCampaign(owner.current!, { name: `Web ${t}`, channel: "EMAIL" });
    const g = await (await one.GET(new Request("http://test/api"), ctx(c.id))).json();
    expect(g).toMatchObject({ bodyEditable: false, count: expect.any(Number) });
    expect((await act(c.id, { action: "save", body: "Flattened" })).status).toBe(409);
    expect((await act(c.id, { action: "save", subject: "Fine", audience })).status).toBe(200);
    expect(await db.campaign.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ subject: "Fine", blocks: starterBlocks() });
    // The app's block editor saves the whole list, headings and buttons included; a block type it doesn't know is refused.
    const blocks = [{ type: "heading", text: "Spring", url: "" }, { type: "button", text: "Book", url: "https://example.test" }];
    expect((await act(c.id, { action: "save", blocks })).status).toBe(200);
    expect(await (await one.GET(new Request("http://test/api"), ctx(c.id))).json()).toMatchObject({ blocks });
    const p = await (await act(c.id, { action: "preview" })).json();
    expect(p.html).toContain("https://example.test");
    expect((await act(c.id, { action: "save", blocks: [{ type: "script", text: "x", url: "" }] })).status).toBe(400);
    expect((await one.GET(new Request("http://test/api"), ctx("nope"))).status).toBe(404);
  }, 30_000);
});
