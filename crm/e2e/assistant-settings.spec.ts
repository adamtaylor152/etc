// Settings › Phone assistant: adding and removing answers, and a refused save keeps everything typed.
import { expect, test } from "@playwright/test";
import { STATE, unique } from "./helpers";

test.use({ storageState: STATE.owner });
test("a refused save keeps the answers typed, a good one saves them", async ({ page }) => {
  const q = `Do you do ${unique("roofs")}?`;
  await page.goto("/settings/assistant?tab=answers");
  const openAll = () => page.evaluate(() => document.querySelectorAll("details").forEach((d) => { d.open = true; })); // each answer is folded under its question
  await openAll();
  const questions = page.getByPlaceholder("Add a question"), answers = page.getByPlaceholder("What the assistant should say");
  const rows = await questions.count();
  // Typing while the page is still starting up can land in front of the old answer instead of replacing it.
  await expect(async () => {
    await answers.first().fill("An edited first answer.");
    await expect(answers.first()).toHaveValue("An edited first answer.", { timeout: 500 });
  }).toPass();
  await questions.nth(rows - 2).fill(q);
  await answers.nth(rows - 2).fill("Yes, with Dad.");
  await questions.nth(rows - 1).fill("Half filled");
  await page.getByRole("button", { name: "Save answers" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "needs an answer" })).toBeVisible();
  await expect(answers.first()).toHaveValue("An edited first answer.");
  await expect(questions.nth(rows - 2)).toHaveValue(q);
  await expect(questions.nth(rows - 1)).toHaveValue("Half filled");

  await answers.nth(rows - 1).fill("Now complete");
  await page.getByRole("button", { name: "Save answers" }).click();
  await page.waitForURL(/saved=1/);
  await page.reload();
  await openAll();
  await expect(answers.first()).toHaveValue("An edited first answer.");
  const saved = await questions.evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
  expect(saved).toEqual(expect.arrayContaining([q, "Half filled"]));

  await openAll();
  // Clearing both boxes removes it, and the rows on screen are what was saved.
  const i = saved.indexOf("Half filled");
  await questions.nth(i).fill(""); await answers.nth(i).fill("");
  await page.getByRole("button", { name: "Save answers" }).click();
  await expect.poll(() => questions.evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value))).not.toContain("Half filled");
  await expect(questions.nth(i)).toHaveValue("");
});
