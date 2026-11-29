"use client";
import { useEffect, useState, type ReactNode } from "react";

/** "Saved.", at the foot of the screen wherever the page is scrolled to, for a few seconds. */
export function SavedToast({ children }: { children: ReactNode }) {
  const [on, setOn] = useState(true);
  useEffect(() => {
    const off = () => setOn(false), t = setTimeout(off, 6000);
    window.addEventListener("etc:refused", off);
    return () => { clearTimeout(t); window.removeEventListener("etc:refused", off); };
  }, []);
  if (!on) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-20 z-30 flex justify-center px-4 lg:bottom-6 lg:pl-60">
      <p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm font-medium text-emerald-900 shadow-lift">{children}</p>
    </div>
  );
}
