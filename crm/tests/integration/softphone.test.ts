// The browser phone against the real database, with Telnyx pretending: every request it would get is recorded.
import { generateKeyPairSync, sign } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as after } from "@/app/api/telnyx/voice/after/route";
import { POST as event } from "@/app/api/telnyx/voice/event/route";
import { POST as status } from "@/app/api/telnyx/voice/status/route";
import { POST as voice } from "@/app/api/telnyx/voice/route";
import { db } from "@/server/db";
import { officePhones } from "@/server/ops/call-settings";
import { callStart, tools } from "@/server/ops/voice";
import { TransitionError } from "@/server/status/visit";
import { callOut, cancelTransfer, completeTransfer, eventUrl, finish, hangUp, holdCall, phoneState, reconcileCalls, softphoneToken, sweepSoftphones, timing, transferCall } from "@/server/ops/softphone";

// Its own business, so the settings it changes don't reach other tests; the phone line answers as that one.
vi.mock("@/server/forecast", async (orig) => ({ ...(await orig<typeof import("@/server/forecast")>()), forecast: async () => [] }));
const ref = vi.hoisted(() => ({ bid: "" }));
vi.mock("@/server/db", async (orig) => ({ ...(await orig<typeof import("@/server/db")>()), businessId: async () => ref.bid }));

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const tag = `sp${Date.now().toString(36)}`;
const ENV = { TELNYX_API_KEY: "k", TELNYX_PUBLIC_KEY: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64"), TELNYX_FROM: "+14036568200", TELNYX_SOFTPHONE_CONNECTION_ID: "conn", TELNYX_TEXML_APP_ID: "app", TELNYX_ASSISTANT_ID: "" };
const SET = { callNumbers: [{ name: "Shop", number: "+15873305279" }], callRingSeconds: 15 };
let dead: Record<string, object> = {}, bid = "", hold: (() => Promise<void>) | null = null, sent: { method: string; path: string; body: Record<string, string> }[] = [], n = 0, fail = "";
let owner: { id: string; businessId: string; role: "OWNER" | "CREW" }, crew: typeof owner, client: { id: string };
const number = `+1403${String(Date.now()).slice(-7).replace(/^[01]/, "5")}`;

beforeAll(async () => {
  timing.settleMs = timing.retryMs = timing.newLoginMs = timing.handOffMs = 0;
  bid = ref.bid = (await db.business.create({ data: { name: tag, slug: tag, settings: SET } })).id;
  owner = await db.user.create({ data: { businessId: bid, email: `${tag}-o@example.com`, name: "Olive", role: "OWNER" } }) as typeof owner;
  crew = await db.user.create({ data: { businessId: bid, email: `${tag}-c@example.com`, name: "Casey", role: "CREW" } }) as typeof crew;
  client = await db.client.create({ data: { businessId: bid, firstName: "Jane", lastName: tag, email: `${tag}@example.com`, phone: number, source: "PHONE" } });
  await db.property.create({ data: { businessId: bid, clientId: client.id, formatted: "12 Evergreen Dr SW, Calgary, AB", normalized: tag } });
  for (const [u, d] of [[owner, "dev-owner-1"], [crew, "dev-crew-01"]] as const) await db.softphone.create({ data: { businessId: bid, userId: u.id, device: d, credentialId: `cred-${u.id}`, sipUsername: `gen${u.id}`, ready: true } });
});
beforeEach(async () => {
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
  sent = []; fail = ""; hold = null; dead = {};
  await db.softphone.updateMany({ where: { userId: { in: [owner.id, crew.id] } }, data: { ready: true, seenAt: new Date() } });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = decodeURIComponent(String(url).replace(/^https:\/\/api\.telnyx\.com\/v2/, "").replace("/texml/Accounts/org", "")), b = init?.body;
    const body = b instanceof URLSearchParams ? Object.fromEntries(b) : b ? JSON.parse(String(b)) : {};
    if (fail && `${init?.method} ${path}`.includes(fail)) return new Response('{"errors":[]}', { status: 500 });
    if (path === "/Calls") { sent.push({ method: "POST", path, body }); return Response.json({ from: body.From, to: body.To, status: "queued" }); } // as Telnyx answers it: no id
    if (path === "/whoami") return Response.json({ data: { organization_id: "org" } });
    if (hold && path.endsWith("/Participants")) await hold();
    sent.push({ method: init?.method ?? "GET", path, body });
    if (path.startsWith("/calls/") && dead[path.slice(7)]) return Response.json({ data: dead[path.slice(7)] });
    if (path.endsWith("/token")) return new Response("header.payload.sig");
    if (path === "/telephony_credentials") return Response.json({ data: { id: `cred-${++n}`, sip_username: `gennew${n}` } });
    return Response.json({ call_sid: `v3:new${++n}` });
  }));
});
afterEach(async () => {
  vi.unstubAllGlobals(); vi.unstubAllEnvs();
  await db.callLog.deleteMany({ where: { businessId: bid, OR: [{ from: number }, { to: number }] } });
  await db.liveCall.deleteMany({ where: { businessId: bid, number } });
});
afterAll(async () => {
  await db.emailMessage.deleteMany({ where: { to: { contains: tag } } });
  await db.user.deleteMany({ where: { id: { in: [owner.id, crew.id] } } });
});

function req(path: string, form: Record<string, string>, ok = true) {
  const raw = new URLSearchParams(form).toString(), ts = String(Math.floor(Date.now() / 1000));
  return new Request(`https://app.example.com/api/telnyx/voice${path}`, { method: "POST", body: raw, headers: { "telnyx-timestamp": ts, "telnyx-signature-ed25519": ok ? sign(null, Buffer.from(`${ts}|${raw}`), privateKey).toString("base64") : "bm8=" } });
}
const ev = async (call: string, k: string, form: Record<string, string>, x = "") => {
  // A phone rung for the call ("office"), or for a transfer (its label): the link carries the leg's id.
  if (["ask", "accept", "cell"].includes(k)) x = (await db.ringLeg.findFirst({ where: { callId: call, label: x === "office" ? null : x }, orderBy: { createdAt: "asc" } }))?.id ?? x;
  if (k === "target" && !x) x = (await db.liveCall.findUnique({ where: { id: call } }))?.targetLabel ?? "gone"; // the link we'd have given Telnyx for the transfer under way
  return (await event(req(new URL(eventUrl(call, k, x)).pathname.replace("/api/telnyx/voice", "") + new URL(eventUrl(call, k, x)).search, form))).text();
};
const join = (call: string, who: string, what = "join") => ev(call, "room", { StatusCallbackEvent: `participant-${what}`, ParticipantLabel: who, ConferenceSid: "CF1" });
const start = (call: string) => ev(call, "room", { StatusCallbackEvent: "conference-start", ConferenceSid: "CF1" });
/** The ringing is over: the office phone stopped, and the time is up. */
const rangOut = (id: string) => db.ringLeg.updateMany({ where: { callId: id }, data: { state: "gone" } });
const legs = (callId: string) => db.ringLeg.findMany({ where: { callId }, orderBy: { createdAt: "asc" } });
const get = (id: string) => db.liveCall.findUniqueOrThrow({ where: { id } });
const posts = (re: RegExp) => sent.filter((s) => re.test(s.path));

/** An incoming call, answered in the owner's browser. */
async function answered() {
  const sid = `v3:in${++n}${tag}`;
  const xml = await (await voice(req("", { CallSid: sid, From: number }))).text();
  const c = await db.liveCall.findUniqueOrThrow({ where: { customerSid: sid } });
  const p = await db.softphone.findFirstOrThrow({ where: { userId: owner.id } });
  await ev(c.id, "leg", { CallSid: "v3:agent", CallStatus: "in-progress" }, p.id);
  return { id: c.id, sid, xml };
}
/** ...and moved into its room by a hold. */
async function held() {
  const c = await answered();
  await holdCall(owner, c.id, true);
  await join(c.id, "agent"); await join(c.id, "customer"); await start(c.id);
  return c;
}

describe("browser phone", () => {
  it("rings the office and ready browsers, pops the caller, and shows crew no money", async () => {
    await db.invoice.create({ data: { businessId: bid, clientId: client.id, number: 1, status: "AWAITING_PAYMENT", totalCents: 5000, etransferRef: tag } });
    const sid = `v3:ring${tag}`, xml = await (await voice(req("", { CallSid: sid, From: number }))).text();
    expect(xml).not.toContain("<Number"); // the office phone is rung on its own, and has to press 1
    await vi.waitFor(() => expect(posts(/^\/Calls$/)).toHaveLength(1));
    expect(posts(/^\/Calls$/)[0].body).toMatchObject({ To: "+15873305279", From: "+14036568200", StatusCallbackEvent: "initiated answered completed" });
    expect(xml).toContain(`sip:gen${owner.id}@sip.telnyx.com?X-Etc-Call=`);
    expect(xml).toContain(`sip:gen${crew.id}@`);
    const o = await phoneState(owner, { device: "dev-owner-1", ready: true }), c = await phoneState(crew, { device: "dev-crew-01", ready: true });
    const oc = o.enabled && o.calls.find((x) => x.card.number.includes(number.slice(-4))), cc = c.enabled && c.calls.find((x) => x.card.number.includes(number.slice(-4)));
    expect(oc && oc.card).toMatchObject({ name: `Jane ${tag}`, address: "12 Evergreen Dr SW", owing: "$50", href: `/clients/${client.id}` });
    expect(cc && cc.card).toMatchObject({ name: `Jane ${tag}`, address: "12 Evergreen Dr SW" });
    expect(JSON.stringify(cc)).not.toMatch(/owing|href|\$/);
    // Crew whose phone is off see nothing; a browser gone quiet isn't rung.
    expect(await phoneState(crew, { device: "dev-crew-01", ready: false })).toMatchObject({ calls: [] });
    await db.softphone.updateMany({ where: { userId: crew.id }, data: { ready: true, seenAt: new Date(Date.now() - 60_000) } });
    expect(await (await voice(req("", { CallSid: `${sid}b`, From: number }))).text()).not.toContain(`gen${crew.id}`);
    await db.invoice.deleteMany({ where: { clientId: client.id } });
  });

  it("refuses unsigned callbacks", async () => {
    expect((await voice(req("", { CallSid: "x", From: number }, false))).status).toBe(401);
    expect((await event(req("/event?call=x&k=leg", {}, false))).status).toBe(401);
  });

  it("nobody answers: the assistant if it's on, else a sorry and a missed call; the row closes", async () => {
    const sid = `v3:miss${tag}`;
    await voice(req("", { CallSid: sid, From: number }));
    const c = await db.liveCall.findUniqueOrThrow({ where: { customerSid: sid } });
    await rangOut(c.id);
    expect(await (await after(req(`/after?call=${c.id}`, { CallSid: sid, From: number, DialCallStatus: "no-answer" }))).text()).toContain(">Sorry");
    expect((await get(c.id)).state).toBe("ENDED");
    expect(await db.callLog.findUnique({ where: { providerId: sid } })).toMatchObject({ status: "missed" });
    vi.stubEnv("TELNYX_ASSISTANT_ID", "asst");
    const sid2 = `${sid}2`;
    await voice(req("", { CallSid: sid2, From: number }));
    const c2 = await db.liveCall.findUniqueOrThrow({ where: { customerSid: sid2 } });
    await rangOut(c2.id);
    expect(await (await after(req(`/after?call=${c2.id}`, { CallSid: sid2, From: number, DialCallStatus: "busy" }))).text()).toContain('<AIAssistant id="asst"/>');
    expect(await db.callLog.findUnique({ where: { providerId: sid2 } })).toMatchObject({ status: "assistant" });
  });

  it("holds with our music, and takes them off again", async () => {
    await db.business.update({ where: { id: bid }, data: { settings: { ...SET, holdMusicId: "music1" } } });
    const c = await answered();
    await holdCall(owner, c.id, true);
    expect(posts(/^\/Calls\//).map((s) => s.path)).toEqual(["/Calls/v3:agent", `/Calls/${c.sid}`]); // the browser first
    expect(posts(/^\/Calls\//)[1].body.Texml).toContain('participantLabel="customer"');
    // The customer's old Dial may ask what's next before they're in the room: they're sent there, not hung up on.
    expect(await (await after(req(`/after?call=${c.id}`, { CallSid: c.sid, From: number, DialCallStatus: "completed" }))).text()).toContain("<Conference");
    await join(c.id, "agent");
    expect(posts(/Participants\/customer/)).toEqual([]);
    await join(c.id, "customer");
    expect(posts(/Participants\/customer/)).toEqual([]); // Telnyx loses a hold sent before the room is running
    await start(c.id);
    expect(posts(/Participants\/customer/)).toHaveLength(1);
    expect(posts(/Participants\/customer/)[0].body).toMatchObject({ Hold: "true", HoldMethod: "GET", HoldUrl: expect.stringMatching(/\/api\/media\/music1\/hold\?exp=\d+&sig=/) });
    await join(c.id, "customer"); // told twice
    expect(posts(/Participants\/customer/)).toHaveLength(1);
    await holdCall(owner, c.id, false);
    expect(posts(/Participants\/customer/)[1].body).toEqual({ Hold: "false" });
    await holdCall(owner, c.id, true); // already in the room: no moving
    expect(posts(/^\/Calls\//)).toHaveLength(2);
    // They hang up: logged as answered, our side is let go.
    await join(c.id, "customer", "leave");
    expect((await get(c.id)).state).toBe("ENDED");
    expect(await db.callLog.findUnique({ where: { providerId: c.sid } })).toMatchObject({ status: "answered", clientId: client.id, loggedById: owner.id });
  });

  it("transfers: on hold while we reach them, then connects the two and lets us go", async () => {
    const c = await held();
    sent = [];
    await transferCall(owner, c.id, "5875550177");
    const add = posts(/Participants$/)[0];
    expect(add.body).toMatchObject({ To: "+15875550177", From: "+14036568200", Label: expect.stringMatching(/^party-/), EndConferenceOnExit: "false", EarlyMedia: "true" });
    await expect(holdCall(owner, c.id, false)).rejects.toThrow("Cancel the transfer first");
    await join(c.id, add.body.Label);
    expect(posts(/customer/)).toEqual([]); // still on hold while we talk to them
    await completeTransfer(owner, c.id);
    expect(posts(/Participants\/agent/).map((s) => [s.method, s.body.EndConferenceOnExit])).toEqual([["POST", "false"], ["DELETE", undefined]]); // or the customer goes with us
    expect(posts(/Participants\/party-/)[0].body).toEqual({ EndConferenceOnExit: "true" });
    expect(posts(/Participants\/customer/)[0].body).toEqual({ Hold: "false" });
    expect(await get(c.id)).toMatchObject({ state: "TRANSFERRED", userId: null });
    await join(c.id, "agent", "leave"); // our leaving doesn't end it
    expect((await get(c.id)).state).toBe("TRANSFERRED");
    await ev(c.id, "end", { CallSid: c.sid });
    expect((await get(c.id)).state).toBe("ENDED");
  });

  it("handed over before they answered, and they don't: rings us back, customer still on hold, then off it", async () => {
    const c = await held();
    await transferCall(owner, c.id, "5875550123");
    sent = [];
    await completeTransfer(owner, c.id);
    expect((await get(c.id)).state).toBe("ACTIVE");
    await join(c.id, "agent", "leave");
    const target = (await get(c.id)).targetSid!;
    await ev(c.id, "target", { CallSid: target, CallStatus: "no-answer" });
    const back = posts(/Participants$/).at(-1)!;
    expect(back.body).toMatchObject({ Label: expect.stringMatching(/^agent-/), To: expect.stringContaining(`gen${owner.id}`) });
    expect(posts(/Participants\/customer/)).toEqual([]); // the music keeps playing
    await join(c.id, back.body.Label);
    expect(posts(/Participants\/customer/)[0].body).toEqual({ Hold: "false" });
    expect(await get(c.id)).toMatchObject({ tried: [], state: "ACTIVE", userId: owner.id, targetTo: null, leaving: false });
  });

  it("nobody to hand back to: the assistant, or a sorry", async () => {
    const c = await held();
    await transferCall(owner, c.id, "5875550123");
    await completeTransfer(owner, c.id);
    await join(c.id, "agent", "leave");
    await db.softphone.updateMany({ where: { businessId: bid }, data: { ready: false } });
    vi.stubEnv("TELNYX_ASSISTANT_ID", "asst");
    sent = [];
    await ev(c.id, "target", { CallSid: (await get(c.id)).targetSid!, CallStatus: "busy" });
    expect(posts(/^\/Calls\//)[0]).toMatchObject({ path: `/Calls/${c.sid}`, body: { Texml: expect.stringContaining("AIAssistant") } });
  });

  it("a transfer nobody answers, with us still there, just goes back to on hold; cancelling takes them off", async () => {
    const c = await held();
    await transferCall(owner, c.id, `user:${crew.id}`);
    expect(posts(/Participants$/).at(-1)!.body.To).toBe(`sip:gen${crew.id}@sip.telnyx.com?X-Etc-Call=${c.id}`); // so their browser knows which call it is
    await ev(c.id, "target", { CallSid: (await get(c.id)).targetSid!, CallStatus: "no-answer" });
    expect(await get(c.id)).toMatchObject({ targetTo: null, wantHold: true, held: true, state: "ACTIVE" });
    await transferCall(owner, c.id, "5875550177");
    const t = (await get(c.id)).targetSid!;
    sent = [];
    await cancelTransfer(owner, c.id);
    expect(posts(/^\/Calls\//)[0]).toMatchObject({ path: `/Calls/${t}`, body: { Status: "completed" } });
    expect(await get(c.id)).toMatchObject({ targetTo: null, held: false });
    await ev(c.id, "target", { CallSid: t, CallStatus: "completed" }, "party-old"); // the old one's last word changes nothing
    expect((await get(c.id)).state).toBe("ACTIVE");
  });

  it("a transfer to a teammate's browser: they see who it is, then have the call, and can hold or pass it on", async () => {
    const c = await held();
    await transferCall(owner, c.id, `user:${crew.id}`);
    const label = posts(/Participants$/).at(-1)!.body.Label, st = await phoneState(crew, { device: "dev-crew-01", ready: true });
    expect(st.enabled && st.calls[0]).toMatchObject({ id: c.id, offered: true, mine: false, by: "Olive", card: { name: `Jane ${tag}` } });
    expect(JSON.stringify(st)).not.toMatch(/owing|href/);
    await join(c.id, label);
    await completeTransfer(owner, c.id);
    expect(await get(c.id)).toMatchObject({ state: "ACTIVE", userId: crew.id, agentLabel: label, agentIn: true, targetTo: null, leaving: false, wantHold: false, held: false });
    expect(posts(/Participants\/agent/).map((s) => s.method)).toEqual(["POST", "DELETE"]);
    expect(posts(/^\/Calls\//).at(-1)).toMatchObject({ path: "/Calls/v3:agent", body: { Status: "completed" } }); // the old browser is really off the phone
    await join(c.id, "agent", "leave"); // the old side's goodbye is not theirs
    expect((await get(c.id)).agentIn).toBe(true);
    await expect(holdCall(owner, c.id, true)).rejects.toThrow(TransitionError);
    sent = [];
    await holdCall(crew, c.id, true);
    expect(posts(/Participants\/customer/)[0].body).toMatchObject({ Hold: "true" });
    await transferCall(crew, c.id, "5875550177");
    await completeTransfer(crew, c.id);
    expect(posts(new RegExp(`Participants/${label}`)).map((s) => s.method)).toEqual(["POST", "DELETE"]);
  });

  it("calls out: our browser first, then them, showing our number; no answer is logged", async () => {
    const id = await callOut(owner, { to: number, device: "dev-owner-1" });
    expect(posts(/Participants$/)[0].body).toMatchObject({ Label: "agent", To: `sip:gen${owner.id}@sip.telnyx.com?X-Etc-Call=${id}` });
    await expect(callOut(owner, { to: number, device: "dev-owner-1" })).rejects.toThrow("already on a call");
    await join(id, "agent"); await join(id, "agent");
    const them = posts(/Participants$/).slice(1);
    expect(them).toHaveLength(1); // rung once however often we're told
    expect(them[0].body).toMatchObject({ Label: "customer", To: number, From: "+14036568200", EarlyMedia: "true", EndConferenceOnExit: "true" });
    const sid = (await get(id)).customerSid!;
    await ev(id, "customer", { CallSid: sid, CallStatus: "no-answer" });
    expect(await db.callLog.findUnique({ where: { providerId: sid } })).toMatchObject({ direction: "OUT", status: "no_answer", to: number, clientId: client.id });
  });

  it("only dials ordinary Canadian and US numbers", async () => {
    for (const to of ["+442071838750", "911", "19005550123", "12425550123", "4036568200", "", null]) await expect(callOut(owner, { to, device: "dev-owner-1" })).rejects.toThrow(TransitionError);
    const c = await answered();
    for (const to of ["+442071838750", "19005550123", "user:nobody", "sip:x@evil.com", "12425550123"]) await expect(transferCall(owner, c.id, to)).rejects.toThrow(TransitionError);
    expect(posts(/Participants$/)).toEqual([]);
  });

  it("someone else's call can't be touched", async () => {
    const c = await held();
    sent = [];
    for (const f of [() => holdCall(crew, c.id, false), () => transferCall(crew, c.id, "5875550177"), () => completeTransfer(crew, c.id), () => cancelTransfer(crew, c.id)]) await expect(f()).rejects.toThrow(TransitionError);
    await hangUp(crew, c.id);
    await expect(holdCall({ ...owner, businessId: "other" }, c.id, false)).rejects.toThrow(TransitionError);
    expect(sent).toEqual([]);
    expect((await get(c.id)).state).toBe("ACTIVE");
  });

  it("a Telnyx failure is a message and can be tried again", async () => {
    const c = await answered();
    fail = "/Calls/";
    await expect(holdCall(owner, c.id, true)).rejects.toThrow("phone service");
    expect(await get(c.id)).toMatchObject({ wantHold: false, moving: false });
    fail = "";
    await holdCall(owner, c.id, true);
    expect(await get(c.id)).toMatchObject({ wantHold: true, moving: true });
  });

  it("a try that moved only the browser is finished by the next one, or by the customer's own Dial", async () => {
    const c = await answered();
    fail = `/Calls/${c.sid}`;
    await expect(holdCall(owner, c.id, true)).rejects.toThrow("phone service");
    await join(c.id, "agent"); // the browser did get there
    fail = ""; sent = [];
    await holdCall(owner, c.id, true);
    expect(posts(/^\/Calls\//).map((s) => s.path)).toEqual([`/Calls/${c.sid}`]); // the customer, and not the browser again
    const d = await answered();
    fail = `/Calls/${d.sid}`;
    await expect(holdCall(owner, d.id, true)).rejects.toThrow("phone service");
    fail = "";
    expect(await (await after(req("/after", { CallSid: d.sid, From: number, DialCallStatus: "completed" }))).text()).toContain("<Conference");
  });

  it("a handover Telnyx refuses stays ours, and can be pressed again", async () => {
    const c = await held();
    await transferCall(owner, c.id, "5875550177");
    const label = posts(/Participants$/).at(-1)!.body.Label;
    await join(c.id, label);
    fail = "DELETE /Conferences";
    await expect(completeTransfer(owner, c.id)).rejects.toThrow("phone service");
    expect(await get(c.id)).toMatchObject({ state: "ACTIVE", userId: owner.id, targetLabel: label, agentIn: true });
    fail = "";
    await completeTransfer(owner, c.id);
    expect(await get(c.id)).toMatchObject({ state: "TRANSFERRED", targetLabel: null });
  });

  it("a transfer called off while Telnyx was still placing it: that leg is ended", async () => {
    const c = await held();
    let go = () => {};
    hold = () => new Promise((r) => { go = r; });
    const placing = transferCall(owner, c.id, "5875550177");
    await vi.waitFor(async () => expect((await get(c.id)).targetSid).toBe("asking"));
    await cancelTransfer(owner, c.id);
    sent = [];
    go();
    await placing;
    expect(posts(/^\/Calls\//)).toEqual([expect.objectContaining({ body: { Status: "completed" } })]);
    expect((await get(c.id)).targetSid).toBeNull();
  });

  it("an old transfer's last word can't cancel a new one", async () => {
    const c = await held();
    await transferCall(owner, c.id, "5875550177");
    const old = await get(c.id);
    await cancelTransfer(owner, c.id);
    await transferCall(owner, c.id, "5875550123");
    const now = await get(c.id);
    const read = vi.spyOn(db.liveCall, "findUnique").mockResolvedValue({ ...old, customerSid: c.sid } as never); // read before, written after
    await ev(c.id, "target", { CallSid: old.targetSid!, CallStatus: "completed" }, old.targetLabel!);
    read.mockRestore();
    await db.liveCall.update({ where: { id: c.id }, data: { targetSid: "asking" } }); // even while the new one has no id yet
    await ev(c.id, "target", { CallSid: old.targetSid!, CallStatus: "completed" }, old.targetLabel!);
    expect(await get(c.id)).toMatchObject({ targetLabel: now.targetLabel, targetTo: "+15875550123" });
  });

  it("a returned transfer rings the sender, then a teammate, then gives up; nobody who's left", async () => {
    const c = await held();
    await transferCall(owner, c.id, "5875550123");
    await completeTransfer(owner, c.id);
    await join(c.id, "agent", "leave");
    sent = [];
    await ev(c.id, "target", { CallSid: (await get(c.id)).targetSid!, CallStatus: "no-answer" });
    let row = await get(c.id);
    expect(row.userId).toBe(owner.id);
    const st = await phoneState(owner, { device: "dev-owner-1", ready: true });
    expect(st.enabled && st.calls.find((x) => x.id === c.id)).toMatchObject({ returning: true, mine: true }); // rings; the browser asks before answering
    await ev(c.id, "agent", { CallSid: row.agentSid!, CallStatus: "no-answer" });
    row = await get(c.id);
    expect(row.userId).toBe(crew.id);
    expect(posts(/Participants$/).map((s) => s.body.To.split("?")[0])).toEqual([`sip:gen${owner.id}@sip.telnyx.com`, `sip:gen${crew.id}@sip.telnyx.com`]);
    sent = [];
    await ev(c.id, "agent", { CallSid: row.agentSid!, CallStatus: "no-answer" });
    expect(posts(/^\/Calls\//)[0]).toMatchObject({ path: `/Calls/${c.sid}`, body: { Texml: expect.stringContaining(">Sorry") } });

    const d = await held();
    await transferCall(owner, d.id, "5875550123");
    await completeTransfer(owner, d.id);
    await join(d.id, "agent", "leave");
    await db.user.update({ where: { id: owner.id }, data: { active: false } });
    sent = [];
    await ev(d.id, "target", { CallSid: (await get(d.id)).targetSid!, CallStatus: "busy" });
    await db.user.update({ where: { id: owner.id }, data: { active: true } });
    expect(posts(/Participants$/).map((s) => s.body.To.split("?")[0])).toEqual([`sip:gen${crew.id}@sip.telnyx.com`]);
  });

  it("after we've left, Telnyx sends no room events: their own answer is enough", async () => {
    const c = await held(); // handed over blind, answered by a number
    await transferCall(owner, c.id, "5875550123");
    await completeTransfer(owner, c.id);
    await join(c.id, "agent", "leave");
    sent = [];
    await ev(c.id, "target", { CallSid: (await get(c.id)).targetSid!, CallStatus: "in-progress" });
    expect(await get(c.id)).toMatchObject({ state: "TRANSFERRED", held: false });
    expect(posts(/Participants\/customer/)[0].body).toEqual({ Hold: "false" });

    const d = await held(); // came back to us
    await transferCall(owner, d.id, "5875550123");
    await completeTransfer(owner, d.id);
    await join(d.id, "agent", "leave");
    await ev(d.id, "target", { CallSid: (await get(d.id)).targetSid!, CallStatus: "busy" });
    sent = [];
    await ev(d.id, "agent", { CallSid: "v3:not-ours", CallStatus: "in-progress" });
    expect((await get(d.id)).held).toBe(true);
    await ev(d.id, "agent", { CallSid: (await get(d.id)).agentSid!, CallStatus: "in-progress" });
    expect(await get(d.id)).toMatchObject({ state: "ACTIVE", userId: owner.id, agentIn: true, held: false, tried: [] });
    expect(posts(/Participants\/customer/)[0].body).toEqual({ Hold: "false" });
  });

  it("Telnyx's ending never came: it's asked, and only a call it says is over is closed", async () => {
    const sid = `v3:lost${++n}${tag}`, begun = new Date(Date.now() - 104 * 60_000), end = new Date(begun.getTime() + 7000);
    const c = await db.liveCall.create({ data: { businessId: bid, clientId: client.id, direction: "IN", number, state: "ACTIVE", elsewhere: true, customerSid: sid, startedAt: begun, answeredAt: begun } });
    const shown = async () => { const s = await phoneState(owner, {}); return s.enabled && s.calls.some((x) => x.id === c.id); };
    await reconcileCalls(); // no plain answer
    dead[sid] = { is_alive: true };
    await reconcileCalls();
    dead[sid] = { is_alive: false, end_time: end.toISOString() };
    fail = `GET /calls/${sid}`;
    await reconcileCalls();
    expect(await shown()).toBe(true);
    fail = "";
    await reconcileCalls();
    expect(await shown()).toBe(false);
    expect(await get(c.id)).toMatchObject({ state: "ENDED", endedAt: end });
    expect(await db.callLog.findUnique({ where: { providerId: sid } })).toMatchObject({ status: "answered", durationSec: 7 });
  });

  it("a lost call out frees whoever placed it", async () => {
    const c = await db.liveCall.create({ data: { businessId: bid, direction: "OUT", number, state: "RINGING", userId: owner.id, agentSid: "v3:lostout", startedAt: new Date(Date.now() - 5 * 60_000) } });
    dead["v3:lostout"] = { is_alive: false, end_time: null as unknown as string };
    await reconcileCalls();
    expect((await get(c.id)).state).toBe("ENDED");
  });

  describe("press 1", () => {
    /** An incoming call, ringing; the office phone's leg is known by its first event. */
    async function ringing() {
      const sid = `v3:p1${++n}${tag}`, xml = await (await voice(req("", { CallSid: sid, From: number }))).text();
      const c = await db.liveCall.findUniqueOrThrow({ where: { customerSid: sid } });
      await vi.waitFor(() => expect(posts(/^\/Calls$/).length).toBeGreaterThan(0));
      await ev(c.id, "cell", { CallSid: "v3:cell", CallStatus: "initiated" }, "office");
      return { id: c.id, sid, xml };
    }
    const afterRing = (sid: string, form = {}) => after(req("/after", { CallSid: sid, From: number, CallStatus: "in-progress", DialCallStatus: "no-answer", ...form })).then((r) => r.text());

    it("asks whoever picks up, and connects only on 1", async () => {
      const c = await ringing();
      const ask = await ev(c.id, "ask", { CallSid: "v3:cell", CallStatus: "in-progress" }, "office");
      expect(ask).toContain(`>Business call from Jane ${tag}. Press 1 to take it.</Say></Gather><Hangup/>`);
      expect(await get(c.id)).toMatchObject({ state: "RINGING", answeredAt: null });
      expect((await legs(c.id)).map((l) => l.state)).toEqual(["asking"]); // picked up isn't answered: it may be voicemail
      for (const Digits of ["2", ""]) expect(await ev(c.id, "accept", { CallSid: "v3:cell", Digits }, "office")).toContain("<Response><Hangup/>");
      expect((await get(c.id)).state).toBe("RINGING");
      sent = [];
      const xml = await ev(c.id, "accept", { CallSid: "v3:cell", Digits: "1" }, "office");
      expect(xml).toContain('participantLabel="agent"');
      expect(posts(/^\/Calls\//)[0]).toMatchObject({ path: `/Calls/${c.sid}`, body: { Texml: expect.stringContaining('participantLabel="customer"') } });
      expect(await get(c.id)).toMatchObject({ state: "ACTIVE", elsewhere: true, answeredBy: "Shop" });
      const st = await phoneState(owner, { device: "dev-owner-1" });
      expect(st.enabled && st.calls.find((x) => x.id === c.id)?.by).toBe("Shop");
      await ev(c.id, "end", { CallSid: c.sid });
      expect(await db.callLog.findUnique({ where: { providerId: c.sid } })).toMatchObject({ status: "answered" });
    });

    it("voicemail picks up: the caller keeps ringing while it's asked, then gets the assistant", async () => {
      vi.stubEnv("TELNYX_ASSISTANT_ID", "asst");
      const c = await ringing();
      await ev(c.id, "ask", { CallSid: "v3:cell" }, "office");
      await db.liveCall.update({ where: { id: c.id }, data: { ringAt: new Date(Date.now() - 16_000) } }); // the browsers' 15 s are up
      expect(await afterRing(c.sid)).toMatch(/ringback\.mp3<\/Play><Redirect/);
      await ev(c.id, "cell", { CallSid: "v3:cell", CallStatus: "completed" }, "office"); // nobody pressed anything
      expect(await afterRing(c.sid)).toContain('<AIAssistant id="asst"/>');
      expect(await db.callLog.findUnique({ where: { providerId: c.sid } })).toMatchObject({ status: "assistant" });
    });

    it("never waits on it for long", async () => {
      const c = await ringing();
      await ev(c.id, "ask", { CallSid: "v3:cell" }, "office");
      await db.liveCall.update({ where: { id: c.id }, data: { ringAt: new Date(Date.now() - 28_000) } });
      sent = [];
      expect(await afterRing(c.sid)).toContain(">Sorry");
      await vi.waitFor(() => expect(posts(/^\/Calls\/v3:cell/)[0]?.body).toEqual({ Status: "completed" })); // and their phone is let go
    });

    it("a browser answers first: the office phone stops, and 1 is too late", async () => {
      const c = await ringing(), p = await db.softphone.findFirstOrThrow({ where: { userId: owner.id } });
      sent = [];
      await ev(c.id, "leg", { CallSid: "v3:agent", CallStatus: "in-progress" }, p.id);
      expect(posts(/^\/Calls\/v3:cell/)[0].body).toEqual({ Status: "completed" });
      expect(await ev(c.id, "ask", { CallSid: "v3:cell" }, "office")).toContain("Someone else has this call");
      expect(await ev(c.id, "accept", { CallSid: "v3:cell", Digits: "1" }, "office")).toContain("Someone else has this call");
      expect(await get(c.id)).toMatchObject({ userId: owner.id, elsewhere: false });
    });

    it("answered before we knew the office leg's id: it's ended when it turns up", async () => {
      const sid = `v3:p1${++n}${tag}`;
      await voice(req("", { CallSid: sid, From: number }));
      const c = await db.liveCall.findUniqueOrThrow({ where: { customerSid: sid } }), p = await db.softphone.findFirstOrThrow({ where: { userId: owner.id } });
      await ev(c.id, "leg", { CallSid: "v3:agent", CallStatus: "in-progress" }, p.id);
      sent = [];
      await ev(c.id, "cell", { CallSid: "v3:late", CallStatus: "initiated" }, "office");
      expect(posts(/^\/Calls\/v3:late/)[0].body).toEqual({ Status: "completed" });
    });

    it("1 pressed just as the ringing ends: it's theirs, and not logged as missed", async () => {
      const c = await ringing();
      await ev(c.id, "ask", { CallSid: "v3:cell" }, "office");
      await db.liveCall.update({ where: { id: c.id }, data: { ringAt: new Date(Date.now() - 28_000) } });
      const real = db.liveCall.findFirst.bind(db.liveCall);
      const spy = vi.spyOn(db.liveCall, "findFirst").mockImplementationOnce(((a: never) => real(a).then(async (r) => { await ev(c.id, "accept", { CallSid: "v3:cell", Digits: "1" }, "office"); return r; })) as never);
      expect(await afterRing(c.sid)).toContain('participantLabel="customer"');
      spy.mockRestore();
      expect(await get(c.id)).toMatchObject({ state: "ACTIVE", answeredBy: "Shop" });
      expect(await db.callLog.count({ where: { providerId: c.sid } })).toBe(0);
    });

    it("pressed 1 after it was given up on: too late", async () => {
      const c = await ringing();
      await rangOut(c.id);
      expect(await afterRing(c.sid)).toContain(">Sorry");
      expect(await ev(c.id, "accept", { CallSid: "v3:cell", Digits: "1" }, "office")).toContain("Someone else has this call");
    });

    it("a browser and the office leg's id at the same moment: the leg is still ended", async () => {
      const sid = `v3:p1${++n}${tag}`;
      await voice(req("", { CallSid: sid, From: number }));
      const c = await db.liveCall.findUniqueOrThrow({ where: { customerSid: sid } }), p = await db.softphone.findFirstOrThrow({ where: { userId: owner.id } });
      sent = [];
      await Promise.all([ev(c.id, "leg", { CallSid: "v3:agent", CallStatus: "in-progress" }, p.id), ev(c.id, "cell", { CallSid: "v3:same", CallStatus: "initiated" }, "office")]);
      expect(posts(/^\/Calls\/v3:same/).length).toBeGreaterThan(0);
    });

    it("the caller was moved but noting it failed: whoever pressed 1 still joins them", async () => {
      const c = await ringing();
      await ev(c.id, "ask", { CallSid: "v3:cell" }, "office");
      const bad = vi.spyOn(db.liveCall, "update").mockRejectedValueOnce(new Error("db down"));
      expect(await ev(c.id, "accept", { CallSid: "v3:cell", Digits: "1" }, "office")).toContain('participantLabel="agent"');
      bad.mockRestore();
      expect(await get(c.id)).toMatchObject({ state: "ACTIVE", answeredBy: "Shop" });
    });

    it("Telnyx won't move the caller: they keep ringing, and someone else can answer", async () => {
      const c = await ringing();
      fail = `/Calls/${c.sid}`;
      expect(await ev(c.id, "accept", { CallSid: "v3:cell", Digits: "1" }, "office")).toContain("didn&apos;t work");
      expect(await get(c.id)).toMatchObject({ state: "RINGING", answeredAt: null, moving: false, agentSid: null });
      fail = "";
      expect(await ev(c.id, "accept", { CallSid: "v3:cell", Digits: "1" }, "office")).toContain("Someone else has this call"); // Telnyx sending the same press again doesn't count: their side was hung up
      expect((await get(c.id)).state).toBe("RINGING");
    });

    it("no browser on: the caller hears it ring while the office phone does, then the apology", async () => {
      await db.softphone.updateMany({ where: { businessId: bid }, data: { ready: false } });
      const c = await ringing();
      expect(c.xml).toMatch(/<Response><Play>[^<]*ringback\.mp3<\/Play><Redirect/);
      expect(await afterRing(c.sid)).toContain("ringback.mp3");
      await ev(c.id, "cell", { CallSid: "v3:cell", CallStatus: "no-answer" }, "office");
      expect(await afterRing(c.sid)).toContain(">Sorry");
    });

    it("a transfer to the office presses 1 too; voicemail sends it back", async () => {
      const c = await held();
      await transferCall(owner, c.id, "office");
      const { targetLabel } = await get(c.id), call = posts(/^\/Calls$/).at(-1)!;
      expect(call.body).toMatchObject({ To: "+15873305279", Timeout: "25" });
      await ev(c.id, "cell", { CallSid: "v3:t", CallStatus: "initiated" }, targetLabel!);
      expect((await legs(c.id)).find((l) => l.label === targetLabel)).toMatchObject({ sid: "v3:t", name: "Shop" });
      await ev(c.id, "cell", { CallSid: "v3:t", CallStatus: "in-progress" }, targetLabel!); // picked up
      expect(await get(c.id)).toMatchObject({ targetIn: false, held: true });
      expect(await ev(c.id, "ask", { CallSid: "v3:t" }, targetLabel!)).toContain("Press 1");
      await completeTransfer(owner, c.id);
      const xml = await ev(c.id, "accept", { CallSid: "v3:t", Digits: "1" }, targetLabel!);
      expect(xml).toContain(`participantLabel="${targetLabel}" endConferenceOnExit="false"`);
      await vi.waitFor(async () => expect(await get(c.id)).toMatchObject({ state: "TRANSFERRED", held: false }));

      const d = await held();
      await transferCall(owner, d.id, "office");
      const label = (await get(d.id)).targetLabel!;
      await ev(d.id, "cell", { CallSid: "v3:t2", CallStatus: "initiated" }, label);
      await ev(d.id, "cell", { CallSid: "v3:t2", CallStatus: "completed" }, label); // voicemail: nobody pressed
      expect(await get(d.id)).toMatchObject({ targetTo: null, state: "ACTIVE", held: true });
      expect(await ev(d.id, "accept", { CallSid: "v3:t2", Digits: "1" }, label)).toContain("Someone else has this call");
    });

    it("a teammate's own number presses 1; anyone else's doesn't", async () => {
      await db.user.update({ where: { id: crew.id }, data: { phone: "403-555-0188" } });
      const c = await held();
      await transferCall(owner, c.id, "4035550188");
      expect((await get(c.id)).targetAsk).toBe(true);
      await cancelTransfer(owner, c.id);
      await transferCall(owner, c.id, "5875550177");
      expect((await get(c.id)).targetAsk).toBe(false);
      await db.user.update({ where: { id: crew.id }, data: { phone: null } });
    });
  });

  describe("several phones", () => {
    const TWO = { ...SET, callNumbers: [...SET.callNumbers, { name: "Van", number: "+14035550142" }] };
    const start2 = async () => {
      await db.user.update({ where: { id: crew.id }, data: { phone: "403-555-0188" } });
      await db.business.update({ where: { id: bid }, data: { settings: { ...TWO, callUserIds: [crew.id] } } });
      const sid = `v3:m${++n}${tag}`, xml = await (await voice(req("", { CallSid: sid, From: number }))).text();
      const c = await db.liveCall.findUniqueOrThrow({ where: { customerSid: sid } });
      await vi.waitFor(() => expect(posts(/^\/Calls$/)).toHaveLength(3));
      const l = Object.fromEntries((await legs(c.id)).map((x) => [x.name, x]));
      for (const [name, leg] of Object.entries(l)) await hit(c.id, "cell", leg.id, { CallSid: `v3:${name}`, CallStatus: "initiated" });
      return { id: c.id, sid, xml, l };
    };
    const hit = (call: string, k: string, x: string, form: Record<string, string>) => { const u = new URL(eventUrl(call, k, x)); return event(req(u.pathname.replace("/api/telnyx/voice", "") + u.search, form)).then((r) => r.text()); };
    afterEach(async () => { await db.business.update({ where: { id: bid }, data: { settings: SET } }); await db.user.update({ where: { id: crew.id }, data: { phone: null } }); });

    it("ring together; the first to press 1 has it and the rest stop", async () => {
      const c = await start2();
      expect(posts(/^\/Calls$/).map((x) => x.body.To).sort()).toEqual(["+14035550142", "+14035550188", "+15873305279"]);
      for (const k of ["Casey", "Van"]) expect(await hit(c.id, "ask", c.l[k].id, { CallSid: `v3:${k}` })).toContain("Press 1");
      sent = [];
      expect(await hit(c.id, "accept", c.l.Van.id, { CallSid: "v3:Van", Digits: "1" })).toContain('participantLabel="agent"');
      expect(await get(c.id)).toMatchObject({ state: "ACTIVE", answeredBy: "Van" });
      await vi.waitFor(() => expect(posts(/^\/Calls\/v3:(Casey|Shop)$/).map((x) => x.path).sort()).toEqual(["/Calls/v3:Casey", "/Calls/v3:Shop"]));
      expect(posts(/^\/Calls\/v3:Van$/)).toEqual([]);
      expect(await hit(c.id, "accept", c.l.Casey.id, { CallSid: "v3:Casey", Digits: "1" })).toContain("Someone else has this call");
    });

    it("two press 1 at once: one has it", async () => {
      const c = await start2();
      const r = await Promise.all(["Casey", "Van"].map((k) => hit(c.id, "accept", c.l[k].id, { CallSid: `v3:${k}`, Digits: "1" })));
      expect(r.filter((x) => x.includes('participantLabel="agent"'))).toHaveLength(1);
      expect(r.filter((x) => x.includes("Someone else"))).toHaveLength(1);
    });

    it("one person's voicemail doesn't stop the others; the caller waits while anyone is still ringing or being asked", async () => {
      const c = await start2();
      await hit(c.id, "ask", c.l.Van.id, { CallSid: "v3:Van" });
      await hit(c.id, "cell", c.l.Van.id, { CallSid: "v3:Van", CallStatus: "completed" });
      const ring = () => after(req("/after", { CallSid: c.sid, From: number, CallStatus: "in-progress", DialCallStatus: "no-answer" })).then((r) => r.text());
      expect(await ring()).toContain("ringback.mp3");
      for (const k of ["Casey", "Shop"]) await hit(c.id, "cell", c.l[k].id, { CallSid: `v3:${k}`, CallStatus: "no-answer" });
      expect(await ring()).toContain(">Sorry");
    });

    it("a browser picks up: all the phones stop", async () => {
      const c = await start2(), p = await db.softphone.findFirstOrThrow({ where: { userId: owner.id } });
      sent = [];
      await ev(c.id, "leg", { CallSid: "v3:agent", CallStatus: "in-progress" }, p.id);
      expect(posts(/^\/Calls\/v3:(Casey|Shop|Van)$/)).toHaveLength(3);
    });

    it("a transfer to the office rings them all; it comes back only when the last one has gone", async () => {
      const c = await held();
      await db.business.update({ where: { id: bid }, data: { settings: TWO } });
      sent = [];
      await transferCall(owner, c.id, "office");
      expect(posts(/^\/Calls$/)).toHaveLength(2);
      const label = (await get(c.id)).targetLabel!, [a, b] = (await legs(c.id)).filter((l) => l.label === label);
      await hit(c.id, "cell", a.id, { CallSid: "v3:a", CallStatus: "no-answer" });
      expect((await get(c.id)).targetLabel).toBe(label);
      expect(await hit(c.id, "accept", b.id, { CallSid: "v3:b", Digits: "1" })).toContain(`participantLabel="${label}"`);
      expect(await get(c.id)).toMatchObject({ targetIn: true, targetName: b.name, targetSid: "v3:b" });
      await cancelTransfer(owner, c.id);
      await transferCall(owner, c.id, "office");
      const again = (await get(c.id)).targetLabel!, two = (await legs(c.id)).filter((l) => l.label === again);
      for (const l of two) await hit(c.id, "cell", l.id, { CallSid: `v3:${l.id}`, CallStatus: "busy" });
      expect(await get(c.id)).toMatchObject({ targetTo: null, state: "ACTIVE" });
    });

    it("one phone stops while another is still being placed, and that one can't be: the transfer is over", async () => {
      const c = await held();
      await db.business.update({ where: { id: bid }, data: { settings: TWO } });
      let go = () => {}, waiting = false;
      const real = fetch;
      vi.stubGlobal("fetch", vi.fn(async (u: string, i?: RequestInit) => {
        if (String(u).endsWith("/Calls") && String(i?.body).includes("4035550142")) { waiting = true; await new Promise<void>((r) => { go = r; }); return new Response("{}", { status: 500 }); } // Van: slow, then refused
        return real(u, i);
      }));
      const placing = transferCall(owner, c.id, "office");
      await vi.waitFor(() => expect(waiting).toBe(true));
      const label = (await get(c.id)).targetLabel!, shop = (await legs(c.id)).find((l) => l.label === label && l.name === "Shop")!;
      await hit(c.id, "cell", shop.id, { CallSid: "v3:s", CallStatus: "busy" });
      expect((await get(c.id)).targetLabel).toBe(label);
      go();
      await placing;
      expect(await get(c.id)).toMatchObject({ targetTo: null, targetLabel: null, state: "ACTIVE" });
    });

    it("quiet hours, people who left, and our own number aren't rung", async () => {
      const at = (h: number) => new Date(`2026-11-28T${String((h + 6) % 24).padStart(2, "0")}:30:00Z`);
      await db.user.update({ where: { id: crew.id }, data: { phone: "403-555-0188" } });
      await db.business.update({ where: { id: bid }, data: { settings: { ...SET, callUserIds: [crew.id], callFromHour: 8, callToHour: 20 } } });
      expect((await officePhones(bid, at(12))).map((p) => p.name)).toEqual(["Casey", "Shop"]);
      expect(await officePhones(bid, at(21))).toEqual([]);
      await db.user.update({ where: { id: crew.id }, data: { active: false } });
      expect((await officePhones(bid, at(12))).map((p) => p.name)).toEqual(["Shop"]);
      await db.user.update({ where: { id: crew.id }, data: { active: true, phone: "403-656-8200" } });
      expect((await officePhones(bid, at(12))).map((p) => p.name)).toEqual(["Shop"]);
    });

    it("phones in the CRM can be left out", async () => {
      await db.business.update({ where: { id: bid }, data: { settings: { ...SET, callBrowsers: "off" } } });
      expect(await (await voice(req("", { CallSid: `v3:nb${tag}`, From: number }))).text()).not.toContain("<Sip");
    });
  });

  describe("asked for the office", () => {
    const inAi = async () => {
      vi.stubEnv("TELNYX_ASSISTANT_ID", "asst");
      await db.softphone.updateMany({ where: { businessId: bid }, data: { ready: false } });
      await db.business.update({ where: { id: bid }, data: { settings: { callRingSeconds: 15 } } }); // nobody rings: straight to the assistant
      const sid = `v3:ai${++n}${tag}`;
      expect(await (await voice(req("", { CallSid: sid, From: number }))).text()).toContain("AIAssistant");
      await db.business.update({ where: { id: bid }, data: { settings: SET } });
      return { sid, id: (await db.liveCall.findUniqueOrThrow({ where: { customerSid: sid } })).id };
    };
    it("rings the phones; whoever presses 1 is connected", async () => {
      const c = await inAi();
      sent = [];
      expect(await tools.ring_office(bid, number, {}, c.sid)).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(posts(new RegExp(`^/Calls/${c.sid}$`))[0]?.body.Texml).toContain("ringback.mp3")); // off the assistant, hearing it ring
      await vi.waitFor(() => expect(posts(/^\/Calls$/)[0]?.body.To).toBe("+15873305279"));
      expect(await ev(c.id, "accept", { CallSid: "v3:cell", Digits: "1" }, "office")).toContain('participantLabel="agent"');
      expect(await get(c.id)).toMatchObject({ state: "ACTIVE", answeredBy: "Shop" });
      await ev(c.id, "end", { CallSid: c.sid });
      expect((await get(c.id)).state).toBe("ENDED");
    });
    it("the card says why they were sent over, with the booking so far and what's on the go", async () => {
      const c = await inAi();
      // A booking that didn't go through is kept, and is the reason until the assistant gives one.
      expect((await tools.book(bid, number, { address: "12 Evergreen Dr SW", services: ["No such service"], payment: "Cash" }, c.sid)).error).toBeTruthy();
      expect(await get(c.id)).toMatchObject({ aiReason: expect.stringContaining("Booking failed"), aiDraft: { address: "12 Evergreen Dr SW", services: ["No such service"], payment: "Cash" } });
      const r = await db.request.create({ data: { businessId: bid, clientId: client.id, number: 9000 + n, source: "PHONE", title: `Gutters ${tag}`, services: [] } });
      await tools.ring_office(bid, number, { reason: "Asked for a person partway through booking", services: ["Snow shovelling"], plan: "Every snowfall", cars: 2 }, c.sid);
      await vi.waitFor(async () => expect((await get(c.id)).state).toBe("RINGING"));
      const card = async (u: typeof owner) => { const s = await phoneState(u, { device: u === owner ? "dev-owner-1" : "dev-crew-01" }); return s.enabled ? s.calls.find((x) => x.id === c.id)?.card : undefined; };
      await db.liveCall.update({ where: { id: c.id }, data: { userId: crew.id } }); // so crew see it too
      const o = await card(owner), k = await card(crew);
      expect(o).toMatchObject({ reason: "Asked for a person partway through booking", draft: { lines: ["Snow shovelling · Every snowfall", "Driveway fits 2"], href: `/requests/new?client=${client.id}&call=${c.id}` } });
      expect(o && "bookings" in o && o.bookings).toContainEqual({ label: `Request #${r.number}: Gutters ${tag}`, href: `/requests/${r.id}` });
      expect(k).toMatchObject({ reason: "Asked for a person partway through booking", draft: { lines: ["Snow shovelling · Every snowfall", "Driveway fits 2"] } });
      expect(JSON.stringify(k)).not.toMatch(/href|Request #|notes|email/);
      await db.request.delete({ where: { id: r.id } });
    });
    it("nobody picks up: back to the assistant, which says so and won't try again", async () => {
      const c = await inAi();
      await tools.ring_office(bid, number, {}, c.sid);
      await vi.waitFor(() => expect(posts(/^\/Calls$/).length).toBeGreaterThan(0));
      await rangOut(c.id);
      const back = await (await after(req("/after", { CallSid: c.sid, From: number, CallStatus: "in-progress" }))).text();
      expect(back).toContain("AIAssistant");
      expect(await db.callLog.findUnique({ where: { providerId: c.sid } })).toMatchObject({ status: "assistant" }); // still one call
      const s = await callStart(bid, number, true, c.sid);
      expect(s.greeting).toMatch(/^Sorry, nobody could pick up/);
      expect(s.office).toContain("request_callback");
      expect((await tools.ring_office(bid, number, {}, c.sid)).error).toContain("request_callback");
      expect((await callStart(bid, number, true, "v3:another")).greeting).toMatch(/^Hi Jane\./);
    });
    it("hangs up while it rings: that's the end", async () => {
      const c = await inAi();
      await tools.ring_office(bid, number, {}, c.sid);
      await vi.waitFor(() => expect(posts(/^\/Calls$/).length).toBeGreaterThan(0));
      expect(await (await after(req("/after", { CallSid: c.sid, From: number, CallStatus: "completed" }))).text()).toContain("<Hangup/>");
      expect((await get(c.id)).state).toBe("ENDED");
    });
    it("a message instead, nobody to ring, by text, or Telnyx refusing: nothing is moved", async () => {
      const c = await inAi();
      sent = [];
      await db.business.update({ where: { id: bid }, data: { settings: { ...SET, callOffice: "message" } } });
      expect((await tools.ring_office(bid, number, {}, c.sid)).error).toContain("request_callback");
      await db.business.update({ where: { id: bid }, data: { settings: {} } });
      expect((await tools.ring_office(bid, number, {}, c.sid)).error).toContain("Nobody is at a phone");
      await db.business.update({ where: { id: bid }, data: { settings: SET } });
      expect((await tools.ring_office(bid, number, {}, "")).error).toContain("only works on a phone call");
      expect((await tools.ring_office("other", number, {}, c.sid).catch((e) => ({ error: String(e) }))).error).toBeTruthy();
      expect(sent).toEqual([]);
      fail = `/Calls/${c.sid}`;
      await tools.ring_office(bid, number, {}, c.sid);
      await vi.waitFor(async () => expect((await legs(c.id)).map((l) => l.state)).toEqual(["gone"]));
      expect((await get(c.id)).state).toBe("ENDED"); // still with the assistant
    });
  });

  it("turned off, or a message chosen: callers hear the owner's words", async () => {
    vi.stubEnv("TELNYX_ASSISTANT_ID", "asst");
    await db.softphone.updateMany({ where: { businessId: bid }, data: { ready: false } });
    for (const o of [{ aiAnswers: "off" }, { callNoAnswer: "message" }]) {
      await db.business.update({ where: { id: bid }, data: { settings: { ...o, callMessage: "We're shut <today>." } } });
      const sid = `v3:off${++n}${tag}`;
      expect(await (await voice(req("", { CallSid: sid, From: number }))).text()).toContain(">We&apos;re shut &lt;today&gt;.</Say><Hangup/>");
      expect(await db.callLog.findUnique({ where: { providerId: sid } })).toMatchObject({ status: "missed" });
    }
    await db.business.update({ where: { id: bid }, data: { settings: SET } });
  });

  it("the caller hangs up on a plain answered call, or while it rings: it's closed and logged", async () => {
    const c = await answered();
    await ev(c.id, "leg", { CallSid: "v3:agent", CallStatus: "completed" }, "x");
    expect((await get(c.id)).state).toBe("ENDED");
    expect(await db.callLog.findUnique({ where: { providerId: c.sid } })).toMatchObject({ status: "answered" });

    const d = await answered(); // by the phone line's own report
    await status(req("/status", { CallSid: d.sid, CallStatus: "completed" }));
    expect((await get(d.id)).state).toBe("ENDED");

    const sid = `v3:gone${tag}`; // while ringing, with browsers: Telnyx calls it no-answer
    await voice(req("", { CallSid: sid, From: number }));
    expect(await (await after(req("/after", { CallSid: sid, From: number, CallStatus: "completed", DialCallStatus: "no-answer" }))).text()).toContain("<Hangup/>");
    expect(await db.callLog.findUnique({ where: { providerId: sid } })).toMatchObject({ status: "missed" });

    await db.business.update({ where: { id: bid }, data: { settings: { ...SET, missedCallText: true } } });
    await db.task.deleteMany({ where: { businessId: bid } });
    const sid2 = `${sid}2`; // while waiting on someone's phone: only the line reports it
    await voice(req("", { CallSid: sid2, From: number }));
    await status(req("/status", { CallSid: sid2, CallStatus: "no-answer" }));
    expect(await db.callLog.findUnique({ where: { providerId: sid2 } })).toMatchObject({ status: "missed" });
    expect(await db.task.count({ where: { businessId: bid } })).toBe(1);
    await db.task.deleteMany({ where: { businessId: bid } }); // the first delivery's follow-up failed: the next one does it
    await status(req("/status", { CallSid: sid2, CallStatus: "no-answer" }));
    expect(await db.task.count({ where: { businessId: bid } })).toBe(1);
    await db.business.update({ where: { id: bid }, data: { settings: SET } });
    expect((await status(req("/status", { CallSid: sid2, CallStatus: "completed" }, false))).status).toBe(401);
  });

  it("a held call whose browser side was moved isn't ended by that side's old report", async () => {
    const c = await held();
    await ev(c.id, "leg", { CallSid: "v3:agent", CallStatus: "completed" }, "x");
    expect((await get(c.id)).state).toBe("ACTIVE");
  });

  it("two presses make one call, and two joins ring the customer once", async () => {
    const r = await Promise.allSettled([callOut(owner, { to: number, device: "dev-owner-1" }), callOut(owner, { to: number, device: "dev-owner-1" })]);
    expect(r.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
    const id = (r.find((x) => x.status === "fulfilled") as PromiseFulfilledResult<string>).value;
    await db.liveCall.update({ where: { id }, data: { roomSid: "CF1" } });
    sent = [];
    await Promise.all([join(id, "agent"), join(id, "agent")]);
    expect(posts(/Participants$/)).toHaveLength(1);
  });

  it("crew see only a call that rang their browser; a tab just watching doesn't turn the phone off", async () => {
    const late = await db.softphone.create({ data: { businessId: bid, userId: crew.id, device: "dev-crew-99", credentialId: "c99", sipUsername: "gen99", ready: false } });
    await voice(req("", { CallSid: `v3:late${tag}`, From: number }));
    expect(await phoneState(crew, { device: "dev-crew-99", ready: true })).toMatchObject({ calls: [] }); // turned on after it started ringing
    expect((await db.softphone.findUniqueOrThrow({ where: { id: late.id } })).ready).toBe(true);
    await phoneState(crew, { device: "dev-crew-99" });
    expect((await db.softphone.findUniqueOrThrow({ where: { id: late.id } })).ready).toBe(true);
    await phoneState(crew, { device: "dev-crew-99", ready: false });
    expect((await db.softphone.findUniqueOrThrow({ where: { id: late.id } })).ready).toBe(false);
    await db.softphone.delete({ where: { id: late.id } });
  });

  it("nothing to ring: closed at once, logged as missed and followed up", async () => {
    await db.softphone.updateMany({ where: { businessId: bid }, data: { ready: false } });
    await db.business.update({ where: { id: bid }, data: { settings: { missedCallText: true } } });
    const sid = `v3:none${tag}`;
    expect(await (await voice(req("", { CallSid: sid, From: number }))).text()).toContain(">Sorry");
    expect(await db.liveCall.findUniqueOrThrow({ where: { customerSid: sid } })).toMatchObject({ state: "ENDED" });
    expect(await db.callLog.findUnique({ where: { providerId: sid } })).toMatchObject({ status: "missed" });
    expect(await db.task.count({ where: { businessId: bid, title: { startsWith: "Call back" } } })).toBe(1);
    await db.business.update({ where: { id: bid }, data: { settings: SET } });
  });

  it("an event link that isn't the one we gave Telnyx is refused, even with Telnyx's signature", async () => {
    const c = await answered(), d = await answered(), good = new URL(eventUrl(c.id, "end"));
    for (const path of [`/event?call=${c.id}&k=end`, `/event?call=${d.id}&k=end&s=${good.searchParams.get("s")}`, `/event?call=${c.id}&k=cell&s=${good.searchParams.get("s")}`]) expect((await event(req(path, { CallSid: c.sid, CallStatus: "in-progress" }))).status).toBe(401);
    expect((await get(c.id)).state).toBe("ACTIVE");
    expect((await get(d.id)).state).toBe("ACTIVE");
  });

  it("a hang up Telnyx refuses says so and can be pressed again; one already gone is fine", async () => {
    const c = await answered();
    fail = `/Calls/${c.sid}`;
    await expect(hangUp(owner, c.id)).rejects.toThrow("phone service");
    expect((await get(c.id)).state).toBe("ACTIVE");
    fail = "";
    await hangUp(owner, c.id);
    expect((await get(c.id)).state).toBe("ENDED");
  });

  it("the customer comes off hold before a handover is recorded", async () => {
    const c = await held();
    await transferCall(owner, c.id, "5875550123");
    await completeTransfer(owner, c.id);
    await join(c.id, "agent", "leave");
    const row = await get(c.id);
    fail = "Participants/customer";
    await expect(ev(c.id, "target", { CallSid: row.targetSid!, CallStatus: "in-progress" })).rejects.toThrow();
    expect(await get(c.id)).toMatchObject({ state: "ACTIVE", held: true, targetLabel: row.targetLabel });
    fail = "";
    await phoneState(owner, {}); // nobody's left on it and Telnyx won't say it again: the next poll finishes it
    expect(await get(c.id)).toMatchObject({ state: "TRANSFERRED", held: false });
  });

  it("a login that can't be saved isn't left in Telnyx", async () => {
    const bad = vi.spyOn(db.softphone, "upsert").mockRejectedValueOnce(new Error("db down"));
    await expect(softphoneToken(owner, "dev-owner-77")).rejects.toThrow("phone service");
    bad.mockRestore();
    expect(sent.filter((x) => x.method === "DELETE" && x.path.startsWith("/telephony_credentials/"))).toHaveLength(1);
  });

  it("a callback for one call can't touch another", async () => {
    const c = await answered();
    await after(req(`/after?call=${c.id}`, { CallSid: "v3:someone-else", From: number, DialCallStatus: "completed" }));
    expect((await get(c.id)).state).toBe("ACTIVE");
  });

  it("a log that fails leaves the call open for the next event to finish", async () => {
    const c = await answered();
    const bad = vi.spyOn(db, "$transaction").mockRejectedValueOnce(new Error("db down"));
    await expect(finish(c.id)).rejects.toThrow("db down");
    bad.mockRestore();
    expect((await get(c.id)).state).toBe("ACTIVE");
    await finish(c.id); await finish(c.id);
    expect((await get(c.id)).state).toBe("ENDED");
    expect(await db.callLog.count({ where: { providerId: c.sid } })).toBe(1);
  });

  it("one login that won't delete doesn't keep the others", async () => {
    const gone = await db.user.create({ data: { businessId: bid, email: `${tag}-g@example.com`, role: "CREW", active: false } });
    for (const n of ["bad", "ok1", "ok2"]) await db.softphone.create({ data: { businessId: bid, userId: gone.id, device: `dev-${n}-xx`, credentialId: n, sipUsername: n } });
    fail = "DELETE /telephony_credentials/bad";
    await expect(sweepSoftphones()).rejects.toThrow("could not be removed");
    expect((await db.softphone.findMany({ where: { userId: gone.id } })).map((p) => p.credentialId)).toEqual(["bad"]);
    fail = "";
    await sweepSoftphones();
    expect(await db.softphone.count({ where: { userId: gone.id } })).toBe(0);
    await db.user.delete({ where: { id: gone.id } });
  });

  it("signs in again after a momentary Telnyx error", async () => {
    const real = fetch; let n503 = 1;
    vi.stubGlobal("fetch", vi.fn(async (u: string, i?: RequestInit) => (String(u).endsWith("/token") && n503-- > 0 ? new Response("{}", { status: 503 }) : real(u, i))));
    expect(await softphoneToken(owner, "dev-owner-1")).toMatchObject({ token: "header.payload.sig" });
  });

  it("makes one login per browser, and drops a person's when they leave", async () => {
    expect(await softphoneToken(crew, "dev-crew-02")).toMatchObject({ token: "header.payload.sig" });
    expect(await softphoneToken(crew, "dev-crew-02")).toMatchObject({ token: "header.payload.sig" });
    expect(posts(/^\/telephony_credentials$/)).toHaveLength(1);
    await expect(softphoneToken(crew, "../x")).rejects.toThrow(TransitionError);
    await db.user.update({ where: { id: crew.id }, data: { active: false } });
    sent = [];
    expect(await (await voice(req("", { CallSid: `v3:left${tag}`, From: number }))).text()).not.toContain(`gen${crew.id}`); // not rung from the moment they're off the team
    await sweepSoftphones();
    expect(sent.filter((s) => s.method === "DELETE" && s.path.startsWith("/telephony_credentials/")).length).toBeGreaterThanOrEqual(2);
    expect(await db.softphone.count({ where: { userId: crew.id } })).toBe(0);
  });
});
