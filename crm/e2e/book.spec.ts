// The public booking form: a stranger books, sees the confirmation, and the owner sees the new request.
import { expect, test } from "@playwright/test";
import { STATE, unique } from "./helpers";

test("a booking from /book reaches the owner's requests", async ({ page, browser }) => {
  const name = unique("Booker");
  await page.goto("/book");
  await page.getByRole("checkbox", { name: /^Window cleaning/ }).check();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill(name);
  // Bookings match an existing client by email, so each run books as someone new.
  await page.getByRole("textbox", { name: "Email" }).fill(`${name.replace(/\W+/g, ".").toLowerCase()}@example.com`);
  await page.getByRole("textbox", { name: "Address" }).fill("45 Evergreen Way SW, Calgary");
  await page.getByRole("radio", { name: "Cash" }).check();
  await page.getByRole("button", { name: "Send booking" }).click();
  const thanks = page.getByRole("status").getByRole("heading", { name: /^Thanks, neighbour\. Booking #\d+ is in\.$/ });
  await expect(thanks).toBeVisible();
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
