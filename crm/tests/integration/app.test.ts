// The phone app's server side against a real database: the 6-digit sign-in code, location kept only while on the clock
// (and wiped at clock-out), the owners' crew map, and pushes reaching app phones through Expo (fetch is faked).
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { businessId, db } from "@/server/db";
import { POST as verify } from "@/app/api/app/verify/route";
import { clockIn, clockOut, deleteTime, stopEntry } from "@/server/ops/costing";
import { crewOnMap, recordLocation } from "@/server/ops/location";
import { expoTokenOk, sendPush } from "@/server/push";
import { appCodeRaw, consumeToken, mintAppCode } from "@/server/tokens";

vi.mock("@/server/auth", () => ({ newSession: async () => "session" }));

const t = Math.random().toString(36).slice(2, 10);
let bid: string, crew: { id: string; businessId: string; email: string };

beforeAll(async () => {
  bid = await businessId();
  crew = await db.user.create({ data: { businessId: bid, email: `app-crew-${t}@example.test`, role: "CREW", name: `App Crew ${t}` } });
});
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  await db.emailMessage.deleteMany({ where: { businessId: bid, entityId: crew.id } });
  await db.user.delete({ where: { id: crew.id } });
});

describe("app sign-in code", () => {
  it("works once, only for the person it was sent to", async () => {
    const other = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
    const code = await mintAppCode(db, bid, crew.id);
    expect(code).toMatch(/^\d{6}$/);
    expect((await consumeToken(db, appCodeRaw(other.id, code), ["APP_CODE"])).ok).toBe(false); // someone else's address
    expect((await consumeToken(db, appCodeRaw(crew.id, code), ["LOGIN"])).ok).toBe(false); // not a sign-in link
    const ok = await consumeToken(db, appCodeRaw(crew.id, code), ["APP_CODE"]);
    expect(ok.ok && ok.token.userId).toBe(crew.id);
    expect((await consumeToken(db, appCodeRaw(crew.id, code), ["APP_CODE"])).ok).toBe(false); // used
  });
  it("only the newest code works, and an address has a daily limit", async () => {
    const first = await mintAppCode(db, bid, crew.id);
    let second = await mintAppCode(db, bid, crew.id);
    while (second === first) second = await mintAppCode(db, bid, crew.id);
    expect((await consumeToken(db, appCodeRaw(crew.id, first), ["APP_CODE"])).ok).toBe(false);
    expect((await consumeToken(db, appCodeRaw(crew.id, second), ["APP_CODE"])).ok).toBe(true);

    const email = `app-limit-${t}@example.test`;
    const ask = (i: number) => verify(new Request("http://x/api/app/verify", { method: "POST", headers: { "x-forwarded-for": `10.9.${i}.${Math.floor(Math.random() * 250)}` }, body: JSON.stringify({ email, code: "000000" }) }));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.now(), seen: number[] = [];
      for (let i = 0; i < 24; i++) { vi.setSystemTime(start + i * 5 * 60_000); seen.push((await ask(i)).status); } // slow enough for the 15-minute limit
      expect(seen.slice(0, 20).every((s) => s === 401)).toBe(true);
      expect(seen.slice(20)).toEqual([429, 429, 429, 429]);
    } finally { vi.useRealTimers(); }
  }, 30_000);
});

describe("live location", () => {
  it("is kept only on the clock, never replaced by an older fix, shown on the map, and wiped at clock-out", async () => {
    expect(await recordLocation(crew.id, { lat: 51.05, lng: -114.07 })).toBe(false);
    expect((await db.user.findUniqueOrThrow({ where: { id: crew.id } })).lastLat).toBeNull();

    await clockIn(crew);
    const now = Date.now();
    expect(await recordLocation(crew.id, { lat: 51.05, lng: -114.07, accuracy: 8.4, at: new Date(now - 1000).toISOString() }, now)).toBe(true);
    await recordLocation(crew.id, { lat: 50, lng: -113, at: new Date(now - 60_000).toISOString() }, now); // older: ignored
    const me = (await crewOnMap(bid)).find((c) => c.id === crew.id);
    expect(me).toMatchObject({ name: `App Crew ${t}`, location: { lat: 51.05, lng: -114.07, accuracyM: 8 }, stop: null });

    await clockOut(crew);
    expect((await crewOnMap(bid)).some((c) => c.id === crew.id)).toBe(false);
    expect(await db.user.findUniqueOrThrow({ where: { id: crew.id } })).toMatchObject({ lastLat: null, lastLng: null, lastLocAt: null });

    // the owner ends or deletes the entry instead: wiped too
    const owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
    for (const end of [stopEntry, deleteTime]) {
      await clockIn(crew);
      await recordLocation(crew.id, { lat: 51.05, lng: -114.07 });
      expect((await db.user.findUniqueOrThrow({ where: { id: crew.id } })).lastLat).not.toBeNull();
      await end(owner, (await db.timeEntry.findFirstOrThrow({ where: { userId: crew.id, endedAt: null } })).id);
      expect((await db.user.findUniqueOrThrow({ where: { id: crew.id } })).lastLat).toBeNull();
    }
  }, 30_000);
});

describe("app push", () => {
  it("only takes Expo tokens", () => {
    expect(expoTokenOk("ExponentPushToken[abcdefghij1234]")).toBe(true);
    expect(expoTokenOk("ExpoPushToken[abcdefghij-1234]")).toBe(true);
    expect(expoTokenOk("https://fcm.googleapis.com/x")).toBe(false);
    expect(expoTokenOk("ExponentPushToken[]")).toBe(false);
  });

  it("delivers to app phones without web push set up, and drops the ones Expo says are gone", async () => {
    const live = `ExponentPushToken[${t}live000]`, gone = `ExponentPushToken[${t}gone000]`;
    await db.appPushToken.createMany({ data: [live, gone].map((token) => ({ businessId: bid, userId: crew.id, token, platform: "ios" })) });
    const fetch = vi.fn(async () => Response.json({ data: [{ status: "ok", id: "1" }, { status: "error", message: "gone", details: { error: "DeviceNotRegistered" } }] }));
    vi.stubGlobal("fetch", fetch);
    const m = await db.emailMessage.create({ data: { businessId: bid, template: "push.notice", to: crew.email, cc: [], subject: "Hi", props: { title: "Hi", body: "There", path: "/run" }, entityType: "User", entityId: crew.id } });

    await sendPush(m, 5);

    const sent = JSON.parse((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(sent.map((x: { to: string }) => x.to).sort()).toEqual([gone, live].sort());
    expect(sent[0]).toMatchObject({ title: "Hi", body: "There", data: { url: "/run" } });
    expect(await db.emailMessage.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({ status: "SENT" });
    expect((await db.appPushToken.findMany({ where: { userId: crew.id } })).map((x) => x.token)).toEqual([live]);
  }, 30_000);
});
