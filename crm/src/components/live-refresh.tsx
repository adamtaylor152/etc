"use client";
// Keeps a page that others are changing fresh while it's being looked at. What's typed in its forms stays.
import { useRouter } from "next/navigation";
import { useEffect } from "react";

export function LiveRefresh({ seconds = 30 }: { seconds?: number }) {
  const router = useRouter();
  useEffect(() => {
    const go = () => { if (document.visibilityState === "visible") router.refresh(); };
    const t = setInterval(go, seconds * 1000);
    document.addEventListener("visibilitychange", go);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", go); };
  }, [router, seconds]);
  return null;
}
