// Job screen › Client messages: the same email again, or a texted link that opens it as a web page.
import { afterEach, describe, expect, it, vi } from "vitest";
import { addDays, todayLocal, toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { renderSms } from "@/server/email/sms-templates";
import { jobMessages, messagesFor, sendJobMessage, viewMessage } from "@/server/ops/job-messages";
import { transitionVisit } from "@/server/ops/visits";
import { childToken, mintToken, revokeTokens } from "@/server/tokens";
import { sendOne } from "@/server/email/outbox";
import { messageStands } from "@/server/status/visit";

const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const today = todayLocal();
async function setup(client: object = {}) {
  const t = tag();
  const biz = await db.business.create({ data: { slug: `jm-${t}`, name: "T" } }), businessId = biz.id;
  const owner = await db.user.create({ data: { businessId, email: `o-${t}@example.test`, name: "O" } });
  const c = await db.client.create({ data: { businessId, firstName: "Dana", lastName: "Fox", email: `dana-${t}@example.test`, phone: "403-555-0142", smsOptIn: true, source: "MANUAL", ...client } });
  const property = await db.property.create({ data: { businessId, clientId: c.id, formatted: `${t} Done Rd SW, Calgary`, normalized: t } });
  const job = await db.job.create({ data: { businessId, number: 1, clientId: c.id, propertyId: property.id, kind: "ONE_OFF", title: "Yard cleanup", billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT", lineItems: { create: { name: "Cleanup", unitPriceCents: 4500, totalCents: 4500, perVisit: true } } } });
  const visit = await db.visit.create({ data: { businessId, jobId: job.id, propertyId: property.id, scheduledDate: toDbDate(today) } });
  return { t, businessId, owner, c, job, visit, send: (kind: Parameters<typeof sendJobMessage>[1]["kind"], via: "EMAIL" | "SMS" = "EMAIL") => sendJobMessage(owner, { jobId: job.id, visitId: visit.id, kind, via }),
    mail: (template: string) => db.emailMessage.findMany({ where: { businessId, template } }) };
}
const linkOf = async (m: { props: unknown; businessId: string }) => /\/e\/([\w-]+)/.exec(await renderSms("sms.email_link", m.props, { businessId: m.businessId }))![1];
afterEach(() => vi.unstubAllEnvs());
const texting = () => { vi.stubEnv("TELNYX_API_KEY", "x"); vi.stubEnv("TELNYX_FROM", "+14035550100"); };

describe("which messages fit a visit", () => {
  const v = { state: "SCHEDULED", scheduledDate: toDbDate(today), snowEventId: null, skipReason: null, skippedAt: null };
  it("only what is true of it now", () => {
    expect(messagesFor(v, false)).toEqual(["visit.scheduled", "visit.reminder"]);
    expect(messagesFor({ ...v, scheduledDate: null }, false)).toEqual([]);
    expect(messagesFor({ ...v, scheduledDate: toDbDate(addDays(today, -1)) }, false)).toEqual([]);
    expect(messagesFor({ ...v, snowEventId: "s" }, true)).toEqual(["storm.heads_up"]);
    expect(messagesFor({ ...v, state: "EN_ROUTE" }, false)).toEqual(["visit.on_my_way"]);
    expect(messagesFor({ ...v, state: "COMPLETED" }, true)).toEqual(["visit.done"]);
    expect(messagesFor({ ...v, state: "SKIPPED", skipReason: "NO_ACCESS", skippedAt: new Date() }, false)).toEqual(["visit.skipped"]);
    expect(messagesFor({ ...v, state: "SKIPPED", skipReason: "NO_ACCESS", skippedAt: new Date(Date.now() - 3 * 864e5) }, false)).toEqual([]);
    expect(messagesFor({ ...v, state: "SKIPPED", skipReason: "OTHER", skippedAt: new Date() }, false)).toEqual([]);
  });
});

describe("sending one again", () => {
  it("emails once for a double click, and refuses one that doesn't fit", async () => {
    const s = await setup();
    await s.send("visit.scheduled"); await s.send("visit.scheduled");
    expect(await s.mail("visit.scheduled")).toMatchObject([{ to: s.c.email, entityId: s.visit.id }]);
    await s.send("visit.reminder"); // a different message isn't a double click
    expect(await s.mail("visit.reminder")).toHaveLength(1);
    await expect(s.send("visit.done")).rejects.toThrow("no longer fits");
    const other = await setup();
    await expect(sendJobMessage(other.owner, { jobId: s.job.id, visitId: s.visit.id, kind: "visit.scheduled", via: "EMAIL" })).rejects.toThrow("gone");
  });

  it("an “all done” still held for photos goes now instead of twice; once sent, a new one carries the invoice", async () => {
    const s = await setup();
    await transitionVisit(s.owner, s.visit.id, "COMPLETED");
    const [held] = await s.mail("visit.done");
    expect(+held.nextAttemptAt).toBeGreaterThan(Date.now());
    await s.send("visit.done");
    const now = await s.mail("visit.done");
    expect(now).toHaveLength(1);
    expect(+now[0].nextAttemptAt).toBeLessThanOrEqual(Date.now());
    expect(now[0].priority).toBe(3);
    await db.emailMessage.update({ where: { id: held.id }, data: { status: "SENDING" } });
    await s.send("visit.done"); // a second click while it goes out
    expect(await s.mail("visit.done")).toHaveLength(1);
    await db.activityEvent.updateMany({ where: { businessId: s.businessId, type: "message.resent" }, data: { at: new Date(Date.now() - 120_000) } });
    await db.emailMessage.update({ where: { id: held.id }, data: { status: "SENT", sentAt: new Date() } });
    await s.send("visit.done");
    const inv = await db.invoice.findFirstOrThrow({ where: { businessId: s.businessId } });
    expect((await s.mail("visit.done")).filter((m) => m.id !== held.id)).toMatchObject([{ status: "QUEUED", props: { visitId: s.visit.id, invoiceId: inv.id } }]);
  });

  it("the booking confirmation again, from what was booked, to the client's address now", async () => {
    const s = await setup();
    const r = await db.request.create({ data: { businessId: s.businessId, number: 1, clientId: s.c.id, source: "MANUAL", title: "Yard cleanup", services: ["Yard cleanup"] } });
    await db.job.update({ where: { id: s.job.id }, data: { requestId: r.id } });
    expect((await jobMessages(s.businessId, s.job.id)).map((m) => m.kind)).not.toContain("booking.confirmation");
    const props = { number: 77, name: "Dana Fox", email: "old@example.test", phone: "", address: "1 Rd", access: "", notes: "", plan: "", payment: "Cash", services: ["Yard cleanup"], serviceLines: ["Yard cleanup"], when: "soon", estimate: "", site: "https://x.test", phone_: "403", helpEmail: "h@x.test", etransferEmail: "p@x.test" };
    await db.emailMessage.create({ data: { businessId: s.businessId, template: "booking.confirmation", to: "old@example.test", subject: "x", props, status: "SENT", entityType: "Request", entityId: r.id } });
    await s.send("booking.confirmation");
    expect(await db.emailMessage.findMany({ where: { businessId: s.businessId, template: "booking.confirmation", status: "QUEUED" } })).toMatchObject([{ to: s.c.email, props: { number: 77 } }]);
    texting();
    await s.send("booking.confirmation", "SMS");
    expect(await viewMessage(await linkOf((await s.mail("sms.email_link"))[0]))).toContain("77");
  });
});

describe("the link by text", () => {
  it("opens the same email, hands out the same links each view, and dies when revoked", async () => {
    texting();
    const s = await setup({ email: "" }); // no email address needed
    await transitionVisit(s.owner, s.visit.id, "COMPLETED");
    // While the automatic "all done" text is waiting, Text link sends that one now instead of a second text.
    await s.send("visit.done", "SMS");
    expect(await s.mail("sms.email_link")).toEqual([]);
    expect((await s.mail("sms.visit_done"))[0].nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now());
    await db.emailMessage.updateMany({ where: { businessId: s.businessId, template: "sms.visit_done" }, data: { status: "SENT" } });
    await db.activityEvent.deleteMany({ where: { businessId: s.businessId, type: "message.resent" } }); // past the double-tap minute
    await s.send("visit.done", "SMS");
    const [m] = await s.mail("sms.email_link");
    expect(m).toMatchObject({ to: "+14035550142", status: "QUEUED" });
    vi.stubEnv("MEDIA_SIGNING_SECRET", "test-secret-test-secret-test-secret");
    const raw = await linkOf(m), html = await viewMessage(raw);
    expect(html).toContain("Dana");
    expect(html).toContain("$45");
    const report = /\/v\/[\w-]+/.exec(html!)![0];
    expect(await viewMessage(raw)).toContain(report);
    const where = { businessId: s.businessId, purpose: "MESSAGE_VIEW" as const };
    expect(await db.linkToken.count({ where: { businessId: s.businessId, parentId: (await db.linkToken.findFirstOrThrow({ where })).id } })).toBe(2); // the report and the invoice, once each
    await transitionVisit(s.owner, s.visit.id, "SCHEDULED").catch(() => db.visit.update({ where: { id: s.visit.id }, data: { state: "SCHEDULED" } }));
    expect(await viewMessage(raw)).toBeNull(); // reopened: it isn't done
    await db.visit.update({ where: { id: s.visit.id }, data: { state: "COMPLETED" } });
    expect(await viewMessage(raw)).not.toBeNull();
    await revokeTokens(db, where);
    expect(await viewMessage(raw)).toBeNull();
    expect(await renderSms("sms.email_link", m.props, { businessId: s.businessId })).toMatch(/all done\. \$45 to pay: .* Photos and details: /);
  });

  it("“all done” goes right away when the after photos are already in, and waits for them otherwise", async () => {
    const when = (s: Awaited<ReturnType<typeof setup>>) => db.emailMessage.findMany({ where: { businessId: s.businessId, template: { in: ["visit.done", "sms.visit_done"] } }, select: { nextAttemptAt: true } });
    const photo = await setup();
    await db.attachment.create({ data: { businessId: photo.businessId, kind: "AFTER", storageKey: "k", contentType: "image/webp", bytes: 1, sha256: "x", uploadedByType: "USER", visitId: photo.visit.id } });
    await transitionVisit(photo.owner, photo.visit.id, "COMPLETED");
    const now = await when(photo);
    expect(now.length).toBeGreaterThan(0);
    for (const m of now) expect(+m.nextAttemptAt).toBeLessThanOrEqual(Date.now());
    const none = await setup();
    await transitionVisit(none.owner, none.visit.id, "COMPLETED");
    for (const m of await when(none)) expect(+m.nextAttemptAt).toBeGreaterThan(Date.now() + 4 * 60_000);
  });

  it("the automatic “all done” text opens the email itself for a client with no email, the photo report otherwise", async () => {
    vi.stubEnv("MEDIA_SIGNING_SECRET", "test-secret-test-secret-test-secret");
    const none = await setup({ email: "" });
    await transitionVisit(none.owner, none.visit.id, "COMPLETED");
    const text = await renderSms("sms.visit_done", { visitId: none.visit.id }, { businessId: none.businessId });
    const html = await viewMessage(/\/e\/([\w-]+)/.exec(text)![1]);
    expect(html).toContain("$45"); // the receipt, not just the photos
    // What's owing and how to pay, in the text itself; nothing once it's paid.
    const inv = await db.invoice.findFirstOrThrow({ where: { businessId: none.businessId, status: "AWAITING_PAYMENT" } }); // Done issued it
    vi.stubEnv("ETRANSFER_EMAIL", "pay@example.test");
    expect(await renderSms("sms.visit_done", { visitId: none.visit.id }, { businessId: none.businessId })).toContain(`$45 to pay: e-Transfer to pay@example.test with ${inv.etransferRef} in the message, or cash to the crew.`);
    await db.invoice.update({ where: { id: inv.id }, data: { status: "PAID", amountPaidCents: inv.totalCents } });
    expect(await renderSms("sms.visit_done", { visitId: none.visit.id }, { businessId: none.businessId })).not.toContain("to pay");
    const emailed = await setup();
    expect(await renderSms("sms.visit_done", { visitId: emailed.visit.id }, { businessId: emailed.businessId })).toMatch(/\/v\/[\w-]+/);
  });

  it("another kind of link doesn't open it, and nobody is texted who hasn't agreed", async () => {
    const s = await setup({ smsOptIn: false });
    expect(await viewMessage(await mintToken(db, s.businessId, "VISIT_REPORT", { visitId: s.visit.id }))).toBeNull();
    vi.stubEnv("TELNYX_API_KEY", ""); // whatever .env has
    await expect(s.send("visit.scheduled", "SMS")).rejects.toThrow("Texting isn't set up");
    texting();
    await expect(s.send("visit.scheduled", "SMS")).rejects.toThrow("hasn't agreed to texts");
    expect(await db.activityEvent.count({ where: { businessId: s.businessId, type: "message.resent" } })).toBe(0);
  });
});

describe("what changes in between", () => {
  it("two clicks at once send one", async () => {
    const s = await setup();
    await Promise.all([s.send("visit.scheduled"), s.send("visit.scheduled"), s.send("visit.scheduled")]);
    expect(await s.mail("visit.scheduled")).toHaveLength(1);
  });

  it("reopening takes back what was sent by hand and hasn't gone, without emailing an invoice they already have", async () => {
    texting();
    const s = await setup();
    await transitionVisit(s.owner, s.visit.id, "EN_ROUTE");
    await s.send("visit.on_my_way", "SMS");
    const omw = (await s.mail("sms.email_link"))[0];
    await transitionVisit(s.owner, s.visit.id, "SCHEDULED");
    expect(await s.mail("sms.email_link")).toHaveLength(0);
    await db.emailMessage.create({ data: { ...omw, cc: [], props: omw.props as object, status: "SENDING" } }); // it was being tried at that moment
    await sendOne(omw);
    expect((await s.mail("sms.email_link"))[0]).toMatchObject({ status: "SUPPRESSED" });

    await transitionVisit(s.owner, s.visit.id, "COMPLETED");
    await db.emailMessage.updateMany({ where: { businessId: s.businessId, template: "visit.done" }, data: { status: "SENT", sentAt: new Date() } });
    await s.send("visit.done");
    expect(await s.mail("visit.done")).toHaveLength(2);
    await db.visitCharge.updateMany({ where: { visitId: s.visit.id }, data: { invoiceLineItemId: null } });
    await transitionVisit(s.owner, s.visit.id, "SCHEDULED");
    expect(await s.mail("visit.done")).toMatchObject([{ status: "SENT" }]);
    expect(await s.mail("invoice.sent")).toHaveLength(0);
  });

  it("an on-our-way link outlives the arrival, not a reopen", () => {
    const v = { skipReason: null, scheduledDate: toDbDate(today) };
    expect(["EN_ROUTE", "IN_PROGRESS", "COMPLETED", "SCHEDULED", "SKIPPED", "CANCELLED"].map((state) => messageStands("visit.on_my_way", { ...v, state }))).toEqual([true, true, true, false, false, false]);
  });

  it("a link inside the page that ran out before the page did is replaced once, not on every view", async () => {
    vi.stubEnv("MEDIA_SIGNING_SECRET", "test-secret-test-secret-test-secret");
    const s = await setup();
    await mintToken(db, s.businessId, "MESSAGE_VIEW", { visitId: s.visit.id });
    const parent = await db.linkToken.findFirstOrThrow({ where: { businessId: s.businessId } }), later = new Date(Date.now() + 20 * 864e5);
    const get = (now?: Date) => childToken(db, parent, "VISIT_CONFIRM", { visitId: s.visit.id }, now);
    const first = await get(), second = await get(later);
    expect(second).not.toBe(first);
    expect(await get(later)).toBe(second);
    expect(await db.linkToken.count({ where: { parentId: parent.id } })).toBe(2);
  });
});
