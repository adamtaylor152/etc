// A refused save keeps what was typed, says why beside the field and marks it; a good one starts a fresh form.
// Signed out, a deep link comes back to the page that was asked for.
import { expect, test } from "@playwright/test";
import { STATE } from "./helpers";

test.describe("owner", () => {
  test.use({ storageState: STATE.owner });

  test("a client with a bad phone number, then a good one", async ({ page }) => {
    await page.goto("/clients/new");
    await page.getByLabel("First name", { exact: true }).fill("Keepa");
    await page.getByLabel("Client notes").fill("Back gate sticks");
    await page.getByLabel("Phone number").fill("12");
    await page.getByRole("button", { name: "Save and create another" }).click();
    await expect(page.locator('[data-field-error="phone:0"]')).toHaveText("Enter a 10-digit phone number");
    await expect(page.getByLabel("Phone number")).toBeFocused();
    await expect(page.getByLabel("Client notes")).toHaveValue("Back gate sticks");
    await page.getByLabel("Phone number").fill("403 555 0177");
    await page.getByRole("button", { name: "Save and create another" }).click();
    await expect(page.getByText("Saved. Add the next one.")).toBeVisible();
    await expect(page.getByLabel("First name", { exact: true })).toHaveValue("");
  });

  test("a task that ends before it starts", async ({ page }) => {
    await page.goto("/tasks/new?date=2031-05-01&time=15:00");
    await page.getByLabel("Title").fill("Pick up salt");
    await page.getByLabel("End", { exact: true }).fill("14:00");
    await page.getByRole("button", { name: "Create task" }).click();
    await expect(page.getByText("The end time is before the start time", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Title")).toHaveValue("Pick up salt");
    await expect(page.getByLabel("End", { exact: true })).toHaveValue("14:00");
  });
});

test("signed out: the sign-in page remembers the page asked for", async ({ page }) => {
  await page.goto("/invoices?tab=DRAFT");
  await expect(page).toHaveURL("/login?next=%2Finvoices%3Ftab%3DDRAFT");
  await expect(page.locator("input[name=next]")).toHaveValue("/invoices?tab=DRAFT");
});
