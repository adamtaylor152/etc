// The browser phone against the real database, with Telnyx pretending: every request it would get is recorded.
import { generateKeyPairSync, sign } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as after } from "@/app/api/telnyx/voice/after/route";
import { POST as event } from "@/app/api/telnyx/voice/event/route";
import { POST as voice } from "@/app/api/telnyx/voice/route";
import { db } from "@/server/db";
import { TransitionError } from "@/server/status/visit";
import { callOut, cancelTransfer, completeTransfer, hangUp, holdCall, phoneState, softphoneToken, sweepSoftphones, transferCall } from "@/server/ops/softphone";

// Its own business, so the settings it changes don't reach other tests; the phone line answers as that one.
const ref = vi.hoisted(() => ({ bid: "" }));
vi.mock("@/server/db", async (orig) => ({ ...(await orig<typeof import("@/server/db")>()), businessId: async () => ref.bid }));

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const tag = `sp${Date.now().toString(36)}`;
const ENV = { TELNYX_API_KEY: "k", TELNYX_PUBLIC_KEY: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64"), TELNYX_FROM: "+14036568200", TELNYX_SOFTPHONE_CONNECTION_ID: "conn", TELNYX_TEXML_APP_ID: "app", VOICE_FORWARD_TO: "+15873305279", TELNYX_ASSISTANT_ID: "" };
let bid = "", sent: { method: string; path: string; body: Record<string, string> }[] = [], n = 0, fail = "";
let owner: { id: string; businessId: string; role: "OWNER" | "CREW" }, crew: typeof owner, client: { id: string };
const number = `+1403${String(Date.now()).slice(-7).replace(/^[01]/, "5")}`;

beforeAll(async () => {
  bid = ref.bid = (await db.business.create({ data: { name: tag, slug: tag } })).id;
  owner = await db.user.create({ data: { businessId: bid, email: `${tag}-o@example.com`, name: "Olive", role: "OWNER" } }) as typeof owner;
  crew = await db.user.create({ data: { businessId: bid, email: `${tag}-c@example.com`, name: "Casey", role: "CREW" } }) as typeof crew;
  client = await db.client.create({ data: { businessId: bid, firstName: "Jane", lastName: tag, email: `${tag}@example.com`, phone: number, source: "PHONE" } });
  await db.property.create({ data: { businessId: bid, clientId: client.id, formatted: "12 Evergreen Dr SW, Calgary, AB", normalized: tag } });
  for (const [u, d] of [[owner, "dev-owner-1"], [crew, "dev-crew-01"]] as const) await db.softphone.create({ data: { businessId: bid, userId: u.id, device: d, credentialId: `cred-${u.id}`, sipUsername: `gen${u.id}`, ready: true } });
});
beforeEach(async () => {
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
  sent = []; fail = "";
  await db.softphone.updateMany({ where: { userId: { in: [owner.id, crew.id] } }, data: { ready: true, seenAt: new Date() } });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = decodeURIComponent(String(url).replace(/^https:\/\/api\.telnyx\.com\/v2/, "").replace("/texml/Accounts/org", "")), b = init?.body;
    const body = b instanceof URLSearchParams ? Object.fromEntries(b) : b ? JSON.parse(String(b)) : {};
    if (fail && path.includes(fail)) return new Response('{"errors":[]}', { status: 500 });
    if (path === "/whoami") return Response.json({ data: { organization_id: "org" } });
    sent.push({ method: init?.method ?? "GET", path, body });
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
const ev = (call: string, k: string, form: Record<string, string>, phone = "") => event(req(`/event?call=${call}&k=${k}&phone=${phone}`, form)).then((r) => r.text());
const join = (call: string, who: string, what = "join") => ev(call, "room", { StatusCallbackEvent: `participant-${what}`, ParticipantLabel: who, ConferenceSid: "CF1" });
const start = (call: string) => ev(call, "room", { StatusCallbackEvent: "conference-start", ConferenceSid: "CF1" });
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
    expect(xml).toContain(">+15873305279</Number>");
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
    expect(await (await after(req(`/after?call=${c.id}`, { CallSid: sid, From: number, DialCallStatus: "no-answer" }))).text()).toContain("<Say>Sorry");
    expect((await get(c.id)).state).toBe("ENDED");
    expect(await db.callLog.findUnique({ where: { providerId: sid } })).toMatchObject({ status: "missed" });
    vi.stubEnv("TELNYX_ASSISTANT_ID", "asst");
    const sid2 = `${sid}2`;
    await voice(req("", { CallSid: sid2, From: number }));
    const c2 = await db.liveCall.findUniqueOrThrow({ where: { customerSid: sid2 } });
    expect(await (await after(req(`/after?call=${c2.id}`, { CallSid: sid2, From: number, DialCallStatus: "busy" }))).text()).toContain('<AIAssistant id="asst"/>');
    expect(await db.callLog.findUnique({ where: { providerId: sid2 } })).toMatchObject({ status: "assistant" });
  });

  it("holds with our music, and takes them off again", async () => {
    await db.business.update({ where: { id: bid }, data: { settings: { holdMusicId: "music1" } } });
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
    await transferCall(owner, c.id, "office");
    const add = posts(/Participants$/)[0];
    expect(add.body).toMatchObject({ To: "+15873305279", From: "+14036568200", Label: expect.stringMatching(/^party-/), EndConferenceOnExit: "false", EarlyMedia: "true" });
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
    expect(back.body).toMatchObject({ Label: "agent", To: expect.stringContaining(`gen${owner.id}`) });
    expect(posts(/Participants\/customer/)).toEqual([]); // the music keeps playing
    await join(c.id, "agent");
    expect(posts(/Participants\/customer/)[0].body).toEqual({ Hold: "false" });
    expect(await get(c.id)).toMatchObject({ state: "ACTIVE", userId: owner.id, targetTo: null, leaving: false });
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
    await transferCall(owner, c.id, "office");
    const t = (await get(c.id)).targetSid!;
    sent = [];
    await cancelTransfer(owner, c.id);
    expect(posts(/^\/Calls\//)[0]).toMatchObject({ path: `/Calls/${t}`, body: { Status: "completed" } });
    expect(await get(c.id)).toMatchObject({ targetTo: null, held: false });
    await ev(c.id, "target", { CallSid: t, CallStatus: "completed" }); // the old one's last word changes nothing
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
    await join(c.id, "agent", "leave"); // the old side's goodbye is not theirs
    expect((await get(c.id)).agentIn).toBe(true);
    await expect(holdCall(owner, c.id, true)).rejects.toThrow(TransitionError);
    sent = [];
    await holdCall(crew, c.id, true);
    expect(posts(/Participants\/customer/)[0].body).toMatchObject({ Hold: "true" });
    await transferCall(crew, c.id, "office");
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
    for (const to of ["+442071838750", "911", "19005550123", "4036568200", "", null]) await expect(callOut(owner, { to, device: "dev-owner-1" })).rejects.toThrow(TransitionError);
    const c = await answered();
    for (const to of ["+442071838750", "19005550123", "user:nobody", "sip:x@evil.com"]) await expect(transferCall(owner, c.id, to)).rejects.toThrow(TransitionError);
    expect(posts(/Participants$/)).toEqual([]);
  });

  it("someone else's call can't be touched", async () => {
    const c = await held();
    sent = [];
    for (const f of [() => holdCall(crew, c.id, false), () => transferCall(crew, c.id, "office"), () => completeTransfer(crew, c.id), () => cancelTransfer(crew, c.id)]) await expect(f()).rejects.toThrow(TransitionError);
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

  it("makes one login per browser, and drops a person's when they leave", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const first = softphoneToken(crew, "dev-crew-02");
    await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0)); // the wait for a new login
    await vi.runAllTimersAsync();
    expect(await first).toMatchObject({ token: "header.payload.sig" });
    vi.useRealTimers();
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
