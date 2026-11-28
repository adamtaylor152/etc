// etc. CRM service worker.
// - The route runner (/run, the crew surface) opens with no signal after one online visit: the last /run page and the
//   built JS/CSS/fonts under /_next/static.
// - The app shell: the offline page (/offline), its styles and fonts, and the icons, saved at install, so a page with no
//   saved copy shows a proper "you're offline" page instead of the browser's.
// - Owners: the last pages opened in the back office (see OWNER_MAX), shown with no signal as a read-only copy under a
//   "You're offline" banner, with every form and button switched off. Only pages in the owner frame are kept.
// - Notifications (src/server/push.ts): shows a push, and a tap opens its page, in an open tab when there is one.
// Never cached: API responses (the runner keeps its own stops and queued actions on the phone). Everything saved is
// dropped on any /login request (signed out, or the session ended) and on signing in from an emailed link, so the next
// person on a shared phone sees none of it.
// ponytail: the saved route is as of the last online load; a background refresh of the day's stops if crews start
// their day without signal.
const V = new URL(location.href).searchParams.get("v") || "0"; // the build: a deploy registers a new one (sw-register.tsx)
const PAGES = `etc-pages-${V}`, STATIC = `etc-static-${V}`, SHELL = `etc-shell-${V}`, OWNER = `etc-owner-${V}`;
const ASSET = /\/_next\/static\/[^"'\\\s<>)]+/g;
const ICONS = ["/icon-192.png", "/icon-512.png", "/favicon.ico", "/manifest.webmanifest"];
const OWNER_MAX = 30;
const html = (body) => new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" } });
const bare = () => html("<h1 style='font-family:sans-serif'>Offline</h1><p style='font-family:sans-serif'>Open your route once with signal and it will be saved for later.</p>");

/** Save every built file a page names that isn't saved yet (`only` narrows which), and the fonts its stylesheets name. */
async function keepAssets(text, only = () => true) {
  const cache = await caches.open(STATIC);
  const get = async (u) => {
    try {
      const hit = await cache.match(u, { ignoreVary: true });
      if (hit) return hit;
      const r = await fetch(u);
      if (r.ok) await cache.put(u, r.clone());
      return r.ok ? r : null;
    } catch { return null; } // no signal: it is saved the next time the page loads
  };
  await Promise.all([...new Set(text.match(ASSET) || [])].filter(only).map(async (u) => {
    const r = await get(u);
    if (!r || !u.endsWith(".css")) return;
    const css = await r.clone().text(); // next/font's files are named relative to the stylesheet
    await Promise.all([...css.matchAll(/url\(["']?([^"')]+\.woff2)["']?\)/g)].map((m) => get(new URL(m[1], location.origin + u).pathname)));
  }));
}

/** Keep a /run page and make sure every asset it names is saved too (the first visit loads them before this worker is in charge). */
async function saveRun(key, res, at = epoch) {
  const text = await res.clone().text();
  const cache = await caches.open(PAGES);
  if (at !== epoch) return; // signed out (or in) while it loaded: not this person's route any more
  await cache.put(key, res);
  await keepAssets(text);
}

const styleOnly = (u) => /\.(css|woff2)$/.test(u);
/** A saved page as plain HTML: its scripts are dropped so nothing runs or calls out (the streamed parts are inline and stay). */
const staticCopy = (text) => text.replace(/<script\b[^>]*\bsrc=[^>]*>\s*<\/script>/gi, "").replace(/<link\b[^>]*\b(rel="modulepreload"|as="script")[^>]*>/gi, "");

/** The app shell: the offline page with its styles and fonts, and the icons. Saved at install; misses are fine. */
async function saveShell() {
  const cache = await caches.open(SHELL);
  await Promise.all(ICONS.map((u) => fetch(u).then((r) => (r.ok ? cache.put(u, r) : null)).catch(() => {})));
  const res = await fetch("/offline").catch(() => null);
  if (!res?.ok) return;
  const text = await res.text();
  await cache.put("/offline", html(staticCopy(text)));
  await keepAssets(text, styleOnly);
}
const offline = async () => (await caches.match("/offline", { cacheName: SHELL })) ?? bare();

const saved = new Map(); // path -> when this worker last saved it, so a full load and the shell's message don't both fetch
// Bumped by forget(). A page still being fetched when someone signs out (or in) was asked for by the person before, so
// its copy is dropped: each save checks the count it started with, right after opening the cache (a cache opened before
// forget() deleted it is an orphan nobody reads).
let epoch = 0;
/** Keep an owner page (only one drawn in the owner frame, never a redirect) for when there is no signal. */
async function saveCopy(key, res, at = epoch) {
  if (!res.ok || res.redirected || !(res.headers.get("Content-Type") || "").includes("text/html")) return;
  const text = await res.text();
  if (!text.includes("data-owner-shell")) return;
  const cache = await caches.open(OWNER);
  if (at !== epoch) return;
  saved.set(key, Date.now());
  await cache.delete(key); // re-added at the end: the oldest copy goes first
  await cache.put(key, new Response(text, { headers: { "Content-Type": "text/html; charset=utf-8", "X-Saved-At": String(Date.now()) } }));
  const keys = await cache.keys();
  for (const k of keys.slice(0, Math.max(0, keys.length - OWNER_MAX))) await cache.delete(k);
  await keepAssets(text, styleOnly);
}

/** "8:05 a.m." today, else "Nov. 27, 8:05 a.m." (Calgary time, as on every screen; it ends in a period). */
function savedAt(ms) {
  const d = new Date(ms), tz = "America/Edmonton";
  const day = (x) => x.toLocaleDateString("en-CA", { timeZone: tz });
  return day(d) === day(new Date())
    ? d.toLocaleTimeString("en-CA", { timeZone: tz, hour: "numeric", minute: "2-digit" })
    : d.toLocaleString("en-CA", { timeZone: tz, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** A saved owner page, read-only: no scripts, a banner saying when it is from, every form and button off. */
async function readOnly(res) {
  const when = savedAt(Number(res.headers.get("X-Saved-At")) || Date.now());
  const banner = `<div id="etc-offline" role="status" style="position:sticky;top:0;z-index:70;display:flex;gap:10px;align-items:center;background:#0e1830;color:#fff;padding:10px 16px;font-size:14px;line-height:1.4;font-weight:600">`
    + `<span aria-hidden="true" style="flex:none;width:8px;height:8px;border-radius:9999px;background:#7cb8ff"></span>`
    + `<span>You're offline: this is the copy from ${when} <span style="font-weight:400;color:rgba(255,255,255,.75)">Changes are off until you have signal.</span></span></div>`
    + `<style>[data-owner-shell]>aside,[data-owner-shell]>header{top:var(--etc-offline,0px)!important}</style>`
    + `<script>(function(){var b=document.getElementById("etc-offline");function h(){document.documentElement.style.setProperty("--etc-offline",b.offsetHeight+"px")}h();addEventListener("resize",h);`
    + `function off(){document.querySelectorAll("input,select,textarea,button,fieldset").forEach(function(e){e.disabled=true})}off();document.addEventListener("DOMContentLoaded",off);`
    + `document.addEventListener("submit",function(e){e.preventDefault()},true)})()</script>`;
  return html(staticCopy(await res.text()).replace(/<body([^>]*)>/i, (m) => m + banner));
}

/** Forget everything this device saved for whoever was signed in: pages, copies, and this browser's notifications. */
async function forget() {
  epoch++;
  await Promise.all([caches.delete(PAGES), caches.delete(OWNER)]);
  saved.clear();
  const pm = self.registration.pushManager;
  const sub = pm ? await pm.getSubscription().catch(() => null) : null;
  await sub?.unsubscribe().catch(() => {});
}

self.addEventListener("install", (e) => {
  self.skipWaiting();
  // Signed out (redirected to the login page) saves no route.
  e.waitUntil(Promise.all([
    fetch("/run", { credentials: "same-origin" }).then((res) => (res.ok && !res.redirected ? saveRun("/run", res) : null)).catch(() => {}),
    saveShell().catch(() => {}),
  ]));
});

// A new build has new asset names: drop everything saved by older builds.
self.addEventListener("activate", (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith("etc-") && ![PAGES, STATIC, SHELL, OWNER].includes(k)) await caches.delete(k);
  await self.clients.claim();
})()));

// The owner frame asks for a copy of each page opened by a client-side link (those arrive as data, not as a page).
// ponytail: that is a second render of the page on the server; fine for a handful of owners, else save from the RSC data.
self.addEventListener("message", (e) => {
  const key = e.data && e.data.saveCopy;
  if (typeof key !== "string" || !key.startsWith("/") || key.startsWith("//") || key.startsWith("/login") || Date.now() - (saved.get(key) || 0) < 60_000) return;
  saved.set(key, Date.now());
  const at = epoch;
  e.waitUntil(fetch(key, { credentials: "same-origin" }).then((res) => saveCopy(key, res, at)).catch(() => {}));
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  // Signing in from an emailed link (the Continue button on /auth/go posts; a GET there only redirects someone already
  // signed in) never passes /login, so it forgets the last person's pages and notifications here.
  if (req.method === "POST" && url.pathname === "/auth/go") { e.waitUntil(forget()); return; }
  if (req.method !== "GET") return;

  // Built assets have their hash in the name, so a saved copy is always right: cache first.
  if (url.pathname.startsWith("/_next/static/")) {
    e.respondWith((async () => {
      const cache = await caches.open(STATIC);
      const hit = await cache.match(req, { ignoreVary: true });
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) e.waitUntil(cache.put(req, res.clone()));
      return res;
    })());
    return;
  }

  // Back at the login page (signed out, or the session ended): this phone no longer shows the saved route. Signing out
  // gets there by a client-side transition (a data request, not a navigation), so this is checked for every request.
  if (url.pathname === "/login") { e.waitUntil(forget()); return; }
  // The icons: fresh with signal, the saved ones without.
  if (ICONS.includes(url.pathname)) {
    e.respondWith(fetch(req).catch(async () => (await caches.match(url.pathname, { cacheName: SHELL })) ?? Response.error()));
    return;
  }
  if (req.mode !== "navigate" || url.pathname.startsWith("/api/") || url.pathname.startsWith("/auth/")) return;
  const key = url.pathname + url.search;
  // "/" is where the home-screen icon opens; signed-in crew are sent on to /run.
  if (url.pathname === "/run" || url.pathname === "/") {
    e.respondWith((async () => {
      try {
        const at = epoch, res = await fetch(req); // network first: always fresh with signal
        if (res.ok && !res.redirected && url.pathname === "/run") e.waitUntil(saveRun(key, res.clone(), at));
        if (url.pathname === "/") e.waitUntil(saveCopy(key, res.clone(), at));
        return res;
      } catch {
        const cache = await caches.open(PAGES);
        if (url.pathname === "/") {
          const copy = await caches.match(key, { cacheName: OWNER }); // an owner's home page; crew never have one
          return copy ? readOnly(copy) : (await cache.match("/run")) ? Response.redirect("/run", 302) : offline();
        }
        return (await cache.match(key)) ?? (await cache.match("/run")) ?? offline();
      }
    })());
    return;
  }
  // Any other page: network first, keeping a copy of owner pages; with no signal, that copy or the offline page.
  saved.set(key, Date.now());
  e.respondWith((async () => {
    try {
      const at = epoch, res = await fetch(req);
      e.waitUntil(saveCopy(key, res.clone(), at));
      return res;
    } catch {
      const copy = await caches.match(key, { cacheName: OWNER });
      return copy ? readOnly(copy) : offline();
    }
  })());
});

self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { /* not ours */ }
  e.waitUntil(self.registration.showNotification(d.title || "etc.", { body: d.body || "", icon: "/icon-192.png", badge: "/icon-192.png", tag: d.tag || undefined, data: { url: d.url || "/" } }));
});

// A tap opens the notice's page: in a tab already on it, else in an open tab of the app, else a new one.
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const target = new URL((e.notification.data && e.notification.data.url) || "/", location.origin);
  const url = target.origin === location.origin ? target.href : location.origin + "/";
  e.waitUntil((async () => {
    const tabs = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const same = tabs.find((t) => t.url === url);
    if (same) return same.focus();
    const tab = tabs.find((t) => new URL(t.url).origin === location.origin);
    if (tab) {
      await tab.focus();
      return tab.navigate(url).catch(() => self.clients.openWindow(url));
    }
    return self.clients.openWindow(url);
  })());
});
