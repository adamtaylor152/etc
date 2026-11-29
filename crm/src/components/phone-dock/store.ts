"use client";
// The browser phone, outside React so a call survives moving between pages. One tab holds the phone (a Web Lock); every
// open tab polls who's calling, so the screen pop shows whether or not the phone is on here.
// The browser only answers: calls out are placed by the server, which rings this browser first (we answer it ourselves).
import { useSyncExternalStore } from "react";
import type { Call, TelnyxRTC } from "@telnyx/webrtc";

type Linked = { label: string; href?: string };
export type Card = {
  name: string; number: string; known: boolean; address?: string | null; next?: string | null; redo?: boolean; href?: string; owing?: string | null;
  reason?: string; draft?: { lines: string[]; href?: string }; booked?: Linked; bookings?: Linked[]; // why the assistant sent them over, what it had so far, what's on the go
  email?: string | null; tags?: string[]; notes?: string | null; doNotService?: boolean; lastCall?: string | null;
};
export type LiveCall = {
  id: string; direction: "IN" | "OUT"; state: "RINGING" | "ACTIVE"; mine: boolean; here: boolean; offered: boolean; returning: boolean; by: string | null; onHold: boolean;
  target: { name: string; in: boolean } | null; leaving: boolean; since: string; card: Card;
};
export type Power = "off" | "starting" | "on" | "other-tab" | "blocked" | "failed";
type State = { power: Power; calls: LiveCall[]; people: { id: string; name: string }[]; office: boolean; ringing: string | null; talking: boolean; muted: boolean; busy: string | null; error: string | null };

let state: State = { power: "off", calls: [], people: [], office: false, ringing: null, talking: false, muted: false, busy: null, error: null };
const initial = state, listeners = new Set<() => void>();
const set = (p: Partial<State>) => { state = { ...state, ...p }; listeners.forEach((f) => f()); };
export const usePhone = () => useSyncExternalStore((f) => { listeners.add(f); return () => { listeners.delete(f); }; }, () => state, () => initial);

let client: TelnyxRTC | null = null, sdk: Call | null = null, invite: Call | null = null, audio: HTMLAudioElement | null = null;
let release: (() => void) | null = null, poller: ReturnType<typeof setInterval> | null = null, users = 0, polling = false;
const expecting = new Set<string>(); // calls this browser asked for: answered without asking

const ON = "etc-phone-on", DEVICE = "etc-phone-device";
function device() {
  let d = localStorage.getItem(DEVICE);
  if (!d) localStorage.setItem(DEVICE, (d = crypto.randomUUID()));
  return d;
}
async function post<T>(path: string, body: object): Promise<T> {
  const r = await fetch(`/api/phone/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new Error(j.error ?? "That didn’t work. Try again.");
  return j;
}

/** Ask the server what's going on (and say we're here, when the phone is on). */
async function poll() {
  if (polling) return;
  polling = true;
  try {
    const s = await post<{ enabled: boolean; calls?: LiveCall[]; people?: State["people"]; office?: boolean }>("state", { device: device(), ...(state.power === "on" ? { ready: true } : {}) });
    set({ calls: s.calls ?? [], people: s.people ?? [], office: !!s.office });
  } catch { /* offline for a moment: the next one will do */ } finally { polling = false; }
}

/** Mounted by the page frame. Keeps polling while any frame is up, and turns the phone back on where it was on. */
export function mountPhone() {
  users++;
  if (users === 1) {
    void poll();
    // ponytail: polls every 3s; server-sent events if it ever feels slow or there are many people.
    poller = setInterval(() => { if (state.power === "on" || document.visibilityState === "visible") void poll(); }, 3000);
    if (localStorage.getItem(ON) && state.power === "off") void turnOn();
  }
  return () => { if (--users === 0 && poller) { clearInterval(poller); poller = null; } }; // the phone itself stays connected between frames
}

const callId = (c: Call) => (c.options.customHeaders ?? []).find((h) => h.name.toLowerCase() === "x-etc-call")?.value ?? "";
const GONE = ["hangup", "destroy", "purge"];

function onCall(c: Call) {
  const s = String(c.state);
  if (s === "ringing" && c.direction === "inbound") {
    if (c === invite || c === sdk) return;
    const id = callId(c);
    // Only one we just asked for is picked up by itself; anything else rings, so nobody's microphone opens unasked.
    if (expecting.delete(id)) return answer(c);
    if (sdk) return; // already talking: it rings elsewhere
    invite = c;
    set({ ringing: id || "unknown" });
    void poll();
  } else if (s === "active") {
    if (c !== sdk) { sdk = c; invite = null; }
    if (audio && c.remoteStream) { audio.srcObject = c.remoteStream; void audio.play().catch(() => {}); }
    set({ ringing: null, talking: true, muted: false });
    void poll();
  } else if (GONE.includes(s)) {
    if (c === invite) { invite = null; set({ ringing: null }); }
    if (c === sdk) { sdk = null; set({ talking: false, muted: false }); }
    void poll();
  }
}
function answer(c: Call) {
  sdk = c; invite = null;
  set({ ringing: null });
  void c.answer();
}

if (typeof window !== "undefined") addEventListener("pagehide", () => { void sdk?.hangup(); }); // really leaving

export async function turnOn() {
  if (state.power === "on" || state.power === "starting") return;
  set({ power: "starting", error: null });
  // Only one tab can be the phone; the lock is held until it's turned off or the tab closes.
  const got = await new Promise<boolean>((res) => {
    if (!navigator.locks) return res(true);
    void navigator.locks.request("etc-phone", { ifAvailable: true }, (l) => {
      if (!l) return void res(false);
      res(true);
      return new Promise<void>((r) => { release = r; });
    });
  });
  if (!got) return set({ power: "other-tab" });
  try {
    (await navigator.mediaDevices.getUserMedia({ audio: true })).getTracks().forEach((t) => t.stop()); // ask for the microphone now, not mid-ring
  } catch {
    release?.(); release = null;
    localStorage.removeItem(ON);
    return set({ power: "blocked" });
  }
  try {
    const [{ TelnyxRTC }, { token }] = await Promise.all([import("@telnyx/webrtc"), post<{ token: string }>("token", { device: device() })]);
    if (!audio) { audio = document.createElement("audio"); audio.autoplay = true; document.body.append(audio); }
    const c = new TelnyxRTC({ login_token: token, ringtoneFile: "/ringtone.mp3", hangupOnBeforeUnload: false }); // it would hang up at the "Leave page?" warning, even on Stay
    client = c;
    c.remoteElement = audio;
    c.on("telnyx.ready", () => { if (client === c) { set({ power: "on", error: null }); localStorage.setItem(ON, "1"); void poll(); } });
    c.on("telnyx.error", () => { if (client === c && state.power === "starting") failed(null); });
    c.on("telnyx.notification", (n: { type: string; call?: Call }) => { if (n.type === "callUpdate" && n.call) onCall(n.call); });
    await c.connect();
    setTimeout(() => { if (client === c && state.power === "starting") failed(null); }, 20_000);
    renew(c);
  } catch (e) {
    failed(e instanceof Error ? e.message : null);
  }
}
/** Couldn't connect. A phone that had been on keeps trying: nobody's watching for it to have gone quiet. */
function failed(error: string | null) {
  turnOff(false);
  set({ power: "failed", error });
  if (localStorage.getItem(ON)) setTimeout(() => { if (state.power === "failed") void turnOn(); }, 30_000);
}

/** The login lasts a day: sign in again halfway, once nobody's talking. */
function renew(c: TelnyxRTC, wait = 12 * 3_600_000) {
  setTimeout(() => {
    if (client !== c) return;
    if (sdk || invite) return renew(c, 60_000);
    turnOff(false);
    void turnOn();
  }, wait);
}

export function turnOff(forget = true) {
  if (forget) localStorage.removeItem(ON);
  const c = client;
  // Only the tab that is the phone says it's off; others just watch.
  if (c) void post("state", { device: device(), ready: false }).catch(() => {});
  client = null; sdk = null; invite = null;
  void c?.disconnect();
  release?.(); release = null;
  set({ power: "off", ringing: null, talking: false, muted: false });
  void poll();
}

export const pickUp = () => { if (invite) answer(invite); };
/** Stop it ringing here. It keeps ringing for everyone else. */
export const ignore = () => { const c = invite; invite = null; set({ ringing: null }); void c?.hangup(); };
export function mute() {
  if (!sdk) return;
  if (state.muted) sdk.unmuteAudio(); else sdk.muteAudio();
  set({ muted: !state.muted });
}

/** A button that asks the server to do something to a call. */
export async function act(action: "hold" | "resume" | "transfer" | "complete" | "cancel" | "hangup", call: string, to?: string) {
  if (state.busy) return;
  set({ busy: action, error: null });
  try {
    const c = sdk;
    await post("act", { action, call, to });
    if (action === "hangup" && c && sdk === c) void c.hangup(); // not a new call that came in meanwhile
  } catch (e) { set({ error: (e as Error).message }); }
  set({ busy: null });
  await poll();
}
export async function callOut(to: string) {
  if (state.busy) return;
  set({ busy: "call", error: null });
  try {
    const { call } = await post<{ call: string }>("act", { action: "call", to, device: device() });
    expecting.add(call);
    if (invite && callId(invite) === call) { expecting.delete(call); pickUp(); } // it rang before the answer came back
  } catch (e) { set({ error: (e as Error).message }); }
  set({ busy: null });
  await poll();
}
