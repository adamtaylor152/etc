import path from "node:path";
import { expect, type Page } from "@playwright/test";
import pg from "pg";

export const OWNER_EMAIL = "owner@example.com";
export const CREW_EMAIL = "crew-e2e@example.com";
const dir = path.join(__dirname, ".auth");
export const STATE = { dir, owner: path.join(dir, "owner.json"), crew: path.join(dir, "crew.json") };

/** One query against the test database, for checks the UI can't show (what the outbox queued). */
export async function sql<T>(text: string, values: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, values)).rows as T[]; } finally { await client.end(); }
}

/** A name no other run or test has used, so tests can find their own rows in a shared database. */
export const unique = (prefix: string) => `${prefix} ${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

/** Today in the business's time zone, as a date input wants it. */
export const todayYmd = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Edmonton" }).format(new Date());
export const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T12:00Z`) + n * 864e5).toISOString().slice(0, 10);

/** Adds a client with one property through the form; returns its id and names. */
export async function newClient(page: Page, prefix: string) {
  const first = unique(prefix);
  const email = `${first.replace(/\W+/g, ".").toLowerCase()}@example.com`;
  await page.goto("/clients/new");
  await page.getByLabel("First name").fill(first);
  await page.getByLabel("Last name").fill("Tester");
  await page.getByRole("textbox", { name: "Email" }).fill(email);
  await page.getByRole("textbox", { name: "Address" }).fill("123 Evergreen Dr SW, Calgary");
  await page.getByLabel("Community").selectOption({ label: "Evergreen" });
  await page.getByRole("button", { name: "Save client" }).click();
  await expect(page.getByRole("heading", { level: 1, name: `${first} Tester` })).toBeVisible();
  return { id: new URL(page.url()).pathname.split("/").pop()!, first, name: `${first} Tester`, email };
}

/** A one-off job with one priced line and one visit on `date` (default today); returns the job page URL. */
export async function newJob(page: Page, clientId: string, o: { title: string; date?: string; start?: string; end?: string; crew?: boolean; price?: string }) {
  await page.goto(`/jobs/new?client=${clientId}`);
  await page.getByRole("combobox", { name: "Job title" }).fill(o.title);
  await page.getByLabel("Date", { exact: true }).fill(o.date ?? todayYmd());
  if (o.start) await page.getByLabel(/^Start time/).fill(o.start);
  if (o.end) await page.getByLabel("End time").fill(o.end);
  if (o.crew) await page.getByRole("checkbox", { name: "Casey Crew" }).check();
  await page.getByRole("textbox", { name: "Item name" }).fill(o.title);
  await page.getByRole("spinbutton", { name: "Unit price" }).fill(o.price ?? "85");
  await page.getByRole("button", { name: "Create job" }).click();
  await expect(page.getByRole("heading", { level: 1, name: o.title })).toBeVisible();
  return page.url();
}

/**
 * Phone rules from the design kit: no sideways scroll, and every visible control is at least 44px tall.
 * A checkbox or radio is measured by its label (the label is what a thumb hits).
 */
export async function expectPhoneFriendly(page: Page) {
  const r = await page.evaluate(() => {
    const doc = document.documentElement;
    const small = [...document.querySelectorAll<HTMLElement>("a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button]")]
      .map((el) => {
        const box = (el instanceof HTMLInputElement && /checkbox|radio/.test(el.type) && el.closest("label")) || el;
        const b = box.getBoundingClientRect(), s = getComputedStyle(el);
        return { el, h: Math.round(b.height), w: b.width, hidden: s.visibility === "hidden" || s.display === "none" || !el.checkVisibility({ opacityProperty: true }) };
      })
      // sr-only bits (skip link) are 1px until focused
      .filter((c) => !c.hidden && c.w > 1 && c.h > 1 && c.h < 44)
      .map((c) => `${c.el.tagName.toLowerCase()} "${(c.el.getAttribute("aria-label") || c.el.textContent || c.el.getAttribute("name") || "").trim().slice(0, 40)}" ${c.h}px`);
    return { overflow: doc.scrollWidth - doc.clientWidth, small };
  });
  expect(r.overflow, `${page.url()} scrolls sideways`).toBeLessThanOrEqual(0);
  expect(r.small, `${page.url()} has controls under 44px tall`).toEqual([]);
}

/** The focused control's whole box is on screen: nothing stuck to an edge (top bar, save bar, phone bar) is over it. */
export async function expectFocusInView(page: Page, label: string) {
  await expect.poll(() => page.evaluate(() => {
    const el = document.activeElement as HTMLElement, r = el.getBoundingClientRect();
    if (el === document.body || r.width <= 2) return "nothing is focused";
    const bars = [...document.querySelectorAll<HTMLElement>("body *")].filter((b) => /fixed|sticky/.test(getComputedStyle(b).position) && b.checkVisibility() && !b.contains(el));
    const over = bars.find((b) => { const o = b.getBoundingClientRect(); return o.top < r.bottom && o.bottom > r.top && o.left < r.right && o.right > r.left; });
    return over ? `under ${over.tagName.toLowerCase()} (${Math.round(r.top)} to ${Math.round(r.bottom)})` : r.top < 0 || r.bottom > innerHeight ? "off the screen" : "in view";
  }), { message: label }).toBe("in view");
}

/** Signs the draw-to-sign pad with real mouse moves (the pad listens to pointer events). Redraws until the pad
 *  has a stroke (Undo turns on), since a stroke made before hydration is lost. */
export async function drawSignature(page: Page) {
  const pad = page.getByLabel(/^Signature pad/);
  await pad.scrollIntoViewIfNeeded();
  await expect(async () => {
    const box = (await pad.boundingBox())!;
    await page.mouse.move(box.x + 30, box.y + box.height / 2);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) await page.mouse.move(box.x + 30 + i * 18, box.y + box.height / 2 + (i % 2 ? 25 : -20), { steps: 3 });
    await page.mouse.up();
    await expect(page.getByRole("button", { name: "Undo" })).toBeEnabled({ timeout: 1000 });
  }).toPass();
}
