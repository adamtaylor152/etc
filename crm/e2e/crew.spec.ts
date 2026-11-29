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

test("an open skip panel doesn't carry over to the next stop", async ({ browser }) => {
  const owner = await browser.newContext({ storageState: STATE.owner });
  const op = await owner.newPage();
  const client = await newClient(op, "Skip");
  for (const start of ["05:00", "05:30"]) await newJob(op, client.id, { title: unique("Skip"), start, end: "06:00", crew: true });
  await owner.close();
  const crew = await browser.newContext({ storageState: STATE.crew });
  const page = await crew.newPage();
  await page.goto("/run");
  const stop = page.getByRole("region", { name: "Current stop" }), reason = stop.getByRole("button", { name: "Too big for the price" });
  const left = Number((await page.getByText(/^\d+ stops? left/).textContent())!.match(/\d+/)![0]);
  await stop.getByText("Skip this stop").click();
  await expect(reason).toBeVisible();
  await stop.getByLabel("Note for the office (optional)").fill("Dog in the yard");
  await stop.getByRole("button", { name: "Done" }).click();
  await expect(page.getByText(new RegExp(`^${left - 1} stops? left`))).toBeVisible();
  await expect(reason).toBeHidden();
  await stop.getByText("Skip this stop").click();
  await expect(stop.getByLabel("Note for the office (optional)")).toHaveValue("");
  await crew.close();
});

test("the stop someone is at stays current when another is above it; one picked from the list opens", async ({ browser }) => {
  const owner = await browser.newContext({ storageState: STATE.owner });
  const op = await owner.newPage();
  const names: string[] = [];
  for (const n of ["Ann", "Bob"]) {
    const client = await newClient(op, n);
    names.push(client.first);
    await newJob(op, client.id, { title: unique(n), start: `05:0${names.length}`, end: "06:00", crew: true });
  }
  await owner.close();
  const crew = await browser.newContext({ storageState: STATE.crew });
  const page = await crew.newPage();
  await page.goto("/run");
  const stop = page.getByRole("region", { name: "Current stop" });
  const pick = async (name: string) => {
    const list = page.getByRole("button", { name: /^All stops/ });
    if (await list.isVisible()) await list.click();
    await page.getByRole("button", { name: new RegExp(`^Go to this stop.*${name}`) }).click();
    await expect(stop).toContainText(name);
  };
  await pick(names[1]);
  const sent = page.waitForResponse((r) => r.request().method() === "POST" && r.ok());
  await stop.getByRole("button", { name: "Arrived" }).click();
  await expect(stop.getByText("On site")).toBeVisible();
  await sent;
  await page.reload(); // the earlier stop is above it in the list; this is still where they are
  await expect(stop).toContainText(names[1]);
  await pick(names[0]);
  for (const name of [names[0], names[1]]) { // leaves nothing on site for the tests after this
    await expect(stop).toContainText(name);
    await stop.getByRole("button", { name: "Done" }).click();
  }
  await crew.close();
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
