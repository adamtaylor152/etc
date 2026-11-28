// At phone width (390px) the key pages fit the screen and every control is thumb-sized.
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { expectPhoneFriendly, newClient, newJob, STATE, unique } from "./helpers";

const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };

const opened: BrowserContext[] = [];
test.afterEach(async () => { for (const c of opened.splice(0)) await c.close(); });

/** Makes test data at desktop width, then hands back a phone-sized page signed in as `who`. */
async function onPhone(browser: Browser, who: string, setup: (page: Page) => Promise<void>) {
  const desk = await browser.newContext({ storageState: STATE.owner });
  await setup(await desk.newPage());
  await desk.close();
  const ctx = await browser.newContext({ storageState: who, ...phone });
  opened.push(ctx);
  return ctx.newPage();
}

test("owner pages: clients, a client and an invoice", async ({ browser }) => {
  let client = "", invoice = "";
  const page = await onPhone(browser, STATE.owner, async (dp) => {
    client = (await newClient(dp, "Phone")).id;
    await dp.goto(`/invoices/new?client=${client}`);
    await dp.getByLabel("Subject").fill("Gutter clean");
    await dp.getByRole("textbox", { name: "Item name" }).fill("Gutter clean");
    await dp.getByRole("spinbutton", { name: "Unit price" }).fill("95");
    await dp.getByRole("button", { name: "Save draft invoice" }).click();
    await expect(dp.getByRole("heading", { level: 1, name: /· \$95\.00$/ })).toBeVisible();
    invoice = new URL(dp.url()).pathname;
  });
  for (const path of ["/clients", `/clients/${client}`, invoice]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    await test.step(path, () => expectPhoneFriendly(page));
  }
});

test("the phone menu takes the keyboard and gives it back", async ({ browser }) => {
  const page = await onPhone(browser, STATE.owner, async () => {});
  await page.goto("/");
  const open = page.getByRole("button", { name: "Open menu" });
  await open.click();
  const menu = page.getByRole("dialog", { name: "Menu" });
  await expect(menu).toBeVisible();
  expect(await menu.evaluate((d) => d.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(open).toBeFocused();
  await open.click();
  await menu.getByRole("button", { name: "Close menu" }).click();
  await expect(menu).toBeHidden();
  await open.click();
  await menu.getByRole("link", { name: "Clients" }).click();
  await page.waitForURL(/\/clients/);
  await expect(menu).toBeHidden();
  await page.getByRole("link", { name: "New client" }).click(); // the page behind is usable again
  await page.waitForURL(/\/clients\/new/);
});

test("owner home with a visit today", async ({ browser }) => {
  const page = await onPhone(browser, STATE.owner, async (dp) => {
    await newJob(dp, (await newClient(dp, "Home")).id, { title: "Snow shovelling", start: "08:00", end: "09:00" });
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 2, name: "Today's appointments" })).toBeVisible();
  await expectPhoneFriendly(page);
});

test("crew route with a stop", async ({ browser }) => {
  const title = unique("Phone stop");
  const page = await onPhone(browser, STATE.crew, async (dp) => {
    await newJob(dp, (await newClient(dp, "Run")).id, { title, start: "07:00", end: "08:00", crew: true });
  });
  await page.goto("/run");
  await expect(page.getByRole("heading", { level: 1, name: "My route" })).toBeVisible();
  await expect(page.getByRole("region", { name: /^Stop \d+ of \d+$/ })).toBeVisible();
  await expectPhoneFriendly(page);
});

test.describe("public", () => {
  test.use(phone);
  test("booking form", async ({ page }) => {
    await page.goto("/book");
    await expect(page.getByRole("heading", { level: 1, name: "Book etc." })).toBeVisible();
    await expectPhoneFriendly(page);
  });
});
