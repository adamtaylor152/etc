"use client";
// On every page but the route (which sends its own): what's still waiting on this phone goes, and can't be taken back here.
import { usePathname } from "next/navigation";
import { useEffect } from "react";
import { release, sendWaiting } from "./run-queue";

export function QueueSender({ me }: { me: string }) {
  const onRoute = usePathname() === "/run";
  useEffect(() => {
    if (onRoute) return;
    release();
    const go = () => void sendWaiting(me);
    go();
    const t = setInterval(go, 30_000);
    window.addEventListener("online", go);
    return () => { clearInterval(t); window.removeEventListener("online", go); };
  }, [me, onRoute]);
  return null;
}
