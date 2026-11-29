// The money path, end to end: client -> quote -> signed approval on the client's link -> job -> visit done -> invoice -> paid.
import { expect, test } from "@playwright/test";
import { drawSignature, newClient, sql, STATE, todayYmd } from "./helpers";

test.use({ storageState: STATE.owner });

test("quote to paid invoice", async ({ page }) => {
  const client = await newClient(page, "Flow");

  await test.step("create a quote with a line and send it", async () => {
    await page.goto(`/quotes/new?client=${client.id}`);
    await page.getByLabel("Title").fill("Deck cleaning");
    await page.getByRole("combobox", { name: "Item 1 name" }).fill("Deck wash");
    await page.getByRole("spinbutton", { name: "Price" }).first().fill("120");
    await page.getByRole("button", { name: "Create quote" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Deck cleaning" })).toBeVisible();
    await page.getByRole("button", { name: /^Save and send to/ }).click();
    await expect(page.getByRole("status").filter({ hasText: `Quote emailed to ${client.email}` })).toBeVisible();
  });
  const ownerQuote = page.url().split("?")[0];

  await test.step("approve it with a drawn signature on the client's link", async () => {
    await page.getByRole("button", { name: "More" }).click();
    await page.getByRole("menuitem", { name: "View as the client" }).click();
    await page.waitForURL(/\/q\/[\w-]{20,}/);
    await expect(page.getByRole("button", { name: "Approve quote ($120.00)" })).toBeVisible();
    await page.getByLabel("Your name").fill("Flow Tester");
    await drawSignature(page);
    await page.getByRole("checkbox", { name: /I approve this quote/ }).check();
    await page.getByRole("button", { name: "Approve quote ($120.00)" }).click();
    await expect(page.getByRole("status").getByText("Approved by Flow Tester.")).toBeVisible();
    await expect(page.getByRole("img", { name: "Your signature" })).toBeVisible();
  });

  await test.step("convert to a job with a visit today", async () => {
    await page.goto(ownerQuote);
    await page.getByLabel("First visit").fill(todayYmd());
    await page.getByRole("button", { name: "Convert to job" }).click();
    await page.waitForURL(/\/jobs\/\w+(\?.*)?$/);
    await expect(page.getByText("1 visit")).toBeVisible();
  });
  const jobUrl = page.url();

  await test.step("complete the visit", async () => {
    await page.getByRole("link", { name: /^\w{3}, \w{3} \d+$/ }).first().click();
    await page.waitForURL(/\/visits\//);
    await page.getByRole("button", { name: "Mark done" }).click();
    await expect(page.getByRole("heading", { name: "Done", level: 2 })).toBeVisible();
  });

  await test.step("it was invoiced on Done; record an e-Transfer", async () => {
    await page.goto(jobUrl);
    await page.locator('main a[href^="/invoices/"]').first().click();
    await page.waitForURL(/\/invoices\/\w+$/);
    await expect(page.getByRole("heading", { level: 1, name: /· \$120\.00$/ })).toBeVisible();
    await page.getByLabel("Amount ($)").fill("120.00");
    await page.getByLabel("Method").selectOption({ label: "e-Transfer" });
    await page.getByLabel("Reference").fill("E2E-REF");
    await page.getByRole("button", { name: "Save payment" }).click();
    await expect(page.getByText("Paid in full")).toBeVisible();
    await expect(page.getByRole("listitem").filter({ hasText: "e-Transfer · E2E-REF" })).toContainText("$120.00");
  });

  // Mail only ever goes through the outbox (the test server never sends it): the quote, and one email for the finished job and its invoice.
  const queued = await sql<{ template: string }>(`select template from "EmailMessage" where "clientId" = $1 order by "createdAt"`, [client.id]);
  expect(queued.map((r) => r.template)).toEqual(expect.arrayContaining(["quote.sent", "visit.done", "payment.receipt"]));
  expect(queued.map((r) => r.template)).not.toContain("invoice.sent");
});

test("a quote with no price isn't sent unless the owner says so", async ({ page }) => {
  const client = await newClient(page, "Free");
  await page.goto(`/quotes/new?client=${client.id}`);
  await page.getByLabel("Title").fill("Window cleaning");
  await page.getByRole("combobox", { name: "Item 1 name" }).fill("Windows by quote");
  await page.getByRole("button", { name: "Create quote" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Window cleaning" })).toBeVisible();
  let asked = "";
  page.once("dialog", (d) => { asked = d.message(); void d.dismiss(); });
  await page.getByRole("button", { name: /^Save and send to/ }).click();
  await expect(page.getByRole("alert").filter({ hasText: "“Windows by quote” has no price" })).toBeAttached();
  expect(asked).toContain("$0.00");
  const price = page.getByRole("spinbutton", { name: "Price" }).first();
  await expect(price).toBeFocused();
  await price.fill("150");
  await page.getByLabel("Discount amount").fill("500");
  await page.getByRole("button", { name: /^Save and send to/ }).click();
  await expect(page.getByLabel("Discount amount")).toHaveAttribute("aria-invalid", "true");
  await page.getByLabel("Discount amount").fill("");
  await page.getByRole("button", { name: /^Save and send to/ }).click();
  await expect(page.getByRole("status").filter({ hasText: `Quote emailed to ${client.email}` })).toBeVisible();
});

test("a quote that can't be saved keeps what was typed, on create and on edit", async ({ page }) => {
  const client = await newClient(page, "Keep");
  await page.goto(`/quotes/new?client=${client.id}`);
  await page.getByLabel("Title").fill("Fence repair");
  await page.getByRole("combobox", { name: "Item 1 name" }).fill("Posts");
  const price = page.getByRole("spinbutton", { name: "Price" }).first();
  await price.fill("999999"); // over the limit
  await page.getByRole("button", { name: "Create quote" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Check the title, prices and quantities" })).toBeVisible();
  await expect(page.getByLabel("Title")).toHaveValue("Fence repair");
  await expect(page.getByRole("combobox", { name: "Item 1 name" })).toHaveValue("Posts");
  await price.fill("80");
  await page.getByRole("button", { name: "Create quote" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Fence repair" })).toBeVisible();
  await page.getByLabel("Title").fill("Fence and gate");
  await page.getByRole("spinbutton", { name: "Price" }).first().fill("999999");
  await page.getByRole("button", { name: /^Save/ }).first().click();
  await expect(page.getByRole("alert").filter({ hasText: "Check the title" })).toBeVisible();
  await expect(page.getByLabel("Title")).toHaveValue("Fence and gate");
});
