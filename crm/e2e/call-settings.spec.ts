// Settings › Calls and › Phone assistant: choosing who rings and how the assistant answers, kept when a save is refused.
import { expect, test } from "@playwright/test";
import { expectPhoneFriendly, sql, STATE, unique } from "./helpers";

test.use({ storageState: STATE.owner });
test("who rings, what callers hear, and what the assistant may do", async ({ page }) => {
  const name = unique("Shop");
  await page.goto("/settings");
  await page.getByRole("link", { name: /^Calls/ }).last().click();
  await expect(page.getByRole("heading", { level: 1, name: "Calls" })).toBeVisible();
  await page.getByLabel("Other phone 1 name").fill(name);
  await page.getByLabel("Other phone 1 number").fill("12");
  await page.getByLabel("Ring for").fill("25");
  await page.getByRole("radio", { name: /Take a message/ }).check();
  await page.getByRole("button", { name: "Save calls" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "10-digit" })).toBeVisible();
  await expect(page.getByLabel("Other phone 1 name")).toHaveValue(name); // nothing typed is lost
  await page.getByLabel("Other phone 1 number").fill("(587) 555-0134");
  await page.getByRole("button", { name: "Save calls" }).click();
  await page.waitForURL(/saved=1/);
  await page.reload();
  await expect(page.getByLabel("Other phone 1 number")).toHaveValue("(587) 555-0134");
  await expect(page.getByRole("radio", { name: /Take a message/ })).toBeChecked();
  const [b] = await sql<{ s: Record<string, unknown> }>(`select settings s from "Business" where slug = 'etc'`);
  expect(b.s).toMatchObject({ callRingSeconds: 25, callOffice: "message", callNumbers: [{ name, number: "+15875550134" }] });
  await page.setViewportSize({ width: 390, height: 844 });
  await expectPhoneFriendly(page);
  await page.setViewportSize({ width: 1280, height: 900 });

  await page.goto("/settings/assistant");
  const extra = page.getByLabel("Anything else it should know or do");
  await expect(async () => { await extra.fill("Closed on Boxing Day."); await expect(extra).toHaveValue("Closed on Boxing Day.", { timeout: 500 }); }).toPass();
  const redos = page.getByRole("switch", { name: "Book free redos" });
  await expect(async () => { if (await redos.isChecked()) await page.getByText("Book free redos", { exact: true }).click(); await expect(redos).not.toBeChecked({ timeout: 500 }); }).toPass(); // a click while the page is still starting up is undone
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.waitForURL(/saved=1/);
  const [a] = await sql<{ s: Record<string, unknown> }>(`select settings s from "Business" where slug = 'etc'`);
  expect(a.s).toMatchObject({ aiExtra: "Closed on Boxing Day.", aiOff: ["redo"], callOffice: "message" });
  await sql(`update "Business" set settings = settings - 'callNumbers' - 'callRingSeconds' - 'callOffice' - 'aiExtra' - 'aiOff' where slug = 'etc'`);
});
