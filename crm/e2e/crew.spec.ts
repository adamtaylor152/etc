// Who sees what: signed-out visitors sign in first; crew get their route and their time, never prices, billing or clients.
import { expect, test } from "@playwright/test";
import { newClient, newJob, STATE, unique } from "./helpers";

test("signed-out visitors are sent to sign in", async ({ page }) => {
  for (const path of ["/", "/invoices", "/run"]) {
    await page.goto(path);
    await expect(page, `${path} asks for a sign-in`).toHaveURL(/\/login(\?|$)/);
  }
  await expect(page.getByRole("button", { name: /email me a sign-in link/i })).toBeVisible();
});

test("crew see their route, are kept out of owner pages, and see no money", async ({ browser }) => {
  const title = unique("Walk");
  const owner = await browser.newContext({ storageState: STATE.owner });
  const op = await owner.newPage();
  const client = await newClient(op, "Crew");
  const jobUrl = await newJob(op, client.id, { title, start: "09:00", end: "10:00", crew: true, price: "85" });
  const stop = (await op.locator("a[href^='/visits/']").first().getAttribute("href"))!.replace("/visits/", "/stop/");
  await owner.close();

  const crew = await browser.newContext({ storageState: STATE.crew });
  const page = await crew.newPage();
  for (const path of ["/", "/clients", "/invoices", new URL(jobUrl).pathname]) {
    await page.goto(path);
    await expect(page, `${path} sends crew to their route`).toHaveURL(/\/run$/);
  }
  await expect(page.getByRole("heading", { level: 1, name: "My route" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Crew" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Invoices" })).toHaveCount(0);

  for (const path of ["/run", stop, "/time"]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    if (path === stop) await expect(page.getByText(title).first()).toBeVisible();
    await expect(page.locator("body"), `${path} shows no dollar amounts`).not.toContainText("$");
  }
  await crew.close();
});
