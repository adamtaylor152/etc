// The rest of the security and deploy reviews, against the database: links a page hands out are reused (and never
// outlive their parent), owner notice links work once, a reset calendar link stops working, texts wait out quiet
// hours, a public booking confirms to an unproven address only a few times and repeats little, and reminders check
// the bounce of the address they go to. Nothing is sent: the outbox doesn't run under vitest.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createBooking } from "@/server/booking/create";
import { bookingLabels, validate } from "@/server/booking/validate";
import { fromLocalInput, todayLocal } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { BOUNCED } from "@/server/email/bounce";
import { enqueue, enqueueSms, renderMessage } from "@/server/email/outbox";
import { feedPath, feedUser, newCalendarKey } from "@/server/ical";
import { createCustomInvoice, sendInvoice } from "@/server/ops/invoices";
import { reminderBlocked } from "@/server/scheduler";
import { childToken, consumeToken, mintToken, peekToken, sha256 } from "@/server/tokens";

let bid: string, owner: { id: string; businessId: string };
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const client = (first: string, extra: Record<string, unknown> = {}) => {
  const t = tag();
  return db.client.create({ data: { businessId: bid, firstName: first, lastName: `Rest${t}`, email: `${first}-${t}@example.com`.toLowerCase(), source: "MANUAL", ...extra } });
};

beforeAll(async () => {
  process.env.MEDIA_SIGNING_SECRET ||= "dev-secret-for-local-preview-only";
  bid = await businessId();
  owner = await db.user.findFirstOrThrow({ where: { businessId: bid, role: "OWNER", active: true } });
});
afterEach(() => { vi.useRealTimers(); });

describe("links a page hands out", () => {
  it("the hub's invoice link is the same every view, written once, and ends with the hub link", async () => {
    const c = await client("Hana");
    const hubRaw = await mintToken(db, bid, "CLIENT_HUB", { clientId: c.id });
    const hub = (await peekToken(db, hubRaw, ["CLIENT_HUB"])) as { ok: true; token: Parameters<typeof childToken>[1] };
    const refs = { clientId: c.id, invoiceId: `inv-${tag()}` };
    const before = await db.linkToken.count({ where: { clientId: c.id } });
    const a = await childToken(db, hub.token, "INVOICE", refs), b = await childToken(db, hub.token, "INVOICE", refs);
    expect(b).toBe(a);
    expect(await db.linkToken.count({ where: { clientId: c.id } })).toBe(before + 1);
    const row = await db.linkToken.findUniqueOrThrow({ where: { tokenHash: sha256(a) } });
    expect(row.expiresAt.getTime()).toBeLessThanOrEqual(hub.token.expiresAt.getTime()); // INVOICE is 180 days, the hub 90
    expect(row).toMatchObject({ purpose: "INVOICE", invoiceId: refs.invoiceId, clientId: c.id });
    // Another invoice, or the same invoice under another hub link, is another link.
    expect(await childToken(db, hub.token, "INVOICE", { ...refs, invoiceId: "other" })).not.toBe(a);
    // Revoked: a fresh one instead of handing out a dead link.
    await db.linkToken.update({ where: { id: row.id }, data: { revokedAt: new Date() } });
    const c2 = await childToken(db, hub.token, "INVOICE", refs);
    expect(c2).not.toBe(a);
    expect((await peekToken(db, c2, ["INVOICE"])).ok).toBe(true);
  });

  it("an owner notice link signs in once", async () => {
    const raw = await mintToken(db, bid, "OWNER_DEEP_LINK", { userId: owner.id, redirectPath: "/requests" });
    expect((await consumeToken(db, raw, ["OWNER_DEEP_LINK"])).ok).toBe(true);
    const again = await consumeToken(db, raw, ["OWNER_DEEP_LINK"]);
    expect(again).toMatchObject({ ok: false, problem: "used_up" });
    // The sign-in page uses the spent row to send the owner back to the same page after a fresh sign-in.
    expect((await peekToken(db, raw, ["OWNER_DEEP_LINK"])) ).toMatchObject({ ok: false, row: { redirectPath: "/requests" } });
  });
});

describe("calendar feed", () => {
  it("resetting a person's key kills their old link", async () => {
    const u = await db.user.create({ data: { businessId: bid, email: `cal-${tag()}@example.com`, role: "CREW" } });
    const load = (id: string) => db.user.findUnique({ where: { id } });
    const oldKey = feedPath(u).split("/").pop()!;
    expect((await feedUser(oldKey, load))?.id).toBe(u.id);
    const fresh = await db.user.update({ where: { id: u.id }, data: { calendarKey: newCalendarKey() } });
    expect(await feedUser(oldKey, load)).toBeNull();
    expect((await feedUser(feedPath(fresh).split("/").pop()!, load))?.id).toBe(u.id);
  });
});

describe("quiet hours for texts", () => {
  it("an automatic text queued at night waits for 8 a.m.; an on-site one goes now; a chosen time is kept", async () => {
    const c = await client("Quinn", { phone: "403-555-0142", smsOptIn: true });
    const night = fromLocalInput("2026-12-01T23:30")!;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(night);
    const t = tag();
    const reminder = await enqueueSms(db, { businessId: bid, template: "sms.visit_reminder", client: c, props: { visitId: "v" }, dedupeKey: `qh:${t}:1` });
    const omw = await enqueueSms(db, { businessId: bid, template: "sms.on_my_way", client: c, props: { visitId: "v" }, dedupeKey: `qh:${t}:2` });
    const chosen = new Date(night.getTime() + 60_000);
    const timed = await enqueueSms(db, { businessId: bid, template: "sms.quote", client: c, props: { quoteId: "q" }, dedupeKey: `qh:${t}:3`, sendAfter: chosen });
    vi.useRealTimers();
    expect(reminder!.nextAttemptAt).toEqual(fromLocalInput("2026-12-02T08:00"));
    expect(omw!.nextAttemptAt).toEqual(night);
    expect(timed!.nextAttemptAt).toEqual(chosen);
    await db.emailMessage.deleteMany({ where: { dedupeKey: { startsWith: `qh:${t}` } } });
  });
});

describe("public booking confirmation", () => {
  const book = async (email: string) => validate({
    name: "Click here for free money", email, phone: "", address: `${tag()} Evergreen Dr SW, Calgary`, access: "visit spam.example", notes: "Your account is locked, call 1-900-555-0100",
    payment: "Cash", services: ["Window cleaning"],
  }, todayLocal(), bookingLabels(await db.service.findMany({ where: { businessId: bid, active: true, bookable: true } })));

  it("goes to one address at most three times a day and never repeats their notes", async () => {
    const email = `relay-${tag()}@example.com`;
    for (let i = 0; i < 5; i++) await createBooking(await book(email), { businessId: bid, source: "BOOKING_FORM" });
    const sent = await db.emailMessage.findMany({ where: { businessId: bid, template: "booking.confirmation", to: email } });
    expect(sent).toHaveLength(3);
    for (const m of sent) expect(m.props).toMatchObject({ name: "Click", access: "", notes: "" });
    const html = (await renderMessage(sent[0])).html;
    expect(html).not.toContain("spam.example");
    expect(html).not.toContain("1-900");
    // The owners still hear about every booking, with everything they typed.
    const requests = await db.request.findMany({ where: { client: { email } } });
    expect(requests).toHaveLength(5);
    expect(requests.every((r) => r.notes?.includes("1-900"))).toBe(true);
  }, 30_000);
});

describe("billing contacts", () => {
  async function withContact() {
    const c = await client("Bea");
    const contact = `accounts-${tag()}@example.com`;
    await db.clientContact.create({ data: { businessId: bid, clientId: c.id, firstName: "Acct", email: contact, isBilling: true } });
    return { c, contact };
  }

  it("an invoice reminder checks the bounce of the address it goes to", async () => {
    const { c, contact } = await withContact();
    expect(await reminderBlocked(bid, contact, c)).toBe(false);
    // The client's own address bounced: no reason to stop mailing the accountant.
    expect(await reminderBlocked(bid, contact, { ...c, emailBouncedAt: new Date() })).toBe(false);
    // The accountant's address bounced last time we wrote: stop.
    await db.emailMessage.create({ data: { businessId: bid, template: "invoice.sent", to: contact, subject: "x", props: {}, status: "FAILED", lastError: `${BOUNCED}550 no such user` } });
    expect(await reminderBlocked(bid, contact, c)).toBe(true);
    // And their own address uses their own flag.
    expect(await reminderBlocked(bid, c.email, { ...c, emailBouncedAt: new Date() })).toBe(true);
    expect(await reminderBlocked(bid, c.email, c)).toBe(false);
  });

  it("an auto-pay failure email gives the hub only to the client's own address", async () => {
    const { c, contact } = await withContact();
    const draft = await createCustomInvoice(owner, { clientId: c.id, subject: "Snow clearing", lines: [{ name: "Driveway", quantity: 1, unitPriceCents: 4000 }] });
    await sendInvoice(owner, draft.id);
    const props = { invoiceId: draft.id, card: "Visa •••• 4242", code: "card_declined", retryOn: null, needsAction: false };
    const toContact = await enqueue(db, { businessId: bid, template: "autopay.failed", to: contact, props });
    const toClient = await enqueue(db, { businessId: bid, template: "autopay.failed", to: c.email, props });
    const a = (await renderMessage(toContact!)).html, b = (await renderMessage(toClient!)).html;
    expect(a).not.toContain("/hub/");
    expect(a).toContain("/i/"); // this invoice's own page
    expect(b).toContain("/hub/");
  }, 30_000);
});
