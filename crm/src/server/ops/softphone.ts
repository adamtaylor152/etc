// The browser phone: screen pops, answering and calling out, hold with our own music, and transfers. What Telnyx does with
// each step was tried against a real account (see docs/softphone.md):
//  - An incoming call is a TeXML <Dial> that rings the office phone and every browser that's ready, together.
//  - The browser only ever answers. Its login can't dial; the server places calls, so nobody can dial out around us.
//  - Holding or transferring moves both sides into a Telnyx conference, where the customer's side can be put on hold with
//    our audio while the rest talk. `want*` columns say what was asked; advance() does whatever is still outstanding, when
//    it's asked and again on each Telnyx event, so it doesn't matter which comes first.
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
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
import { signingSecret } from "../secret";
import { getSettings } from "../settings";
import { smsFrom, toE164 } from "../sms";
import { TransitionError } from "../status/visit";
import { followUpMissed } from "./calls";
import { clientByPhone } from "./texts";
import { assistant, doc, esc, ringSeconds, say, voiceEnabled } from "./voice";

/** On once the Telnyx browser-calling connection and the phone-line TeXML app are both set. */
export const softphoneEnabled = () => !!(process.env.TELNYX_API_KEY && process.env.TELNYX_PUBLIC_KEY && process.env.TELNYX_FROM && process.env.TELNYX_SOFTPHONE_CONNECTION_ID && process.env.TELNYX_TEXML_APP_ID);

const SEEN_MS = 45_000; // a ready browser says so every few seconds; quiet for this long = closed
/** How long a room needs after it says it's started. Sent right away, 2 in 14 first holds were accepted by Telnyx and did nothing. */
export const timing = { settleMs: 1500, retryMs: 1500, newLoginMs: 4000 };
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
const notFound = (e: unknown) => / 404:/.test(String(e));
/** Runs a Telnyx step for someone clicking a button: a failure is a message, not a crash. */
async function step<T>(f: () => Promise<T>): Promise<T> {
  try { return await f(); } catch (e) {
    if (e instanceof TransitionError) throw e;
    console.error("softphone", e);
    throw new TransitionError("The phone service didn’t answer. Try again.");
  }
}
const updateCall = (sid: string, body: Form) => texmlApi(`/Calls/${encodeURIComponent(sid)}`, body);
/** Something that's fine to repeat, tried up to three times: Telnyx slips now and then, and may not send its event again. */
async function again<T>(f: () => Promise<T>, tries = 3): Promise<T> {
  try { return await f(); } catch (e) {
    if (tries <= 1 || notFound(e)) throw e;
    await new Promise((r) => setTimeout(r, timing.retryMs));
    return again(f, tries - 1);
  }
}
/** Hang up one side; one that's already gone (or never got an id) is done. */
const mustEnd = async (sid: string | null) => { if (sid && sid !== "asking" && sid !== "unknown") await again(() => updateCall(sid, { Status: "completed" })).catch((e) => { if (!notFound(e) && !/ 422:/.test(String(e))) throw e; }); };
const endLeg = (sid: string | null) => mustEnd(sid).catch((e) => console.error("end leg", e));
/** Changing someone in the room. */
async function participant(c: LiveCall, label: string, body?: Form, method = "POST") {
  return again(() => texmlApi(`/Conferences/${encodeURIComponent(c.roomSid!)}/Participants/${label}`, body, method));
}

/** Someone who just answered takes a moment to be in the room. */
async function settled(f: () => Promise<unknown>, tries = 5): Promise<unknown> {
  try { return await f(); } catch (e) {
    if (tries <= 1 || !notFound(e)) throw e;
    await new Promise((r) => setTimeout(r, 600));
    return settled(f, tries - 1);
  }
}

const room = (c: Pick<LiveCall, "id">) => `call-${c.id}`;
const sipOf = (p: { sipUsername: string }) => `sip:${p.sipUsername}@sip.telnyx.com`;
/** Where Telnyx tells us what happened. Signed by us: Telnyx's own signature covers the body, not which call this is about. */
const eventSig = (q: { call: string; k: string; x: string }) => createHmac("sha256", signingSecret()).update(`phone.${q.call}.${q.k}.${q.x}`).digest("base64url").slice(0, 32);
export const eventUrl = (call: string, k: string, x = "") => `${env.appUrl}/api/telnyx/voice/event?${new URLSearchParams({ call, k, ...(x ? { x } : {}), s: eventSig({ call, k, x }) })}`;
export function eventSigned(q: { call: string; k: string; x: string }, sig: string | null) {
  const want = Buffer.from(eventSig(q)), got = Buffer.from(sig ?? "");
  return want.length === got.length && timingSafeEqual(want, got);
}
const RINGBACK = () => `${env.appUrl}/ringback.mp3`;

/** Our hold music (Settings › Phone), as a link Telnyx can fetch; null = Telnyx's own. The same all month, so Telnyx caches it. */
export async function holdUrl(businessId: string) {
  const id = (await getSettings(db, businessId)).holdMusicId;
  return id ? env.appUrl + signedMediaPath(id, "hold", 60, Math.floor(Date.now() / (30 * DAY)) * 30 * DAY) : null;
}

/** TeXML that puts one side of a call in its room. Pure, unit-tested. */
export function roomDoc(c: Pick<LiveCall, "id">, label: string, hold: string | null, endsIt = true) {
  return doc(`<Dial action="${esc(eventUrl(c.id, "end"))}" method="POST"><Conference beep="false" participantLabel="${label}" endConferenceOnExit="${endsIt}"${hold ? ` waitUrl="${esc(hold)}" waitMethod="GET"` : ""} statusCallback="${esc(eventUrl(c.id, "room"))}" statusCallbackEvent="start end join leave">${room(c)}</Conference></Dial>`);
}

// A phone that isn't a browser (the office, a teammate's) is asked to press 1, so its voicemail never takes a call. It's a leg
// of its own, not part of the Dial: Telnyx's built-in screening stops the browsers ringing as soon as voicemail picks up, and
// hangs up on the caller when nobody presses anything.
const ASK_MS = 12_000; // how long past the ringing a caller waits for someone who has just picked up
/** What the person hears. Pure, unit-tested. */
export const askDoc = (o: { callId: string; x: string; who: string }) =>
  doc(`<Gather numDigits="1" timeout="5" action="${esc(eventUrl(o.callId, "accept", o.x))}" method="POST">${say(`Business call from ${o.who}. Press 1 to take it.`)}</Gather><Hangup/>`);
/** The caller hears ringing a little longer, then /after decides again. */
export const waitDoc = () => doc(`<Play>${esc(RINGBACK())}</Play><Redirect method="POST">${esc(`${env.appUrl}/api/telnyx/voice/after`)}</Redirect>`);
/** The office phone: a number, or a SIP phone's address. */
const officePhone = () => { const to = process.env.VOICE_FORWARD_TO ?? ""; return /^sip:/i.test(to) ? (/^sip:[^\s<>"']+$/i.test(to) ? to : null) : toE164(to); };
/** Ring a phone that has to press 1. Its first event brings the leg's id: Telnyx's answer here doesn't always have it. */
async function placeAsked(callId: string, o: { to: string; x: string; status: string; seconds: number }) {
  await texmlApi("/Calls", {
    To: o.to, From: smsFrom(), ApplicationSid: process.env.TELNYX_TEXML_APP_ID!, Timeout: o.seconds, Url: eventUrl(callId, "ask", o.x), UrlMethod: "POST",
    StatusCallback: eventUrl(callId, o.status, o.x), StatusCallbackEvent: "initiated answered completed",
  });
}

/** The incoming call: ring the ready browsers together (and, with no browser phone set up, the office phone). Pure, unit-tested. */
export function ringAll(o: { callId: string; cell: string | null; phones: { id: string; sipUsername: string }[]; seconds: number; name?: string | null }) {
  const name = o.name?.replace(/[^A-Za-z0-9 \-_~!.+]/g, "").slice(0, 60);
  const number = o.cell ? `<Number statusCallback="${esc(eventUrl(o.callId, "dialled"))}" statusCallbackEvent="answered completed">${esc(o.cell)}</Number>` : "";
  const sips = o.phones.map((p) => `<Sip statusCallback="${esc(eventUrl(o.callId, "leg", p.id))}" statusCallbackEvent="answered completed">${esc(`${sipOf(p)}?X-Etc-Call=${o.callId}`)}</Sip>`).join("");
  return doc(`<Dial timeout="${o.seconds}" action="${esc(`${env.appUrl}/api/telnyx/voice/after?call=${o.callId}`)}" method="POST"${name ? ` fromDisplayName="${esc(name)}"` : ""}>${number}${sips}</Dial>`);
}

/** Nobody could take it: the assistant if it's on, else say so and hang up (the missed-call text and task follow). */
export const noAnswerDoc = (assistantId = process.env.TELNYX_ASSISTANT_ID) =>
  assistantId ? assistant(assistantId) : doc(`${say("Sorry, we can't get to the phone right now. We'll call you back as soon as we can.")}<Hangup/>`);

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
      try { p = await db.softphone.upsert({ where: { userId_device: { userId: user.id, device } }, create: { businessId: user.businessId, userId: user.id, device, credentialId: made.id, sipUsername: made.sip_username }, update: {} }); } catch (e) {
        await again(() => telnyx(`/telephony_credentials/${made.id}`, "DELETE")).catch((x) => console.error(`unused Telnyx login ${made.id}`, x)); // not saved: don't leave it behind
        throw e;
      }
      if (p.credentialId !== made.id) await telnyx(`/telephony_credentials/${made.id}`, "DELETE").catch(() => {}); // two tabs at once: the other one's login is used
      else fresh = true;
    }
    if (fresh) await new Promise((r) => setTimeout(r, timing.newLoginMs)); // Telnyx: a new login takes a few seconds to work
    const ask = () => telnyx(`/telephony_credentials/${p.credentialId}/token`);
    const t = await ask().catch(() => new Promise((r) => setTimeout(r, timing.retryMs)).then(ask)); // Telnyx answers 503 now and then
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
  await db.liveCall.deleteMany({ where: { startedAt: { lt: new Date(now.getTime() - 2 * DAY) } } }); // the assistant writes these too
  if (!softphoneEnabled()) return 0;
  const gone = await db.softphone.findMany({ where: { OR: [{ user: { active: false } }, { seenAt: { lt: new Date(now.getTime() - 30 * DAY) } }] } });
  const failed: unknown[] = [];
  for (const p of gone) {
    try { await telnyx(`/telephony_credentials/${p.credentialId}`, "DELETE"); } catch (e) { if (!notFound(e)) { failed.push(e); continue; } }
    await db.softphone.delete({ where: { id: p.id } });
  }
  if (failed.length) throw new Error(`${failed.length} of ${gone.length} browser phones could not be removed: ${failed[0]}`); // the rest are done; these are tried again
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
  if (me && typeof o.ready === "boolean") await db.softphone.update({ where: { id: me.id }, data: { ready: o.ready, seenAt: now } }); // a tab just watching says nothing
  const calls = await db.liveCall.findMany({ where: { AND: [live(user.businessId, now), owner ? {} : { OR: [{ userId: user.id }, ...(me ? [{ targetPhone: me.id }] : []), ...(me && o.ready === true ? [{ state: "RINGING", direction: "IN" as const, rung: { has: me.id } }] : [])] }] }, orderBy: { startedAt: "desc" }, take: 5 });
  // A handover Telnyx wouldn't finish, with nobody left on it to press anything: the next poll carries on.
  for (const c of calls) if (c.leaving && c.targetIn && !c.agentIn) await advance(c.id).catch((e) => console.error("softphone handover", e));
  const people = calls.some((c) => c.userId === user.id) ? (await readyPhones(user.businessId, now)).filter((p) => p.userId !== user.id) : [];
  const names = new Map((await db.user.findMany({ where: { businessId: user.businessId }, select: { id: true, name: true, email: true } })).map((u) => [u.id, u.name || u.email.split("@")[0]]));
  return {
    enabled: true as const, phone: me?.id ?? null,
    people: [...new Map(people.map((p) => [p.userId, { id: p.userId, name: p.user.name || p.user.email.split("@")[0] }])).values()],
    office: !!officePhone(),
    calls: await Promise.all(calls.map(async (c) => ({
      id: c.id, direction: c.direction, state: c.state, mine: c.userId === user.id, here: !!me && c.softphoneId === me.id, offered: !!me && c.targetPhone === me.id, returning: c.tried.length > 0 && !c.agentIn,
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
  const client = from ? await clientByPhone(businessId, from) : null, cell = officePhone();
  const phones = softphoneEnabled() ? (await readyPhones(businessId)).slice(0, 8) : [], rings = !!cell || phones.length > 0, rung = phones.map((p) => p.id);
  const c = await db.liveCall.upsert({ where: { customerSid: sid }, create: { businessId, clientId: client?.id, direction: "IN", number: from, state: rings ? "RINGING" : "ENDED", customerSid: sid, rung }, update: { rung } });
  // Never hold up the call for the notices.
  void popNotices(businessId, c, client ? clientName(client) : null).catch((e) => console.error("call notice", e));
  if (!rings) return { call: c, rings, xml: noAnswerDoc() };
  const name = client ? clientName(client) : null;
  if (!softphoneEnabled()) return { call: c, rings, xml: ringAll({ callId: c.id, cell, phones, seconds: ringSeconds(), name }) };
  if (cell) void ringOffice(c, cell).catch((e) => console.error("office phone", e)); // its own leg; the browsers don't wait for it
  return { call: c, rings, xml: phones.length ? ringAll({ callId: c.id, cell: null, phones, seconds: ringSeconds(), name }) : waitDoc() };
}
async function ringOffice(c: LiveCall, to: string) {
  if (!(await db.liveCall.updateMany({ where: { id: c.id, cellState: null }, data: { cellState: "ringing" } })).count) return; // Telnyx asked twice
  try {
    await placeAsked(c.id, { to, x: "office", status: "cell", seconds: ringSeconds() });
  } catch (e) { await db.liveCall.updateMany({ where: { id: c.id, cellState: "ringing" }, data: { cellState: "gone" } }); throw e; }
}

/** Should a caller nobody has answered keep hearing it ring? Someone's phone is still ringing, or they've picked up and are being asked. */
export function stillRinging(c: Pick<LiveCall, "state" | "cellState" | "startedAt">, now = Date.now()) {
  const gone = now - c.startedAt.getTime(), ring = ringSeconds() * 1000;
  return c.state === "RINGING" && ((c.cellState === "ringing" && gone < ring) || (c.cellState === "asking" && gone < ring + ASK_MS));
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
export async function finish(id: string, at = new Date()) {
  const c = await db.liveCall.findUnique({ where: { id } });
  if (!c) return;
  const answered = !!c.answeredAt, ours = smsFrom();
  const data = {
    businessId: c.businessId, clientId: c.clientId, direction: c.direction, from: c.direction === "IN" ? c.number : ours, to: c.direction === "IN" ? ours : c.number,
    status: answered ? "answered" : c.direction === "IN" ? "missed" : "no_answer", startedAt: c.startedAt, durationSec: answered ? Math.max(1, Math.round((at.getTime() - c.answeredAt!.getTime()) / 1000)) : null, loggedById: c.userId,
  };
  // Closed and logged together, so a failure leaves both for the next event to do again.
  const close = () => db.$transaction(async (tx) => {
    const closed = await tx.liveCall.updateMany({ where: { id, state: { not: "ENDED" } }, data: { state: "ENDED", endedAt: at } });
    if (closed.count && c.customerSid) await tx.callLog.upsert({ where: { providerId: c.customerSid }, create: { ...data, providerId: c.customerSid }, update: {} });
  });
  if (c.cellSid && c.cellState !== "taken") void endLeg(c.cellSid); // a phone still ringing, or being asked
  await close().catch((e) => { if ((e as { code?: string }).code === "P2002") return close(); throw e; }); // the phone-line callback logged it at the same moment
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
  if (c.customerIn || !c.customerSid || !c.agentSid) return;
  const hold = await holdUrl(c.businessId);
  // The browser first: it waits there, rather than being dropped when the customer moves. Each side is its own step, so a
  // try that only moved the browser is finished by the next one (or by /after, when the customer's Dial notices).
  await once(c.id, { moving: false }, { moving: true }, { moving: false }, () => updateCall(c.agentSid!, { Texml: roomDoc(c, "agent", hold) }));
  await once(c.id, { customerSent: false }, { customerSent: true }, { customerSent: false }, () => updateCall(c.customerSid!, { Texml: roomDoc(c, "customer", hold) }));
}

/** Our side leaves; everyone else carries on. */
async function letGo(c: LiveCall, label: string) {
  try {
    await participant(c, label, { EndConferenceOnExit: "false" }); // or the customer would be cut off with us
    await participant(c, label, undefined, "DELETE");
  } catch (e) { if (!notFound(e)) throw e; } // already gone
  await endLeg(c.agentSid); // out of the room isn't hung up: Telnyx leaves a moved browser connected, and busy
}

/** Whatever is still outstanding on this call. Safe to run any number of times, in any order. */
export async function advance(id: string) {
  const read = () => db.liveCall.findUniqueOrThrow({ where: { id } });
  let c = await read();
  if (c.state === "ENDED" || !c.roomSid) return;
  // Handed over and they're in: it's theirs. One of our browsers takes over the controls; anyone else is off our hands.
  if (c.leaving && c.targetIn && c.state === "ACTIVE") {
    // Telnyx first, the row last: if a step fails the handover is still pending, and pressing it again carries on.
    const label = c.targetLabel!;
    await settled(() => participant(c, label, { EndConferenceOnExit: "true" }));
    if (c.agentIn) await letGo(c, c.agentLabel);
    if (c.held) await participant(c, "customer", { Hold: "false" });
    const to = c.targetPhone ? await db.softphone.findUnique({ where: { id: c.targetPhone } }) : null;
    await db.liveCall.updateMany({
      where: { id, state: "ACTIVE", leaving: true, targetLabel: label },
      data: { ...NO_TARGET, wantHold: false, held: false, ...(to ? { userId: to.userId, softphoneId: to.id, agentSid: c.targetSid, agentLabel: label, agentIn: true } : { state: "TRANSFERRED", userId: null, softphoneId: null, agentIn: false }) },
    });
  }
  c = await read();
  if (c.started && c.customerIn && c.wantHold && !c.held) {
    const hold = await holdUrl(c.businessId);
    await once(id, { held: false, wantHold: true }, { held: true }, { held: false }, () => participant(c, "customer", { Hold: "true", ...(hold ? { HoldUrl: hold, HoldMethod: "GET" } : {}) }));
  }
  if (c.customerIn && !c.wantHold && c.held) await once(id, { held: true, wantHold: false }, { held: false }, { held: true }, () => participant(c, "customer", { Hold: "false" }));
  if (c.started && c.customerIn && c.targetTo && !c.targetSid && c.targetAsk && (await db.liveCall.updateMany({ where: { id, targetSid: null, targetLabel: c.targetLabel }, data: { targetSid: "asking" } })).count) try {
    await placeAsked(id, { to: c.targetTo, x: c.targetLabel!, status: "asked", seconds: 25 });
  } catch (e) { await db.liveCall.updateMany({ where: { id, targetLabel: c.targetLabel }, data: NO_TARGET }); throw e; }
  if (c.started && c.customerIn && c.targetTo && !c.targetSid && !c.targetAsk && (await db.liveCall.updateMany({ where: { id, targetSid: null, targetLabel: c.targetLabel }, data: { targetSid: "asking" } })).count) try {
    const r = await texmlApi(`/Conferences/${encodeURIComponent(c.roomSid!)}/Participants`, {
      To: c.targetPhone ? `${c.targetTo}?X-Etc-Call=${id}` : c.targetTo!, From: c.targetPhone && c.direction === "IN" ? c.number : smsFrom(), ApplicationSid: process.env.TELNYX_TEXML_APP_ID!, Label: c.targetLabel!, Beep: "false", Timeout: 25,
      StartConferenceOnEnter: true, EndConferenceOnExit: false, EarlyMedia: true, StatusCallback: eventUrl(id, "target", c.targetLabel!), StatusCallbackEvent: "answered completed",
    });
    const sid = String(r.call_sid ?? "");
    // Called off while we were asking: that leg isn't wanted any more.
    if (!(await db.liveCall.updateMany({ where: { id, targetLabel: c.targetLabel, targetTo: { not: null } }, data: { targetSid: sid || "unknown" } })).count) await endLeg(sid);
  } catch (e) { await db.liveCall.updateMany({ where: { id, targetLabel: c.targetLabel }, data: NO_TARGET }); throw e; }
  c = await read();
  if (c.leaving && c.agentIn && c.targetSid && c.targetSid !== "asking") await once(id, { agentIn: true, leaving: true }, { agentIn: false }, { agentIn: true }, () => letGo(c, c.agentLabel));
}

/** Ring a browser into the room (an outgoing call, or a transfer nobody picked up coming back). */
async function ringBrowser(c: LiveCall, p: { id: string; sipUsername: string }) {
  const r = await texmlApi(`/Conferences/${encodeURIComponent(c.roomSid ?? room(c))}/Participants`, {
    To: `${sipOf(p)}?X-Etc-Call=${c.id}`, From: c.direction === "IN" ? c.number : smsFrom(), ApplicationSid: process.env.TELNYX_TEXML_APP_ID!, Label: c.agentLabel, Beep: "false", Timeout: 25,
    StartConferenceOnEnter: true, EndConferenceOnExit: true, WaitUrl: RINGBACK(), StatusCallback: eventUrl(c.id, "agent", p.id), StatusCallbackEvent: "answered completed",
    ConferenceStatusCallback: eventUrl(c.id, "room"), ConferenceStatusCallbackEvent: "start end join leave",
  });
  await db.liveCall.updateMany({ where: { id: c.id }, data: { agentSid: String(r.call_sid ?? "") || null } });
}

const NO_TARGET = { targetTo: null, targetName: null, targetPhone: null, targetLabel: null, targetAsk: false, targetSid: null, targetIn: false, leaving: false };
const DONE = ["completed", "busy", "no-answer", "failed", "canceled"];

/** Who a room event is about. */
const side = (c: LiveCall, who: string, there: boolean) => (who === "customer" ? { customerIn: there } : who === c.agentLabel ? { agentIn: there } : who && who === c.targetLabel ? { targetIn: there } : {});

/** A Telnyx event for a call (the routes check the signature). Returns TeXML when the leg asking needs some. */
export async function phoneEvent(q: { call: string; k: string; x: string }, form: URLSearchParams): Promise<string | null> {
  const c = await db.liveCall.findUnique({ where: { id: q.call } });
  if (!c) return q.k === "end" ? doc("<Hangup/>") : null;
  const status = form.get("CallStatus") ?? "", sid = form.get("CallSid") ?? "", now = new Date();

  if (q.k === "ask") {
    if (q.x === "office" && c.state === "RINGING") await db.liveCall.updateMany({ where: { id: c.id, cellState: "ringing" }, data: { cellState: "asking" } });
    if (q.x === "office" ? c.state !== "RINGING" : c.targetLabel !== q.x) return doc(`${say("Someone else has this call.")}<Hangup/>`);
    const client = c.clientId ? await db.client.findUnique({ where: { id: c.clientId } }) : null;
    return askDoc({ callId: c.id, x: q.x, who: client ? clientName(client) : "a new caller" });
  } else if (q.k === "accept") {
    return (form.get("Digits") === "1" && (await accept(c, q.x, sid))) || doc("<Hangup/>");
  } else if (q.k === "cell") { // the office phone's own leg
    await db.liveCall.updateMany({ where: { id: c.id, cellSid: null }, data: { cellSid: sid } });
    if (DONE.includes(status)) await db.liveCall.updateMany({ where: { id: c.id, cellState: { in: ["ringing", "asking"] } }, data: { cellState: "gone" } });
    else if (await db.liveCall.count({ where: { id: c.id, state: { not: "RINGING" }, NOT: { cellState: "taken" } } })) await endLeg(sid); // over, or answered in a browser, before we knew its id
  } else if (q.k === "dialled") { // the office phone inside the Dial (no browser phone set up)
    if (status === "in-progress") await db.liveCall.updateMany({ where: { id: c.id, state: "RINGING" }, data: { state: "ACTIVE", elsewhere: true, answeredAt: now, agentSid: sid } });
    else if (DONE.includes(status) && c.agentSid === sid) await customerGone(c.id);
  } else if (q.k === "asked") { // a transfer to one of our phones: only its end counts, since picking up isn't accepting
    if (DONE.includes(status)) await targetGone(c.id, q.x);
    else if (c.targetLabel !== q.x && c.agentLabel !== q.x && c.state !== "TRANSFERRED") await endLeg(sid); // called off before we knew its id
    else await db.liveCall.updateMany({ where: { id: c.id, targetLabel: q.x, targetSid: "asking" }, data: { targetSid: sid } });
  } else if (q.k === "leg" && status === "in-progress") {
    const p = await db.softphone.findUnique({ where: { id: q.x } });
    const got = await db.liveCall.updateMany({ where: { id: c.id, state: "RINGING" }, data: { state: "ACTIVE", answeredAt: now, agentSid: sid, userId: p?.userId, softphoneId: p?.id } });
    if (got.count) await endLeg((await db.liveCall.findUnique({ where: { id: c.id } }))?.cellSid ?? null); // stop the office phone (its id may have just come in)
  } else if (q.k === "leg" && DONE.includes(status)) {
    // The browser's side of a plain answered call is over, whoever hung up: Telnyx says nothing else when it's the caller.
    if (c.agentSid === sid && !c.moving) await customerGone(c.id);
  } else if (q.k === "room") {
    const event = form.get("StatusCallbackEvent") ?? "", who = form.get("ParticipantLabel") ?? "", roomSid = form.get("ConferenceSid");
    if (event === "participant-join" && roomSid) {
      await db.liveCall.updateMany({ where: { id: c.id }, data: { roomSid, ...side(c, who, true) } });
      if (who === "customer") await db.liveCall.updateMany({ where: { id: c.id, state: "RINGING" }, data: { state: "ACTIVE", answeredAt: now } });
      if (who === c.agentLabel) await agentJoined(c.id);
      await advance(c.id);
    } else if (event === "conference-start" && roomSid) {
      await new Promise((r) => setTimeout(r, timing.settleMs));
      await db.liveCall.updateMany({ where: { id: c.id }, data: { roomSid, started: true } });
      await advance(c.id);
    } else if (event === "participant-leave") {
      await db.liveCall.updateMany({ where: { id: c.id }, data: side(c, who, false) });
      if (who === "customer") await customerGone(c.id);
    } else if (event === "conference-end") await customerGone(c.id);
  } else if (q.k === "customer") { // an outgoing call's far end
    if (DONE.includes(status)) await customerGone(c.id);
  } else if (q.k === "target") {
    // Their own "answered", not just the room's "joined": Telnyx stops sending room events once the browser that opened it has left.
    if (status === "in-progress" && (await db.liveCall.updateMany({ where: { id: c.id, targetTo: { not: null }, targetLabel: q.x, targetSid: { in: ["asking", sid] } }, data: { targetSid: sid, targetIn: true } })).count) await advance(c.id);
    if (DONE.includes(status)) await targetGone(c.id, q.x);
  } else if (q.k === "agent") { // a browser we rang
    if (status === "in-progress" && c.roomSid && (await db.liveCall.updateMany({ where: { id: c.id, agentSid: sid, agentIn: false, leaving: false }, data: { agentIn: true } })).count) {
      await agentJoined(c.id);
      await advance(c.id);
    }
    if (DONE.includes(status)) await agentGone(c.id, sid);
  } else if (q.k === "end") {
    // The TeXML of whichever side asks is over. Only the customer's side ending ends the call; the browser's may have handed it over.
    if (sid === c.customerSid || form.get("CallSidLegacy") === c.customerSid) await customerGone(c.id);
    return doc("<Hangup/>");
  }
  return null;
}

/** They pressed 1. What their side of the call does next, or null if it's no longer there to take. */
async function accept(c: LiveCall, x: string, sid: string): Promise<string | null> {
  if (x === "office") {
    const got = await db.liveCall.updateMany({ where: { id: c.id, state: "RINGING", OR: [{ cellState: null }, { cellState: { not: "gone" } }] }, data: { state: "ACTIVE", answeredAt: new Date(), elsewhere: true, agentSid: sid, cellSid: sid, cellState: "taken", moving: true } });
    if (!got.count) return doc(`${say("Someone else has this call.")}<Hangup/>`);
    try {
      await again(() => updateCall(c.customerSid!, { Texml: roomDoc(c, "customer", RINGBACK()) })); // stops the browsers ringing, too
    } catch (e) {
      console.error("office phone", e); // the caller is still ringing: let someone else have it
      await db.liveCall.updateMany({ where: { id: c.id, state: "ACTIVE" }, data: { state: "RINGING", answeredAt: null, elsewhere: false, agentSid: null, cellState: "gone", moving: false } });
      return doc(`${say("Sorry, that didn't work.")}<Hangup/>`);
    }
    await db.liveCall.update({ where: { id: c.id }, data: { customerSent: true } }).catch((e) => console.error("office phone", e)); // they're on their way either way
    return roomDoc(c, "agent", RINGBACK());
  }
  const got = await db.liveCall.updateMany({ where: { id: c.id, state: "ACTIVE", targetTo: { not: null }, targetLabel: x }, data: { targetSid: sid, targetIn: true } });
  if (!got.count) return doc(`${say("They've gone back to the caller.")}<Hangup/>`);
  // Once they're in the room (this answer is what puts them there).
  setTimeout(() => void advance(c.id).catch((e) => console.error("softphone accept", e)), timing.retryMs);
  return roomDoc(c, x, RINGBACK(), false);
}

/** Nobody answered in time: no one can take it now. (Someone who pressed 1 a moment before has it.) */
export async function stopRinging(id: string) {
  if (!(await db.liveCall.updateMany({ where: { id, state: "RINGING" }, data: { state: "ENDED", endedAt: new Date() } })).count) return;
  const c = await db.liveCall.findUniqueOrThrow({ where: { id } });
  void endLeg(c.cellSid); // a phone still being asked
}

/** The call's own ending, as Telnyx reports it for our number: the one thing said however it ends. */
export async function callEnded(businessId: string, sids: string[], at?: Date) {
  const c = await db.liveCall.findFirst({ where: { customerSid: { in: sids }, state: { not: "ENDED" } } });
  if (c) await customerGone(c.id, at);
  // From the log, so a delivery after a failed one still follows up; it sends one text a day per number and keeps one open task.
  const missed = await db.callLog.findFirst({ where: { businessId, providerId: { in: sids }, direction: "IN", status: "missed" } });
  if (missed) await followUpMissed(businessId, [missed]);
}

/**
 * Every minute: ask Telnyx about each call we think is going on. Its "it's over" can be lost (a deploy, an outage), which would
 * leave the call on screen, and whoever had it busy, for hours. Only a plain "not alive" ends it, never an error.
 */
export async function reconcileCalls(now = new Date()) {
  if (!softphoneEnabled()) return;
  const open = await db.liveCall.findMany({ where: { state: { not: "ENDED" }, startedAt: { gte: new Date(now.getTime() - LIVE_MS), lt: new Date(now.getTime() - 60_000) } } });
  for (const c of open) try {
    const sid = c.customerSid ?? c.agentSid; // calling out, before the customer is rung: our own side
    if (!sid) continue;
    const t = (await telnyx(`/calls/${encodeURIComponent(sid)}`, "GET")).data as { is_alive?: boolean; end_time?: string } | undefined;
    if (t?.is_alive !== false) continue;
    const at = t.end_time && !Number.isNaN(Date.parse(t.end_time)) ? new Date(t.end_time) : now;
    if (c.customerSid) await callEnded(c.businessId, [sid], at);
    else await db.liveCall.updateMany({ where: { id: c.id, customerSid: null, agentSid: sid, state: { not: "ENDED" } }, data: { state: "ENDED", endedAt: at } });
  } catch (e) { console.error("softphone reconcile", e); }
}

/** A browser we rang is in. An outgoing call: ring the customer now. A transfer that came back: take the customer off hold. */
async function agentJoined(id: string) {
  const c = await db.liveCall.findUniqueOrThrow({ where: { id } });
  if (c.direction === "OUT" && c.state === "RINGING" && !c.customerSid) {
    await once(id, { customerSid: null, state: "RINGING", moving: false }, { moving: true }, { moving: false }, async () => {
      const r = await texmlApi(`/Conferences/${encodeURIComponent(c.roomSid!)}/Participants`, {
        To: c.number, From: smsFrom(), ApplicationSid: process.env.TELNYX_TEXML_APP_ID!, Label: "customer", Beep: "false", Timeout: 45,
        StartConferenceOnEnter: true, EndConferenceOnExit: true, EarlyMedia: true, StatusCallback: eventUrl(id, "customer"), StatusCallbackEvent: "completed",
      });
      await db.liveCall.updateMany({ where: { id }, data: { customerSid: String(r.call_sid ?? "") || null } });
    }).catch(async (e) => { console.error("softphone call out", e); await endLeg(c.agentSid); await finish(id); });
    // `moving` is off only for a browser rung back (targetGone); one being moved in to hold the customer must not undo that.
  } else if (!c.moving) await db.liveCall.updateMany({ where: { id, state: "ACTIVE", targetTo: null }, data: { wantHold: false, tried: [] } });
}

async function customerGone(id: string, at?: Date) {
  const c = await db.liveCall.findUnique({ where: { id } });
  if (!c || c.state === "ENDED") return;
  await finish(id, at);
  await Promise.all([endLeg(c.agentSid), endLeg(c.targetSid)]); // nobody left talking to an empty room
}

/** The transfer didn't take (no answer, or they hung up before it was handed over). */
async function targetGone(id: string, label: string) {
  const c = await db.liveCall.findUnique({ where: { id } });
  if (!c || c.state !== "ACTIVE" || c.targetLabel !== label) return;
  if (!(await db.liveCall.updateMany({ where: { id, state: "ACTIVE", targetLabel: label, targetTo: { not: null } }, data: NO_TARGET })).count) return; // this transfer, not one started since
  if (!c.leaving) return; // still with us, customer on hold: we decide what's next
  // We'd already left. The customer keeps hearing the music.
  await ringBack(id);
}

/** Ring the browser that sent it, then anyone else ready, one at a time; then give up to the assistant. */
async function ringBack(id: string) {
  const c = await db.liveCall.findUniqueOrThrow({ where: { id } });
  const sender = await db.softphone.findFirst({ where: { id: c.softphoneId ?? "", ready: true, seenAt: { gte: new Date(Date.now() - SEEN_MS) }, user: { active: true } } }); // they count as busy: with this call
  const next = [...(sender ? [sender] : []), ...(await readyPhones(c.businessId))].find((p) => !c.tried.includes(p.id));
  if (!next) return giveUp(id);
  const now = await db.liveCall.update({ where: { id }, data: { userId: next.userId, softphoneId: next.id, agentSid: null, agentIn: false, agentLabel: `agent-${randomUUID().slice(0, 8)}`, moving: false, tried: { push: next.id } } });
  try { await ringBrowser(now, next); } catch (e) { console.error("softphone return", e); await ringBack(id); }
}

/** A browser we rang is gone: an outgoing call it never answered ends; a returned transfer they didn't take goes to the next. */
async function agentGone(id: string, sid: string) {
  const c = await db.liveCall.findUnique({ where: { id } });
  if (!c || c.agentSid !== sid || c.state === "ENDED" || c.state === "TRANSFERRED" || c.leaving) return;
  if (c.direction === "OUT" && !c.answeredAt) { await endLeg(c.customerSid); return finish(id); }
  if (!c.agentIn && c.held && c.tried.length) await ringBack(id);
}

/** Nobody to hand a held customer back to. */
async function giveUp(id: string) {
  const c = await db.liveCall.findUniqueOrThrow({ where: { id } });
  if (!c.customerSid) return finish(id);
  // Never left on hold: if Telnyx won't move them after a few tries, the call is ended (and followed up below).
  await again(() => updateCall(c.customerSid!, { Texml: noAnswerDoc() })).catch((e) => { console.error("softphone give up", e); return endLeg(c.customerSid); });
  await finish(id);
  // They got through once, so it's logged as answered; the call-back task still has to be made.
  if (!voiceEnabled()) await followUpMissed(c.businessId, [{ direction: "IN", status: "missed", from: c.number, startedAt: new Date(), clientId: c.clientId }]);
}

// ---------- buttons ----------
// +1 also covers these Caribbean countries, at international rates (Telnyx refuses them too).
const ABROAD = new Set("242 246 264 268 284 345 441 473 649 658 664 721 758 767 784 809 829 849 868 869 876".split(" "));
/** A number we'd dial: an ordinary Canadian or US one, not premium, not ours. Pure, unit-tested. */
export function dialable(raw: string): string | null {
  const n = toE164(raw);
  return n && /^\+1[2-9]\d{2}[2-9]\d{6}$/.test(n) && !/^\+1(900|976)/.test(n) && !ABROAD.has(n.slice(2, 5)) && n !== smsFrom() ? n : null;
}
type Who = Pick<User, "id" | "businessId">;
async function mine(user: Who, id: unknown) {
  const c = typeof id === "string" ? await going(id) : null;
  if (!c || c.businessId !== user.businessId || c.userId !== user.id || c.state !== "ACTIVE") throw new TransitionError("That call isn’t yours or has ended.");
  return c;
}

/** Call someone from the browser, showing our number. Their browser rings first (and answers itself), then they do. */
export async function callOut(user: Who, o: { to: unknown; device: unknown }) {
  if (!softphoneEnabled()) throw new TransitionError("The browser phone isn’t set up.");
  const to = dialable(typeof o.to === "string" ? o.to : "");
  if (!to) throw new TransitionError("Enter a Canadian or US phone number.");
  const p = typeof o.device === "string" ? await db.softphone.findUnique({ where: { userId_device: { userId: user.id, device: o.device } } }) : null;
  if (!p?.ready || p.seenAt.getTime() < Date.now() - SEEN_MS) throw new TransitionError("Turn the phone on first.");
  if (await limited(`softphone-call:${user.id}`, 60, 3_600_000)) throw new TransitionError("Too many calls. Wait a few minutes.");
  const client = await clientByPhone(user.businessId, to);
  const c = await db.$transaction(async (tx) => { // two clicks at once can't make two calls
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`softphone-call:${user.id}`}))`;
    if (await tx.liveCall.count({ where: { ...live(user.businessId), userId: user.id } })) throw new TransitionError("You’re already on a call.");
    return tx.liveCall.create({ data: { businessId: user.businessId, clientId: client?.id, direction: "OUT", number: to, state: "RINGING", userId: user.id, softphoneId: p.id } });
  });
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
  await db.liveCall.update({ where: { id: c.id }, data: { ...NO_TARGET, wantHold: true, targetTo: target.to, targetName: target.name, targetPhone: target.phone ?? null, targetAsk: !!target.ask, targetLabel: `party-${randomUUID().slice(0, 8)}` } });
  await step(async () => { await toRoom(c); await advance(c.id); }).catch(async (e) => { await db.liveCall.updateMany({ where: { id: c.id }, data: NO_TARGET }); throw e; });
}
async function transferTarget(user: Who, to: string): Promise<{ to: string; name: string; phone?: string; ask?: boolean }> {
  if (to === "office") {
    const n = officePhone();
    if (!n) throw new TransitionError("There’s no office number set.");
    return { to: n, name: "the office", ask: true };
  }
  if (to.startsWith("user:")) {
    const p = (await readyPhones(user.businessId)).find((x) => x.userId === to.slice(5) && x.userId !== user.id);
    if (!p) throw new TransitionError("They’re not at their phone.");
    return { to: sipOf(p), phone: p.id, name: p.user.name || p.user.email.split("@")[0] };
  }
  const n = dialable(to);
  if (!n) throw new TransitionError("Enter a Canadian or US phone number.");
  // One of our own people's phones presses 1 too.
  const ours = n === officePhone() || (await db.user.findMany({ where: { businessId: user.businessId, active: true }, select: { phone: true } })).some((u) => toE164(u.phone) === n);
  return { to: n, name: prettyPhone(n), ask: ours };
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
  await endLeg(c.targetSid);
  await step(() => advance(c.id));
}

/** Hang up on everyone. */
export async function hangUp(user: Who, id: unknown) {
  const c = typeof id === "string" ? await going(id) : null;
  if (!c || c.businessId !== user.businessId || c.userId !== user.id) return;
  await step(() => Promise.all([mustEnd(c.customerSid), mustEnd(c.agentSid), mustEnd(c.targetSid)])); // a side that won't hang up is an error, and can be pressed again
  await finish(c.id);
}
