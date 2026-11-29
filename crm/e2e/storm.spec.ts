// Storms ask before doubling up: a second storm needs a tick, and another push says how many visits it adds.
import { expect, test } from "@playwright/test";
import { sql, STATE } from "./helpers";

test.use({ storageState: STATE.owner, viewport: { width: 390, height: 844 } });

test("with a storm going, /snow leads with it and a second one has to be ticked", async ({ page }) => {
  await sql(`update "SnowEvent" set status = 'CANCELLED' where status = 'ACTIVE'`); // the unit tests may have left one going on this throwaway database
  const before = (await sql<{ id: string }>(`select id from "SnowEvent"`)).map((x) => x.id);
  await page.goto("/snow");
  await page.getByLabel("How much snow (cm)?").fill("10");
  await page.getByRole("button", { name: "Start storm" }).click();
  await expect(page).toHaveURL(/\/snow\/\w+$/);
  const id = page.url().split("/").pop()!;
  try {
    await page.getByText("Still snowing: add push #2").click();
    await expect(page.getByText(/^Adds \d+ visits? to today’s route|would add no visits/)).toBeVisible();

    await page.goto("/snow");
    await expect(page.getByRole("link", { name: "Open the storm" })).toHaveAttribute("href", `/snow/${id}`);
    await expect(page.getByRole("button", { name: "Start storm" })).toHaveCount(0);
    await page.getByText("Start another storm").first().click();
    await page.getByLabel("How much snow (cm)?").fill("10");
    await page.getByRole("button", { name: "Start another storm" }).click(); // the tick is required
    await expect(page).toHaveURL(/\/snow$/);
    // ...and a post without it (an old page, a script) is refused by the server.
    await page.getByRole("checkbox", { name: /start a second storm/ }).evaluate((el: HTMLInputElement) => { el.required = false; });
    await page.getByRole("button", { name: "Start another storm" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "is still going" })).toBeVisible();
    expect(await sql(`select id from "SnowEvent" where status = 'ACTIVE'`)).toHaveLength(1);
  } finally {
    // Every storm this test made, a second one that should not have started too: other tests share the database.
    const mine = (await sql<{ id: string }>(`select id from "SnowEvent"`)).map((x) => x.id).filter((x) => !before.includes(x));
    await sql(`update "SnowEvent" set status = 'CANCELLED' where id = any($1)`, [mine]);
    await sql(`update "Visit" set state = 'CANCELLED' where "snowEventId" = any($1) and state = 'SCHEDULED'`, [mine]);
  }
});
