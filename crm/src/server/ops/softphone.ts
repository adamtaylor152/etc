// The browser phone: screen pops, answering and calling out, hold with our own music, and transfers. What Telnyx does with
// each step was tried against a real account (see docs/softphone.md):
//  - An incoming call is a TeXML <Dial> that rings the office phone and every browser that's ready, together.
//  - The browser only ever answers. Its login can't dial; the server places calls, so nobody can dial out around us.
//  - Holding or transferring moves both sides into a Telnyx conference, where the customer's side can be put on hold with
//    our audio while the rest talk. `want*` columns say what was asked; advance() does whatever is still outstanding, when
//    it's asked and again on each Telnyx event, so it doesn't matter which comes first.
import { randomUUID } from "node:crypto";
import type { LiveCall, Prisma, User } from "@/generated/prisma/client";
import { dateOnly, dayWord, todayLocal, toDbDate } from "../dates";
import { db } from "../db";
import { kickOutbox } from "../email/outbox";
import { env } from "../env";
import { limited } from "../http";
import { signedMediaPath } from "../media";
import { money } from "../money";
import { pushNotice } from "../push";
import { prettyPhone } from "@/components/phone";
import { clientName } from "../queries";
import { getSettings } from "../settings";
import { smsFrom, toE164 } from "../sms";
import { TransitionError } from "../status/visit";
import { followUpMissed } from "./calls";
import { clientByPhone } from "./texts";
import { assistant, doc, esc, ringSeconds, voiceEnabled } from "./voice";

/** On once the Telnyx browser-calling connection and the phone-line TeXML app are both set. */
export const softphoneEnabled = () => !!(process.env.TELNYX_API_KEY && process.env.TELNYX_PUBLIC_KEY && process.env.TELNYX_FROM && process.env.TELNYX_SOFTPHONE_CONNECTION_ID && process.env.TELNYX_TEXML_APP_ID);

const SEEN_MS = 45_000; // a ready browser says so every few seconds; quiet for this long = closed
const LIVE_MS = 4 * 3_600_000; // no real call is still going after this
const RING_MS = 2 * 60_000;
const DAY = 86_400_000;

// ---------- Telnyx ----------
async function telnyx(path: string, method = "POST", body?: object | URLSearchParams) {
  const form = body instanceof URLSearchParams;
  const res = await fetch(`https://api.telnyx.com/v2${path}`, {
    method, headers: { Authorization: `Bearer ${process.env.TELNYX_API_KEY}`, "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json" },
    body: form ? body : body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Telnyx ${method} ${path.replace(/v3:[\w-]+/g, "v3:…")} ${res.status}: ${text.slice(0, 300)}`);
  try { return JSON.parse(text) as Record<string, unknown>; } catch { return { text }; }
}
let account = "";
type Form = Record<string, string | number | boolean>;
async function texmlApi(path: string, body?: Form, method = "POST") {
  account ||= String(((await telnyx("/whoami", "GET")).data as { organization_id?: string })?.organization_id ?? "");
  return telnyx(`/texml/Accounts/${account}${path}`, method, body && new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])));
}
/** Runs a Telnyx step for someone clicking a button: a failure is a message, not a crash. */
async function step<T>(f: () => Promise<T>): Promise<T> {
  try { return await f(); } catch (e) {
    if (e instanceof TransitionError) throw e;
    console.error("softphone", e);
    throw new TransitionError("The phone service didn’t answer. Try again.");
  }
}
const updateCall = (sid: string, body: Form) => texmlApi(`/Calls/${encodeURIComponent(sid)}`, body);
const endLeg = (sid: string | null) => sid ? updateCall(sid, { Status: "completed" }).catch((e) => console.error("end leg", e)) : undefined;
const participant = (c: LiveCall, label: string, body?: Form, method = "POST") => texmlApi(`/Conferences/${encodeURIComponent(c.roomSid!)}/Participants/${label}`, body, method);

const room = (c: Pick<LiveCall, "id">) => `call-${c.id}`;
const sipOf = (p: { sipUsername: string }) => `sip:${p.sipUsername}@sip.telnyx.com`;
/** Where Telnyx tells us what happened (signed, so the query can be trusted). */
export const eventUrl = (callId: string, k: string, phone = "") => `${env.appUrl}/api/telnyx/voice/event?call=${callId}&k=${k}${phone ? `&phone=${phone}` : ""}`;
const RINGBACK = () => `${env.appUrl}/ringback.mp3`;

/** Our hold music (Settings › Phone), as a link Telnyx can fetch; null = Telnyx's own. The same all month, so Telnyx caches it. */
export async function holdUrl(businessId: string) {
  const id = (await getSettings(db, businessId)).holdMusicId;
  return id ? env.appUrl + signedMediaPath(id, "hold", 60, Math.floor(Date.now() / (30 * DAY)) * 30 * DAY) : null;
}

/** TeXML that puts one side of a call in its room. Pure, unit-tested. */
export function roomDoc(c: Pick<LiveCall, "id">, label: "customer" | "agent", hold: string | null) {
  return doc(`<Dial action="${esc(eventUrl(c.id, "end"))}" method="POST"><Conference beep="false" participantLabel="${label}" endConferenceOnExit="true"${hold ? ` waitUrl="${esc(hold)}" waitMethod="GET"` : ""} statusCallback="${esc(eventUrl(c.id, "room"))}" statusCallbackEvent="start end join leave">${room(c)}</Conference></Dial>`);
}

/** The incoming call: ring the office phone and the ready browsers together. Pure, unit-tested. */
export function ringAll(o: { callId: string; cell: string | null; phones: { id: string; sipUsername: string }[]; seconds: number; name?: string | null }) {
  const name = o.name?.replace(/[^A-Za-z0-9 \-_~!.+]/g, "").slice(0, 60);
  const number = o.cell ? `<Number statusCallback="${esc(eventUrl(o.callId, "cell"))}" statusCallbackEvent="answered">${esc(o.cell)}</Number>` : "";
  const sips = o.phones.map((p) => `<Sip statusCallback="${esc(eventUrl(o.callId, "leg", p.id))}" statusCallbackEvent="answered">${esc(`${sipOf(p)}?X-Etc-Call=${o.callId}`)}</Sip>`).join("");
  return doc(`<Dial timeout="${o.seconds}" action="${esc(`${env.appUrl}/api/telnyx/voice/after?call=${o.callId}`)}" method="POST"${name ? ` fromDisplayName="${esc(name)}"` : ""}>${number}${sips}</Dial>`);
}

/** Nobody could take it: the assistant if it's on, else say so and hang up (the missed-call text and task follow). */
export const noAnswerDoc = (assistantId = process.env.TELNYX_ASSISTANT_ID) =>
  assistantId ? assistant(assistantId) : doc("<Say>Sorry, we can't get to the phone right now. We'll call you back as soon as we can.</Say><Hangup/>");

// ---------- browsers ----------
const DEVICE = /^[\w-]{8,64}$/;

/** A login for this browser (made once, then reused) and a token for it, good for a day. */
export async function softphoneToken(user: Pick<User, "id" | "businessId">, device: unknown) {
  if (!softphoneEnabled()) throw new TransitionError("The browser phone isn’t set up.");
  if (typeof device !== "string" || !DEVICE.test(device)) throw new TransitionError("This browser can’t be used as a phone.");
  if (await limited(`softphone:${user.id}`, 30, 3_600_000)) throw new TransitionError("Too many tries. Wait a few minutes.");
  return step(async () => {
    let p = await db.softphone.findUnique({ where: { userId_device: { userId: user.id, device } } }), fresh = false;
    if (!p) {
      const made = (await telnyx("/telephony_credentials", "POST", { connection_id: process.env.TELNYX_SOFTPHONE_CONNECTION_ID, name: `etc ${user.id}` })).data as { id: string; sip_username: string };
      p = await db.softphone.upsert({ where: { userId_device: { userId: user.id, device } }, create: { businessId: user.businessId, userId: user.id, device, credentialId: made.id, sipUsername: made.sip_username }, update: {} });
      if (p.credentialId !== made.id) await telnyx(`/telephony_credentials/${made.id}`, "DELETE").catch(() => {}); // two tabs at once: the other one's login is used
      else fresh = true;
    }
    if (fresh) await new Promise((r) => setTimeout(r, 4000)); // Telnyx: a new login takes a few seconds to work
    const t = await telnyx(`/telephony_credentials/${p.credentialId}/token`);
    return { token: String(t.text ?? t), phone: p.id };
  });
}

/** Browsers that can take a call now: ready, open, an active person, not already on a call. */
async function readyPhones(businessId: string, now = new Date()) {
  const busy = await db.liveCall.findMany({ where: { ...live(businessId, now), state: "ACTIVE", userId: { not: null } }, select: { userId: true } });
  return db.softphone.findMany({
    where: { businessId, ready: true, seenAt: { gte: new Date(now.getTime() - SEEN_MS) }, user: { active: true }, userId: { notIn: busy.map((b) => b.userId!) } },
    include: { user: { select: { id: true, name: true, email: true } } }, orderBy: { seenAt: "desc" },
  });
}

/** Daily: drop the Telnyx login of anyone who left, and of browsers not used for a month; old call rows too. */
export async function sweepSoftphones(now = new Date()) {
  if (!softphoneEnabled()) return 0;
  await db.liveCall.deleteMany({ where: { startedAt: { lt: new Date(now.getTime() - 2 * DAY) } } });
  const gone = await db.softphone.findMany({ where: { OR: [{ user: { active: false } }, { seenAt: { lt: new Date(now.getTime() - 30 * DAY) } }] } });
  for (const p of gone) {
    try { await telnyx(`/telephony_credentials/${p.credentialId}`, "DELETE"); } catch (e) { if (!/ 404:/.test(String(e))) throw e; }
    await db.softphone.delete({ where: { id: p.id } });
  }
  return gone.length;
}

// ---------- the screen pop ----------
const live = (businessId: string, now = new Date()): Prisma.LiveCallWhereInput => ({
  businessId, state: { in: ["RINGING", "ACTIVE"] }, startedAt: { gte: new Date(now.getTime() - LIVE_MS) },
  OR: [{ state: { not: "RINGING" } }, { startedAt: { gte: new Date(now.getTime() - RING_MS) } }, { direction: "OUT" }],
});

/** Who it is. Crew get the name, address and next visit; never money, and no way into the client's file. */
async function card(businessId: string, c: Pick<LiveCall, "clientId" | "number">, owner: boolean) {
  const base = { name: prettyPhone(c.number), number: prettyPhone(c.number) };
  const client = c.clientId ? await db.client.findFirst({ where: { id: c.clientId, businessId } }) : null;
  if (!client) return { ...base, known: false };
  const [prop, next, redo, owing] = await Promise.all([
    db.property.findFirst({ where: { clientId: client.id }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }], select: { formatted: true } }),
    db.visit.findFirst({ where: { job: { clientId: client.id }, state: { in: ["SCHEDULED", "EN_ROUTE"] }, scheduledDate: { gte: toDbDate(todayLocal()) } }, orderBy: { scheduledDate: "asc" }, include: { job: { select: { title: true } } } }),
    db.visit.count({ where: { job: { clientId: client.id }, isRedo: true, state: { notIn: ["COMPLETED", "CANCELLED"] } } }),
    owner ? db.invoice.findMany({ where: { clientId: client.id, status: "AWAITING_PAYMENT" }, select: { totalCents: true, amountPaidCents: true } }) : [],
  ]);
  const cents = owing.reduce((s, i) => s + i.totalCents - i.amountPaidCents, 0);
  return {
    ...base, known: true, name: clientName(client), address: prop?.formatted.replace(/, Calgary.*$/, "") ?? null,
    next: next ? `${next.isRedo ? "Redo" : next.job.title}, ${dayWord(dateOnly(next.scheduledDate)!)}` : null, redo: redo > 0,
    ...(owner ? { href: `/clients/${client.id}`, owing: cents > 0 ? money(cents) : null } : {}),
  };
}

/**
 * What the phone in the corner shows: calls going on, who a call can be sent to. Also this browser's "I'm here".
 * Owners see every call; crew see one ringing on a browser of theirs that's ready, and their own.
 */
export async function phoneState(user: Pick<User, "id" | "businessId" | "role">, o: { device?: unknown; ready?: unknown }, now = new Date()) {
  if (!softphoneEnabled()) return { enabled: false as const };
  const owner = user.role === "OWNER";
  const me = typeof o.device === "string" && DEVICE.test(o.device) ? await db.softphone.findUnique({ where: { userId_device: { userId: user.id, device: o.device } } }) : null;
  if (me) await db.softphone.update({ where: { id: me.id }, data: { ready: o.ready === true, seenAt: now } });
  const calls = await db.liveCall.findMany({ where: { AND: [live(user.businessId, now), owner ? {} : { OR: [{ userId: user.id }, ...(me ? [{ targetPhone: me.id }] : []), ...(me && o.ready === true ? [{ state: "RINGING", direction: "IN" as const }] : [])] }] }, orderBy: { startedAt: "desc" }, take: 5 });
  const people = calls.some((c) => c.userId === user.id) ? (await readyPhones(user.businessId, now)).filter((p) => p.userId !== user.id) : [];
  const names = new Map((await db.user.findMany({ where: { businessId: user.businessId }, select: { id: true, name: true, email: true } })).map((u) => [u.id, u.name || u.email.split("@")[0]]));
  return {
    enabled: true as const, phone: me?.id ?? null,
    people: [...new Map(people.map((p) => [p.userId, { id: p.userId, name: p.user.name || p.user.email.split("@")[0] }])).values()],
    office: !!toE164(process.env.VOICE_FORWARD_TO),
    calls: await Promise.all(calls.map(async (c) => ({
      id: c.id, direction: c.direction, state: c.state, mine: c.userId === user.id, here: !!me && c.softphoneId === me.id, offered: !!me && c.targetPhone === me.id,
      by: c.elsewhere ? "the office phone" : c.userId && c.userId !== user.id ? names.get(c.userId) ?? "someone" : null,
      onHold: c.wantHold, target: c.targetTo ? { name: c.targetName ?? "", in: c.targetIn } : null, leaving: c.leaving,
      since: (c.answeredAt ?? c.startedAt).toISOString(), card: await card(user.businessId, c, owner),
    }))),
  };
}

// ---------- incoming ----------
/** Telnyx's "there's a call" for our number: note it, pop it, and say who rings. */
export async function incoming(businessId: string, form: URLSearchParams) {
  const sid = form.get("CallSid") ?? "", from = toE164(form.get("From")) ?? form.get("From") ?? "";
  const client = from ? await clientByPhone(businessId, from) : null, cell = toE164(process.env.VOICE_FORWARD_TO);
  const c = await db.liveCall.upsert({ where: { customerSid: sid }, create: { businessId, clientId: client?.id, direction: "IN", number: from, state: "RINGING", customerSid: sid }, update: {} });
  const phones = softphoneEnabled() ? (await readyPhones(businessId)).slice(0, 8) : [];
  // Never hold up the call for the notices.
  void popNotices(businessId, c, client ? clientName(client) : null).catch((e) => console.error("call notice", e));
  if (!cell && !phones.length) return { call: c, rings: false, xml: noAnswerDoc() };
  return { call: c, rings: true, xml: ringAll({ callId: c.id, cell, phones, seconds: ringSeconds(), name: client ? clientName(client) : null }) };
}
async function popNotices(businessId: string, c: LiveCall, name: string | null) {
  if (!(await getSettings(db, businessId)).callAlerts) return;
  const owners = await db.user.findMany({ where: { businessId, role: "OWNER", active: true }, select: { id: true, email: true } });
  for (const user of owners) await pushNotice(db, { businessId, user, title: `Call from ${name ?? prettyPhone(c.number)}`, body: name ? prettyPhone(c.number) : "Not a client we know", path: c.clientId ? `/clients/${c.clientId}` : "/messages", dedupeKey: `call:${c.id}:${user.id}` });
  kickOutbox();
}

/** One call, only while it's going on. */
const going = (id: string) => db.liveCall.findFirst({ where: { id, state: { in: ["RINGING", "ACTIVE", "TRANSFERRED"] } } });

/** The call ended: log it (once; the phone-line callback may have already) and close the row. */
export async function finish(id: string) {
  const c = await db.liveCall.findUnique({ where: { id } });
  if (!c) return;
  const closed = await db.liveCall.updateMany({ where: { id, state: { not: "ENDED" } }, data: { state: "ENDED", endedAt: new Date() } });
  if (!closed.count || !c.customerSid) return;
  const answered = !!c.answeredAt, ours = smsFrom();
  const data = {
    businessId: c.businessId, clientId: c.clientId, providerId: c.customerSid, direction: c.direction, from: c.direction === "IN" ? c.number : ours, to: c.direction === "IN" ? ours : c.number,
    status: answered ? "answered" : c.direction === "IN" ? "missed" : "no_answer", startedAt: c.startedAt, durationSec: answered ? Math.max(1, Math.round((Date.now() - c.answeredAt!.getTime()) / 1000)) : null, loggedById: c.userId,
  };
  await db.callLog.upsert({ where: { providerId: c.customerSid }, create: data, update: {} });
}

// ---------- doing what was asked ----------
/** Do one thing once: whoever turns the column is the one who does it, and a failure turns it back. */
async function once(id: string, where: Prisma.LiveCallWhereInput, data: Prisma.LiveCallUncheckedUpdateManyInput, undo: Prisma.LiveCallUncheckedUpdateManyInput, act: () => Promise<unknown>) {
  if (!(await db.liveCall.updateMany({ where: { ...where, id }, data })).count) return false;
  try { await act(); } catch (e) { await db.liveCall.updateMany({ where: { id }, data: undo }); throw e; }
  return true;
}

/** Put both sides in the room (the first hold or transfer of an incoming call). Telnyx's "joined" events carry on from there. */
async function toRoom(c: LiveCall) {
  if (c.roomSid || !c.customerSid || !c.agentSid) return;
  const hold = await holdUrl(c.businessId);
  await once(c.id, { moving: false }, { moving: true }, { moving: false }, async () => {
    await updateCall(c.agentSid!, { Texml: roomDoc(c, "agent", hold) }); // the browser first: it waits there, rather than being dropped when the customer moves
    await updateCall(c.customerSid!, { Texml: roomDoc(c, "customer", hold) });
  });
}

/** Our side leaves; everyone else carries on. */
async function letGo(c: LiveCall, label: string) {
  await participant(c, label, { EndConferenceOnExit: "false" }); // or the customer would be cut off with us
  await participant(c, label, undefined, "DELETE");
}

/** Whatever is still outstanding on this call. Safe to run any number of times, in any order. */
export async function advance(id: string) {
  const read = () => db.liveCall.findUniqueOrThrow({ where: { id } });
  let c = await read();
  if (c.state === "ENDED" || !c.roomSid) return;
  // Handed over and they're in: it's theirs. One of our browsers takes over the controls; anyone else is off our hands.
  if (c.leaving && c.targetIn && c.state === "ACTIVE") {
    const label = c.targetLabel!, old = { label: c.agentLabel, in: c.agentIn }, to = c.targetPhone ? await db.softphone.findUnique({ where: { id: c.targetPhone } }) : null;
    const took = await db.liveCall.updateMany({
      where: { id, state: "ACTIVE", leaving: true, targetIn: true },
      data: { ...NO_TARGET, wantHold: false, ...(to ? { userId: to.userId, softphoneId: to.id, agentSid: c.targetSid, agentLabel: label, agentIn: true } : { state: "TRANSFERRED", userId: null, softphoneId: null, agentIn: false }) },
    });
    if (took.count) {
      await participant(c, label, { EndConferenceOnExit: "true" });
      if (old.in) await letGo(c, old.label);
    }
  }
  c = await read();
  if (c.started && c.customerIn && c.wantHold && !c.held) {
    const hold = await holdUrl(c.businessId);
    await once(id, { held: false, wantHold: true }, { held: true }, { held: false }, () => participant(c, "customer", { Hold: "true", ...(hold ? { HoldUrl: hold, HoldMethod: "GET" } : {}) }));
  }
  if (c.customerIn && !c.wantHold && c.held) await once(id, { held: true, wantHold: false }, { held: false }, { held: true }, () => participant(c, "customer", { Hold: "false" }));
  if (c.started && c.customerIn && c.targetTo && !c.targetSid) await once(id, { targetSid: null, targetTo: { not: null } }, { targetSid: "asking" }, NO_TARGET, async () => {
    const r = await texmlApi(`/Conferences/${encodeURIComponent(c.roomSid!)}/Participants`, {
      To: c.targetPhone ? `${c.targetTo}?X-Etc-Call=${id}` : c.targetTo!, From: c.targetPhone && c.direction === "IN" ? c.number : smsFrom(), ApplicationSid: process.env.TELNYX_TEXML_APP_ID!, Label: c.targetLabel!, Beep: "false", Timeout: 25,
      StartConferenceOnEnter: true, EndConferenceOnExit: false, EarlyMedia: true, StatusCallback: eventUrl(id, "target"), StatusCallbackEvent: "answered completed",
    });
    await db.liveCall.updateMany({ where: { id, targetSid: "asking" }, data: { targetSid: String(r.call_sid ?? "") || "unknown" } });
  });
  c = await read();
  if (c.leaving && c.agentIn && c.targetSid && c.targetSid !== "asking") await once(id, { agentIn: true, leaving: true }, { agentIn: false }, { agentIn: true }, () => letGo(c, c.agentLabel));
}

/** Ring a browser into the room (an outgoing call, or a transfer nobody picked up coming back). */
async function ringBrowser(c: LiveCall, p: { id: string; sipUsername: string }) {
  const r = await texmlApi(`/Conferences/${encodeURIComponent(c.roomSid ?? room(c))}/Participants`, {
    To: `${sipOf(p)}?X-Etc-Call=${c.id}`, From: c.direction === "IN" ? c.number : smsFrom(), ApplicationSid: process.env.TELNYX_TEXML_APP_ID!, Label: "agent", Beep: "false", Timeout: 25,
    StartConferenceOnEnter: true, EndConferenceOnExit: true, WaitUrl: RINGBACK(), StatusCallback: eventUrl(c.id, "agent", p.id), StatusCallbackEvent: "answered completed",
    ConferenceStatusCallback: eventUrl(c.id, "room"), ConferenceStatusCallbackEvent: "start end join leave",
  });
  await db.liveCall.updateMany({ where: { id: c.id }, data: { agentSid: String(r.call_sid ?? "") || null } });
}

const NO_TARGET = { targetTo: null, targetName: null, targetPhone: null, targetLabel: null, targetSid: null, targetIn: false, leaving: false };
const DONE = ["completed", "busy", "no-answer", "failed", "canceled"];

/** Who a room event is about. */
const side = (c: LiveCall, who: string, there: boolean) => (who === "customer" ? { customerIn: there } : who === c.agentLabel ? { agentIn: there } : who && who === c.targetLabel ? { targetIn: there } : {});

/** A Telnyx event for a call (the routes check the signature). Returns TeXML when the leg asking needs some. */
export async function phoneEvent(q: { call: string; k: string; phone: string }, form: URLSearchParams): Promise<string | null> {
  const c = await db.liveCall.findUnique({ where: { id: q.call } });
  if (!c) return q.k === "end" ? doc("<Hangup/>") : null;
  const status = form.get("CallStatus") ?? "", sid = form.get("CallSid") ?? "", now = new Date();

  if (q.k === "cell" && status === "in-progress") {
    await db.liveCall.updateMany({ where: { id: c.id, state: "RINGING" }, data: { state: "ACTIVE", elsewhere: true, answeredAt: now } });
  } else if (q.k === "leg" && status === "in-progress") {
    const p = await db.softphone.findUnique({ where: { id: q.phone } });
    await db.liveCall.updateMany({ where: { id: c.id, state: "RINGING" }, data: { state: "ACTIVE", answeredAt: now, agentSid: sid, userId: p?.userId, softphoneId: p?.id } });
  } else if (q.k === "room") {
    const event = form.get("StatusCallbackEvent") ?? "", who = form.get("ParticipantLabel") ?? "", roomSid = form.get("ConferenceSid");
    if (event === "participant-join" && roomSid) {
      await db.liveCall.updateMany({ where: { id: c.id }, data: { roomSid, ...side(c, who, true) } });
      if (who === "customer") await db.liveCall.updateMany({ where: { id: c.id, state: "RINGING" }, data: { state: "ACTIVE", answeredAt: now } });
      if (who === c.agentLabel) await agentJoined(c.id);
      await advance(c.id);
    } else if (event === "conference-start" && roomSid) {
      await db.liveCall.updateMany({ where: { id: c.id }, data: { roomSid, started: true } });
      await advance(c.id);
    } else if (event === "participant-leave") {
      await db.liveCall.updateMany({ where: { id: c.id }, data: side(c, who, false) });
      if (who === "customer") await customerGone(c.id);
    } else if (event === "conference-end") await customerGone(c.id);
  } else if (q.k === "customer") { // an outgoing call's far end
    if (DONE.includes(status)) await customerGone(c.id);
  } else if (q.k === "target") {
    if (status === "in-progress") await db.liveCall.updateMany({ where: { id: c.id, targetSid: "asking" }, data: { targetSid: sid } });
    if (DONE.includes(status)) await targetGone(c.id, sid);
  } else if (q.k === "agent") { // a browser we rang
    if (DONE.includes(status)) await agentGone(c.id, sid);
  } else if (q.k === "end") {
    // The TeXML of whichever side asks is over. Only the customer's side ending ends the call; the browser's may have handed it over.
    if (sid === c.customerSid || form.get("CallSidLegacy") === c.customerSid) await customerGone(c.id);
    return doc("<Hangup/>");
  }
  return null;
}

/** A browser we rang is in. An outgoing call: ring the customer now. A transfer that came back: take the customer off hold. */
async function agentJoined(id: string) {
  const c = await db.liveCall.findUniqueOrThrow({ where: { id } });
  if (c.direction === "OUT" && c.state === "RINGING" && !c.customerSid) {
    await once(id, { customerSid: null, state: "RINGING" }, { moving: true }, { moving: false }, async () => {
      const r = await texmlApi(`/Conferences/${encodeURIComponent(c.roomSid!)}/Participants`, {
        To: c.number, From: smsFrom(), ApplicationSid: process.env.TELNYX_TEXML_APP_ID!, Label: "customer", Beep: "false", Timeout: 45,
        StartConferenceOnEnter: true, EndConferenceOnExit: true, EarlyMedia: true, StatusCallback: eventUrl(id, "customer"), StatusCallbackEvent: "completed",
      });
      await db.liveCall.updateMany({ where: { id }, data: { customerSid: String(r.call_sid ?? "") || null } });
    }).catch(async (e) => { console.error("softphone call out", e); await endLeg(c.agentSid); await finish(id); });
    // `moving` is off only for a browser rung back (targetGone); one being moved in to hold the customer must not undo that.
  } else if (!c.moving) await db.liveCall.updateMany({ where: { id, state: "ACTIVE", targetTo: null }, data: { wantHold: false } });
}

async function customerGone(id: string) {
  const c = await db.liveCall.findUnique({ where: { id } });
  if (!c || c.state === "ENDED") return;
  await finish(id);
  await Promise.all([endLeg(c.agentSid), c.targetSid && c.targetSid !== "asking" ? endLeg(c.targetSid) : undefined]); // nobody left talking to an empty room
}

/** The transfer didn't take (no answer, or they hung up before it was handed over). */
async function targetGone(id: string, sid: string) {
  const c = await db.liveCall.findUnique({ where: { id } });
  if (!c || c.state !== "ACTIVE" || (c.targetSid && c.targetSid !== "asking" && c.targetSid !== sid)) return;
  if (!(await db.liveCall.updateMany({ where: { id, state: "ACTIVE", targetTo: { not: null } }, data: NO_TARGET })).count) return;
  if (!c.leaving) return; // still with us, customer on hold: we decide what's next
  // We'd already left: ring back whoever sent it, else anyone ready, else the assistant. The customer keeps hearing the music.
  const phones = await readyPhones(c.businessId), back = phones.find((p) => p.id === c.softphoneId) ?? (await db.softphone.findFirst({ where: { id: c.softphoneId ?? "", ready: true, seenAt: { gte: new Date(Date.now() - SEEN_MS) } } })) ?? phones[0];
  if (!back) return giveUp(id);
  await db.liveCall.update({ where: { id }, data: { userId: back.userId, softphoneId: back.id, agentSid: null, agentLabel: "agent", moving: false } });
  await ringBrowser(await db.liveCall.findUniqueOrThrow({ where: { id } }), back).catch((e) => { console.error("softphone return", e); return giveUp(id); });
}

/** A browser we rang is gone: an outgoing call it never answered ends; a returned transfer nobody took goes to the assistant. */
async function agentGone(id: string, sid: string) {
  const c = await db.liveCall.findUnique({ where: { id } });
  if (!c || c.agentSid !== sid || c.state === "ENDED" || c.state === "TRANSFERRED" || c.leaving) return;
  if (c.direction === "OUT" && !c.answeredAt) { await endLeg(c.customerSid); return finish(id); }
  if (!c.agentIn && c.held) await giveUp(id);
}

/** Nobody to hand a held customer back to. */
async function giveUp(id: string) {
  const c = await db.liveCall.findUniqueOrThrow({ where: { id } });
  if (!c.customerSid) return finish(id);
  await updateCall(c.customerSid, { Texml: noAnswerDoc() }).catch((e) => console.error("softphone give up", e));
  await finish(id);
  // They got through once, so it's logged as answered; the call-back task still has to be made.
  if (!voiceEnabled()) await followUpMissed(c.businessId, [{ direction: "IN", status: "missed", from: c.number, startedAt: new Date(), clientId: c.clientId }]);
}

// ---------- buttons ----------
type Who = Pick<User, "id" | "businessId">;
async function mine(user: Who, id: unknown) {
  const c = typeof id === "string" ? await going(id) : null;
  if (!c || c.businessId !== user.businessId || c.userId !== user.id || c.state !== "ACTIVE") throw new TransitionError("That call isn’t yours or has ended.");
  return c;
}

/** Call someone from the browser, showing our number. Their browser rings first (and answers itself), then they do. */
export async function callOut(user: Who, o: { to: unknown; device: unknown }) {
  if (!softphoneEnabled()) throw new TransitionError("The browser phone isn’t set up.");
  const to = toE164(typeof o.to === "string" ? o.to : "");
  if (!to || !/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(to) || /^\+1(900|976)/.test(to)) throw new TransitionError("Enter a Canadian or US phone number.");
  if (to === smsFrom()) throw new TransitionError("That’s our own number.");
  const p = typeof o.device === "string" ? await db.softphone.findUnique({ where: { userId_device: { userId: user.id, device: o.device } } }) : null;
  if (!p?.ready || p.seenAt.getTime() < Date.now() - SEEN_MS) throw new TransitionError("Turn the phone on first.");
  if (await db.liveCall.count({ where: { ...live(user.businessId), userId: user.id } })) throw new TransitionError("You’re already on a call.");
  if (await limited(`softphone-call:${user.id}`, 60, 3_600_000)) throw new TransitionError("Too many calls. Wait a few minutes.");
  const client = await clientByPhone(user.businessId, to);
  const c = await db.liveCall.create({ data: { businessId: user.businessId, clientId: client?.id, direction: "OUT", number: to, state: "RINGING", userId: user.id, softphoneId: p.id } });
  try { await step(() => ringBrowser(c, p)); } catch (e) { await db.liveCall.update({ where: { id: c.id }, data: { state: "ENDED", endedAt: new Date() } }); throw e; }
  return c.id;
}

export async function holdCall(user: Who, id: unknown, on: boolean) {
  const c = await mine(user, id);
  if (!on && c.targetTo) throw new TransitionError("Cancel the transfer first.");
  await db.liveCall.update({ where: { id: c.id }, data: { wantHold: on } });
  await step(async () => { if (on) await toRoom(c); await advance(c.id); }).catch(async (e) => { await db.liveCall.updateMany({ where: { id: c.id }, data: { wantHold: c.wantHold } }); throw e; });
}

/** Start a transfer: the customer goes on hold (our music) and the other person is rung; we hear them first. */
export async function transferCall(user: Who, id: unknown, to: unknown) {
  const c = await mine(user, id);
  if (c.targetTo) throw new TransitionError("A transfer is already under way.");
  const target = await transferTarget(user, typeof to === "string" ? to : "");
  await db.liveCall.update({ where: { id: c.id }, data: { ...NO_TARGET, wantHold: true, targetTo: target.to, targetName: target.name, targetPhone: target.phone ?? null, targetLabel: `party-${randomUUID().slice(0, 8)}` } });
  await step(async () => { await toRoom(c); await advance(c.id); }).catch(async (e) => { await db.liveCall.updateMany({ where: { id: c.id }, data: NO_TARGET }); throw e; });
}
async function transferTarget(user: Who, to: string): Promise<{ to: string; name: string; phone?: string }> {
  if (to === "office") {
    const n = toE164(process.env.VOICE_FORWARD_TO);
    if (!n) throw new TransitionError("There’s no office number set.");
    return { to: n, name: "the office" };
  }
  if (to.startsWith("user:")) {
    const p = (await readyPhones(user.businessId)).find((x) => x.userId === to.slice(5) && x.userId !== user.id);
    if (!p) throw new TransitionError("They’re not at their phone.");
    return { to: sipOf(p), phone: p.id, name: p.user.name || p.user.email.split("@")[0] };
  }
  const n = toE164(to);
  if (!n || /^\+1(900|976)/.test(n) || n === smsFrom()) throw new TransitionError("Enter a Canadian or US phone number.");
  return { to: n, name: prettyPhone(n) };
}

/** Hand it over: now if they've answered, else as soon as they do. Our browser drops off either way. */
export async function completeTransfer(user: Who, id: unknown) {
  const c = await mine(user, id);
  if (!c.targetTo) throw new TransitionError("There’s no transfer to finish.");
  await db.liveCall.update({ where: { id: c.id }, data: { leaving: true } });
  await step(() => advance(c.id)).catch(async (e) => { await db.liveCall.updateMany({ where: { id: c.id, agentIn: true }, data: { leaving: false } }); throw e; });
}

/** Call the transfer off and go back to the customer. */
export async function cancelTransfer(user: Who, id: unknown) {
  const c = await mine(user, id);
  if (c.leaving) throw new TransitionError("It’s already been handed over.");
  await db.liveCall.update({ where: { id: c.id }, data: { ...NO_TARGET, wantHold: false } });
  if (c.targetSid && c.targetSid !== "asking") await endLeg(c.targetSid);
  await step(() => advance(c.id));
}

/** Hang up on everyone. */
export async function hangUp(user: Who, id: unknown) {
  const c = typeof id === "string" ? await going(id) : null;
  if (!c || c.businessId !== user.businessId || c.userId !== user.id) return;
  await Promise.all([endLeg(c.customerSid), endLeg(c.agentSid), c.targetSid && c.targetSid !== "asking" ? endLeg(c.targetSid) : undefined]);
  await finish(c.id);
}
