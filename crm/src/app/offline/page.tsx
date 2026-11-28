// What the service worker (public/sw.js) shows for a page opened with no signal that this device has no copy of.
// It saves this page and its styles and fonts when it installs. Static: no session, no data, no script needed.
import { Logo, btn } from "@/components/ui";

export const metadata = { title: "Offline" };

export default function Offline() {
  return (
    <main id="main" className="mx-auto flex min-h-dvh max-w-md flex-col justify-center p-6">
      <div className="rounded-2xl bg-night p-6 text-white"><Logo className="text-4xl" /></div>
      <div className="mt-3 rounded-2xl border border-line bg-white p-6 shadow-card">
        <h1 className="font-display text-2xl font-semibold">You&apos;re offline</h1>
        <p className="mt-2 text-sm text-ink-soft">This page isn&apos;t saved on this device yet. Pages you opened with signal, and your route, still open without it.</p>
        <div className="mt-5 flex flex-wrap gap-2">
          {/* An empty href is the address this page stands in for, so "Try again" reloads what was asked for. */}
          <a href="" className={btn("primary")}>Try again</a>
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- this page runs no script: a full load is the point */}
          <a href="/" className={btn("secondary")}>Go to today</a>
        </div>
      </div>
    </main>
  );
}
