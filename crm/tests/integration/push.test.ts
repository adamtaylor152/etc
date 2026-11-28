// Web push: who gets what, and devices the push service says are gone are removed. web-push itself is mocked.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import webpush from "web-push";
import { todayLocal } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { enqueue } from "@/server/email/outbox";
import { alertAssigned } from "@/server/ops/assign-alerts";
import { pushEndpointOk, pushPayload, sendPush } from "@/server/push";

vi.mock("web-push", () => ({ default: { setVapidDetails: vi.fn(), sendNotification: vi.fn() } }));
const send = vi.mocked(webpush.sendNotification);

const t = Math.random().toString(36).slice(2, 10);
const VAPID = { VAPID_PUBLIC_KEY: "test-public", VAPID_PRIVATE_KEY: "test-private", VAPID_SUBJECT: "mailto:test@example.test" };
let bid: string, owner: { id: string; email: string }, quiet: { id: string; email: string }, crew: { id: string; email: string };
const sub = (userId: string, n: string) => db.pushSubscription.create({ data: { businessId: bid, userId, endpoint: `https://fcm.googleapis.com/fcm/send/${t}-${n}`, p256dh: "k", auth: "a" } });
const pushes = (userId: string) => db.emailMessage.findMany({ where: { businessId: bid, entityType: "User", entityId: userId, template: { startsWith: "push." } }, orderBy: { createdAt: "asc" } });

beforeAll(async () => {
  bid = await businessId();
  const mk = (role: "OWNER" | "CREW", who: string) => db.user.create({ data: { businessId: bid, email: `push-${who}-${t}@example.test`, role, name: `Push ${who}` } });
  [owner, quiet, crew] = await Promise.all([mk("OWNER", "owner"), mk("OWNER", "quiet"), mk("CREW", "crew")]);
  await sub(owner.id, "o1");
  await sub(crew.id, "c1");
});
beforeEach(() => { Object.assign(process.env, VAPID); send.mockReset(); });
afterAll(async () => {
  for (const k of Object.keys(VAPID)) delete process.env[k];
  const ids = [owner.id, quiet.id, crew.id];
  await db.emailMessage.deleteMany({ where: { businessId: bid, OR: [{ entityId: { in: ids } }, { to: { in: [owner.email, quiet.email, crew.email], mode: "insensitive" } }] } });
  await db.user.deleteMany({ where: { id: { in: ids } } }); // subscriptions go with them
});

describe("who gets a push", () => {
  it("an owner notice to an owner with notifications on queues a push with the same title and link", async () => {
    const props = { title: `Refund needed ${t}`, body: "A client paid for a void invoice.", path: "/invoices/abc" };
    await enqueue(db, { businessId: bid, template: "owner.notice", to: owner.email.toUpperCase(), priority: 2, dedupeKey: `push-test:${t}`, props });
    await enqueue(db, { businessId: bid, template: "owner.notice", to: owner.email, priority: 2, dedupeKey: `push-test:${t}`, props }); // a re-run: one push
    const [p, ...rest] = await pushes(owner.id);
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ template: "push.notice", subject: props.title, dedupeKey: `push-test:${t}:push`, priority: 2, to: owner.email });
    expect(await pushPayload(p)).toEqual({ title: props.title, body: props.body, url: "/invoices/abc", tag: undefined });
  });

  it("other owner alerts go too; sign-in links don't", async () => {
    await enqueue(db, { businessId: bid, template: "owner.photos_uploaded", to: owner.email, props: { requestId: "r1", number: 42 } });
    await enqueue(db, { businessId: bid, template: "owner.login", to: owner.email, priority: 1, props: { userId: owner.id, next: "/" } });
    const photos = (await pushes(owner.id)).filter((m) => m.subject === "Photos added to request #42");
    expect(photos.map((m) => m.props)).toEqual([{ title: "Photos added to request #42", body: "", path: "/requests/r1" }]);
    expect((await pushes(owner.id)).some((m) => (m.props as { path: string }).path.includes("auth"))).toBe(false);
    expect(await pushes(owner.id)).toHaveLength(2);
  });

  it("no push for an owner without a device, a client, a crew login, or with push not set up", async () => {
    const props = { title: "x", body: "y", path: "/" };
    await enqueue(db, { businessId: bid, template: "owner.notice", to: quiet.email, props });
    await enqueue(db, { businessId: bid, template: "owner.notice", to: crew.email, props });
    await enqueue(db, { businessId: bid, template: "owner.notice", to: owner.email, props, clientId: "some-client" }); // e.g. a referral thank-you
    for (const k of Object.keys(VAPID)) delete process.env[k];
    await enqueue(db, { businessId: bid, template: "owner.notice", to: owner.email, props });
    expect(await pushes(quiet.id)).toEqual([]);
    expect(await pushes(crew.id)).toEqual([]);
    expect(await pushes(owner.id)).toHaveLength(2); // the two from the tests above
  });

  it("the assigned person gets the assignment push, built from their day, with no prices", async () => {
    const date = todayLocal();
    await alertAssigned(db, bid, owner.id, [crew.id, owner.id], date); // the person making the change is skipped
    const [p, ...rest] = await pushes(crew.id);
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ template: "push.crew_assignment", props: { userId: crew.id, date } });
    expect((await pushes(owner.id)).filter((m) => m.template === "push.crew_assignment")).toEqual([]);
    const shown = await pushPayload(p);
    expect(shown).toMatchObject({ body: "Nothing is on it now.", url: `/run?date=${date}`, tag: `day:${date}` });
    expect(JSON.stringify(shown)).not.toMatch(/\$\d/);
  });
});

describe("sending", () => {
  it("delivers to every device, and drops the ones the push service says are gone", async () => {
    const extra = await sub(owner.id, "o2");
    const m = (await pushes(owner.id))[0];
    send.mockImplementation(async (s) => {
      if (s.endpoint === extra.endpoint) throw Object.assign(new Error("gone"), { statusCode: 410 });
      return { statusCode: 201, body: "", headers: {} };
    });
    await sendPush(m, 6);
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(send.mock.calls[0][1] as string)).toMatchObject({ title: `Refund needed ${t}`, url: "/invoices/abc" });
    expect(await db.pushSubscription.findUnique({ where: { id: extra.id } })).toBeNull();
    expect(await db.emailMessage.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({ status: "SENT", lastError: null });
  });

  it("retries when no device took it for a passing reason, and stops once every device is gone", async () => {
    const m = (await pushes(owner.id))[1];
    send.mockRejectedValue(Object.assign(new Error("busy"), { statusCode: 503 }));
    await sendPush(m, 6);
    const retry = await db.emailMessage.findUniqueOrThrow({ where: { id: m.id } });
    expect(retry.status).toBe("QUEUED");
    expect(retry.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    send.mockRejectedValue(Object.assign(new Error("not found"), { statusCode: 404 }));
    await sendPush(m, 6);
    expect(await db.pushSubscription.count({ where: { userId: owner.id } })).toBe(0);
    expect(await db.emailMessage.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({ status: "SUPPRESSED", lastError: "no devices" });
  });
});

describe("push endpoints", () => {
  it("only the browsers' push services, over https", () => {
    expect(pushEndpointOk("https://fcm.googleapis.com/fcm/send/abc")).toBe(true);
    expect(pushEndpointOk("https://updates.push.services.mozilla.com/wpush/v2/abc")).toBe(true);
    expect(pushEndpointOk("https://web.push.apple.com/abc")).toBe(true);
    expect(pushEndpointOk("https://wns2-bl2p.notify.windows.com/w/?token=abc")).toBe(true);
    expect(pushEndpointOk("http://fcm.googleapis.com/fcm/send/abc")).toBe(false);
    expect(pushEndpointOk("https://fcm.googleapis.com:8443/x")).toBe(false);
    expect(pushEndpointOk("https://evil.example/fcm.googleapis.com")).toBe(false);
    expect(pushEndpointOk("https://127.0.0.1/x")).toBe(false);
    expect(pushEndpointOk("not a url")).toBe(false);
  });
});
