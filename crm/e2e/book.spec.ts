// The public booking form: a stranger books, sees the confirmation, and the owner sees the new request.
import { expect, test } from "@playwright/test";
import { expectPhoneFriendly, sql, STATE, unique } from "./helpers";

test("snow options open under the ticked row, and the two dates say which visit they are for", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/book");
  const snow = page.getByRole("checkbox", { name: /^Snow shovelling/ });
  await snow.check();
  const row = (await snow.locator("xpath=ancestor::label").boundingBox())!, options = (await page.getByRole("group", { name: "Snow shovelling: how often?" }).boundingBox())!;
  expect(options.y - (row.y + row.height)).toBeLessThan(60);
  await page.getByRole("checkbox", { name: /^Window cleaning/ }).check();
  await expect(page.getByLabel(/^Preferred date for the snow visit/)).toBeVisible();
});

test("a booking from /book reaches the owner's requests", async ({ page, browser }) => {
  const name = unique("Booker");
  await page.goto("/book");
  await page.getByRole("checkbox", { name: /^Window cleaning/ }).check();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill(name);
  // Bookings match an existing client by email, so each run books as someone new.
  await page.getByRole("textbox", { name: "Email" }).fill(`${name.replace(/\W+/g, ".").toLowerCase()}@example.com`);
  await page.getByRole("textbox", { name: "Address" }).fill("45 Evergreen Way SW, Calgary");
  await page.getByRole("radio", { name: "Cash" }).check();
  // The terms have to be accepted: without the tick nothing is sent.
  await page.getByRole("button", { name: "Send booking" }).click();
  await expect(page.getByRole("heading", { name: /^Thanks, neighbour/ })).toHaveCount(0);
  await page.getByRole("checkbox", { name: /^I accept etc/ }).check();
  await page.getByRole("button", { name: "Send booking" }).click();
  const thanks = page.getByRole("status").getByRole("heading", { name: /^Thanks, neighbour\. Booking #\d+ is in\.$/ });
  await expect(thanks).toBeVisible();
  await expect(page.getByRole("status").getByText("We’ll send a price")).toBeVisible();
  await expect(page.getByRole("link", { name: "Send us photos for a faster quote" })).toHaveAttribute("href", /\/u\/[\w-]{20,}$/);
  const number = (await thanks.textContent())!.match(/#(\d+)/)![1];

  const owner = await browser.newContext({ storageState: STATE.owner });
  const op = await owner.newPage();
  await op.goto("/requests");
  const row = op.getByRole("row", { name: new RegExp(`^${name} #${number} Window cleaning 45 Evergreen Way SW New`) });
  await row.getByRole("link", { name }).click();
  await expect(op.getByRole("heading", { level: 1, name: "Window cleaning" })).toBeVisible();
  await expect(op.getByRole("main").getByRole("link", { name }).first()).toBeVisible();
  await owner.close();
});

test("cleaning snow off cars is priced by the car", async ({ page }) => {
  await sql(`insert into "Service" (id, "businessId", key, name, category, "pricingMode", "unitPriceCents", "isAddon", bookable, active) select 'cars-' || id, id, 'clean_off_cars', 'Clean off Cars', 'SNOW', 'FIXED', 300, true, false, true from "Business" where slug = 'etc' on conflict do nothing`);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/book");
  await page.getByRole("checkbox", { name: /^Snow shovelling/ }).check();
  await expect(page.getByText("+$3 a car")).toBeVisible();
  await page.getByLabel("How many cars to clean off").selectOption("2");
  await expect(page.getByText("$41", { exact: false }).first()).toBeVisible(); // $35 + 2 x $3
  await expectPhoneFriendly(page);
});
