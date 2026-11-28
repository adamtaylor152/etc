"use client";
import { Bell, BellOff } from "lucide-react";
import { useEffect, useState } from "react";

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
