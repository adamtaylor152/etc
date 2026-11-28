// The phone app's Messages and Reports against a real database: conversations unread first, a thread marked read on
// opening, texts sent through sendText (Telnyx stubbed, never a real text) with its STOP and texting-off rules, and a
// report summary that agrees with the report registry.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveClient } from "@/server/clients";
import { businessId, db } from "@/server/db";
import { conversations, reportSummary, sendInThread, thread } from "@/server/ops/app-comms";
import { parseRange, REPORTS, totals } from "@/server/reports";

const tag = () => Math.random().toString(36).slice(2, 10);
const digits = () => String(Math.floor(1_000_000 + Math.random() * 8_999_999));
const env = { key: process.env.TELNYX_API_KEY, from: process.env.TELNYX_FROM, rcs: process.env.TELNYX_RCS_AGENT_ID };
let telnyx: ReturnType<typeof vi.fn>;

beforeEach(() => {
  process.env.TELNYX_API_KEY = "test-key";
  process.env.TELNYX_FROM = "+14036568200";
  delete process.env.TELNYX_RCS_AGENT_ID;
  telnyx = vi.fn(async () => Response.json({ data: { id: `tx-${tag()}` } }));
  vi.stubGlobal("fetch", telnyx);
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const [k, v] of [["TELNYX_API_KEY", env.key], ["TELNYX_FROM", env.from], ["TELNYX_RCS_AGENT_ID", env.rcs]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

async function setup() {
  const bid = await businessId();
  const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
  const t = tag();
  const phone = `+1403${digits()}`;
  const clientId = await saveClient(owner, {
    firstName: "Comms", lastName: `Test${t}`, emails: [{ address: `comms-${t}@example.test`, label: "Main" }], phones: [{ number: phone, label: "Mobile", sms: true }], tags: [], contacts: [],
    followUpQuotes: false, followUpInvoices: false, visitReminders: false, marketingOptOut: true, smsOptIn: true, doNotService: false, property: { formatted: `${t} Comms Rd SW, Calgary` },
  });
  const client = await db.client.findUniqueOrThrow({ where: { id: clientId } });
  return { bid, owner, clientId, phone: client.phone ?? phone, t };
}

describe("app messages", () => {
  it("lists conversations unread first, opens a thread (marking it read) and sends a text", async () => {
    const { bid, owner, clientId, phone } = await setup();
    const stranger = `+1587${digits()}`;
    const at = (min: number) => new Date(Date.now() - min * 60_000);
    await db.textMessage.createMany({ data: [
      { businessId: bid, clientId, direction: "IN", from: phone, to: "+14036568200", body: "Can you come Tuesday?", status: "received", createdAt: at(30) },
      { businessId: bid, direction: "OUT", from: "+14036568200", to: stranger, body: "Hi, who is this?", status: "sent", createdAt: at(1) },
    ] });

    const list = await conversations(bid);
    expect(list.enabled).toBe(true);
    const mine = list.conversations.filter((c) => c.key === clientId || c.key === `n${stranger.slice(1)}`);
    expect(mine.map((c) => c.key)).toEqual([clientId, `n${stranger.slice(1)}`]); // unread first though older
    expect(mine[0]).toMatchObject({ unread: 1, known: true, preview: "Can you come Tuesday?", mine: false });
    expect(mine[1]).toMatchObject({ unread: 0, known: false, mine: true });
    const firstRead = list.conversations.findIndex((c) => c.unread === 0);
    expect(list.conversations.slice(firstRead).every((c) => c.unread === 0)).toBe(true);

    const th = await thread(bid, clientId);
    expect(th).toMatchObject({ clientId, cantText: null, optedOut: false, texts: [{ mine: false, body: "Can you come Tuesday?" }] });
    expect((await conversations(bid)).conversations.find((c) => c.key === clientId)!.unread).toBe(0);

    const id = await sendInThread(owner, clientId, "  Tuesday works  ");
    expect(telnyx).toHaveBeenCalledTimes(1);
    const [url, init] = telnyx.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.telnyx.com/v2/messages");
    expect(JSON.parse(init.body as string)).toMatchObject({ to: phone, text: "Tuesday works" });
    expect(await db.textMessage.findUniqueOrThrow({ where: { id } })).toMatchObject({ direction: "OUT", status: "sent", clientId, sentById: owner.id });
    expect((await thread(bid, clientId))!.texts.map((x) => x.body)).toEqual(["Can you come Tuesday?", "Tuesday works"]);

    // An unknown number's thread texts that number.
    await sendInThread(owner, `n${stranger.slice(1)}`, "Thanks");
    expect(JSON.parse((telnyx.mock.calls[1] as unknown as [string, RequestInit])[1].body as string)).toMatchObject({ to: stranger });
    expect(await thread(bid, "nonsense")).toBeNull();
    expect(await thread("someone-else", clientId)).toBeNull();
  }, 30_000);

  it("won't text a client who texted STOP, or when texting isn't set up", async () => {
    const { bid, owner, clientId } = await setup();
    await db.client.update({ where: { id: clientId }, data: { smsOptOutAt: new Date() } });
    expect((await thread(bid, clientId))!.cantText).toMatch(/texted STOP/);
    await expect(sendInThread(owner, clientId, "Hello")).rejects.toThrow(/texted STOP/);

    await db.client.update({ where: { id: clientId }, data: { smsOptOutAt: null } });
    delete process.env.TELNYX_API_KEY;
    expect((await conversations(bid)).enabled).toBe(false);
    expect((await thread(bid, clientId))!.cantText).toMatch(/isn't set up/);
    await expect(sendInThread(owner, clientId, "Hello")).rejects.toThrow(/isn't set up/);
    expect(telnyx).not.toHaveBeenCalled();
  }, 30_000);
});

describe("app reports", () => {
  it("sums the report registry for the period", async () => {
    const bid = await businessId();
    // Retried: the numbers are read twice, and other test files add payments to this business meanwhile.
    await vi.waitFor(async () => {
      const s = await reportSummary(bid, "year");
      const r = parseRange({ range: "year" });
      expect(s).toMatchObject({ period: "year", label: "This year", from: r.from, to: r.to });
      const pay = await REPORTS.payments.run(bid, r);
      expect(s.moneyInCents).toBe(totals(pay)[6]);
      const aged = await REPORTS["aged-receivables"].run(bid, r);
      expect(s.outstandingCents).toBe(totals(aged)[6]);
      expect(s.overdueCents).toBe((totals(aged)[6] ?? 0) - (totals(aged)[1] ?? 0));
      expect(s.netCents).toBe(s.moneyInCents - s.expensesCents);
      expect(s.periods.map((p) => p.key)).toEqual(["month", "last-month", "year", "12m"]);
    }, { timeout: 15_000 });
    expect((await reportSummary(bid, "bogus")).period).toBe("month");
  }, 30_000);
});
