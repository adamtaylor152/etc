"use client";
import { myActions, myPhotos } from "./run-queue";
import { Bell, BellOff } from "lucide-react";
import { useEffect, useRef, useState } from "react";

/**
 * Registers the offline service worker (production only, so dev reloads stay simple). The build id in the URL makes
 * every deploy a new worker, which saves the new build's files and drops the old build's.
 */
export function ServiceWorker() {
  useEffect(() => {
    if (process.env.NODE_ENV === "production" && "serviceWorker" in navigator) navigator.serviceWorker.register(`/sw.js?v=${process.env.NEXT_PUBLIC_BUILD_ID ?? ""}`).catch(() => {});
  }, []);
  return null;
}

/**
 * On the sign-in page: forget the routes this device saved for offline use (client names, addresses, gate codes), so
 * the next person to pick up a shared phone can't read them. Actions still waiting to send are kept.
 */
export function ForgetRoutes() {
  useEffect(() => {
    for (const k of Object.keys(localStorage)) if (/^etc-run-\d/.test(k)) localStorage.removeItem(k);
  }, []);
  return null;
}

/** Inside the crew's sign-out form: updates not sent yet wait on this phone for the same person, so say so first. */
export function WarnUnsent({ me }: { me: string }) {
  const at = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const form = at.current?.closest("form");
    let photos = 0;
    const count = () => void myPhotos(me).then((p) => { photos = p.length; });
    count();
    const t = setInterval(count, 5000); // the prompt can't wait for a database
    const ask = (e: Event) => {
      const n = myActions(me).length + photos;
      if (n && !window.confirm(`${n} update${n === 1 ? " hasn’t" : "s haven’t"} been sent yet. ${n === 1 ? "It stays" : "They stay"} on this phone until you sign in on it again. Sign out anyway?`)) { e.preventDefault(); e.stopImmediatePropagation(); }
    };
    form?.addEventListener("submit", ask, true);
    return () => { clearInterval(t); form?.removeEventListener("submit", ask, true); };
  }, [me]);
  return <span ref={at} hidden />;
}

/** Inside a form whose answers are only kept once saved: leaving by a link with some unsaved asks first. */
export function WarnUnsaved({ message }: { message: string }) {
  const at = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const form = at.current?.closest("form");
    let dirty = false;
    const change = () => { dirty = true; }, saved = () => { dirty = false; };
    const leave = (e: MouseEvent) => {
      const a = (e.target as Element).closest("a[href]");
      if (dirty && a && /^(https?:|\/)/.test(a.getAttribute("href")!) && (a as HTMLAnchorElement).target !== "_blank" && !window.confirm(message)) { e.preventDefault(); e.stopPropagation(); }
    };
    form?.addEventListener("input", change); form?.addEventListener("submit", saved);
    const other = (e: Event) => { if (dirty && e.target !== form && !window.confirm(message)) { e.preventDefault(); e.stopImmediatePropagation(); } };
    document.addEventListener("click", leave, true); document.addEventListener("submit", other, true);
    return () => { document.removeEventListener("submit", other, true); form?.removeEventListener("input", change); form?.removeEventListener("submit", saved); document.removeEventListener("click", leave, true); };
  }, [message]);
  return <span ref={at} hidden />;
}

type PushState = "off" | "on" | "blocked" | "busy" | "failed";
const PUSH_LABEL: Record<PushState, string> = {
  off: "Turn on notifications", on: "Turn off notifications", busy: "One moment…",
  blocked: "Notifications are blocked in this browser’s settings", failed: "Couldn’t change notifications. Try again.",
};

const keyBytes = (b64: string) => Uint8Array.from(atob((b64 + "=".repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/**
 * Notifications on this device (src/server/push.ts). `state` is null where they can't work: push not set up (no key),
 * no service worker (dev), or a browser without push (iPhone Safari until the app is added to the home screen).
 */
export function usePush(publicKey: string | null) {
  const [state, setState] = useState<PushState | null>(null);
  useEffect(() => {
    if (!publicKey || !("serviceWorker" in navigator) || !("PushManager" in window)) return;
    navigator.serviceWorker.ready.then(async (reg) => {
      setState(Notification.permission === "denied" ? "blocked" : (await reg.pushManager.getSubscription()) ? "on" : "off");
    }).catch(() => {});
  }, [publicKey]);

  async function toggle() {
    const turnOn = state !== "on";
    setState("busy");
    try {
      const reg = await navigator.serviceWorker.ready;
      const existing = await reg.pushManager.getSubscription();
      if (!turnOn) {
        if (existing) {
          await fetch("/api/push", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: existing.endpoint }) });
          await existing.unsubscribe();
        }
        return setState("off");
      }
      const perm = await Notification.requestPermission();
      if (perm !== "granted") return setState(perm === "denied" ? "blocked" : "off");
      const sub = existing ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey!) }));
      const res = await fetch("/api/push", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(sub) });
      if (!res.ok) { await sub.unsubscribe(); return setState("failed"); }
      setState("on");
    } catch {
      setState("failed");
    }
  }
  return { state, label: state ? PUSH_LABEL[state] : "", toggle };
}

/** The crew header's bell: notifications for this phone on or off. */
export function PushButton({ publicKey }: { publicKey: string | null }) {
  const push = usePush(publicKey);
  if (!push.state) return null;
  const Icon = push.state === "on" ? Bell : BellOff;
  return (
    <button type="button" onClick={push.toggle} disabled={push.state === "busy" || push.state === "blocked"} aria-pressed={push.state === "on"} aria-label={push.label} title={push.label}
      className="grid size-11 shrink-0 place-items-center rounded-lg text-white/85 hover:bg-white/10 hover:text-white focus-visible:outline-sky disabled:opacity-50">
      <Icon className="size-5" aria-hidden />
    </button>
  );
}
