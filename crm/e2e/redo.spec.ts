// A free redo: the client books it from their client page within 24 hours; staff can later, after a warning.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { fromLocalInput } from "../src/server/dates";
import { addDays, newClient, newJob, sql, STATE, todayYmd } from "./helpers";

test.use({ storageState: STATE.owner });

/** Marks the job's visit done that long ago; returns its id. */
async function doneHoursAgo(jobUrl: string, hours: number) {
  const [v] = await sql<{ id: string }>(`update "Visit" set state = 'COMPLETED', "completedAt" = now() at time zone 'utc' - make_interval(hours => $2) where "jobId" = $1 returning id`, [jobUrl.split("/").pop(), hours]);
  return v.id;
}
/** A client link as our emails mint them: the raw value in the URL, its hash in the database. */
async function link(purpose: "CLIENT_HUB" | "VISIT_REPORT", visitId: string) {
  const raw = randomBytes(32).toString("base64url");
  await sql(`insert into "LinkToken" (id, "businessId", purpose, "tokenHash", "expiresAt", "clientId", "visitId")
    select $1, v."businessId", $2::"TokenPurpose", $3, now() + interval '1 day', j."clientId", v.id from "Visit" v join "Job" j on j.id = v."jobId" where v.id = $4`, [randomUUID(), purpose, createHash("sha256").update(raw).digest("hex"), visitId]);
  return raw;
}

test("client books one within 24 hours; staff are warned after, and it shows as Redo", async ({ page, browser }) => {
  const client = await newClient(page, "Redo");
  const visitId = await doneHoursAgo(await newJob(page, client.id, { title: "Window cleaning" }), 2);

  const phone = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const c = await phone.newPage();
  await c.goto(`/hub/${await link("CLIENT_HUB", visitId)}`);
  await c.getByRole("link", { name: "Not happy? Book a free redo" }).click();
  await expect(c.getByRole("heading", { name: /make it right/ })).toBeVisible();
  expect(await c.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await c.getByLabel("What wasn’t right?").fill("Missed the side walk");
  await c.getByRole("button", { name: "Book my free redo" }).click();
  await expect(c.getByRole("alert").filter({ hasText: "Pick a time" })).toBeVisible();
  await expect(c.getByLabel("What wasn’t right?")).toHaveValue("Missed the side walk");
  await c.getByLabel(/ontact me with a time/).check();
  await c.getByRole("button", { name: "Book my free redo" }).click();
  await expect(c.getByText("We’ll be in touch with a time.")).toBeVisible();

  // Once it has an arrival window the client sees the window and the address, can move it, and isn't offered a second one.
  const day = addDays(todayYmd(), 3);
  await sql(`update "Visit" set "scheduledDate" = $2::date, "startAt" = $3::timestamp, "endAt" = $4::timestamp, anytime = false, "confirmedAt" = now() where "redoOfId" = $1`, [visitId, day, ...["06:00", "11:00"].map((t) => fromLocalInput(`${day}T${t}`)!.toISOString().slice(0, 19))]);
  await c.reload();
  await expect(c.getByRole("heading", { name: /^Your redo is booked for .*, Early \(6–11 a\.m\.\)\.$/ })).toBeVisible();
  await expect(c.getByText(/Window cleaning at 123 Evergreen Dr SW/)).toBeVisible();
  await c.getByRole("link", { name: "Change the time" }).click();
  await expect(c.getByText("Confirmed.")).toBeVisible();
  await c.getByText("Need a different time?").first().click();
  await expect(c.getByRole("button", { name: "Ask to reschedule" })).toBeVisible();
  await c.goto(`/v/${await link("VISIT_REPORT", visitId)}`);
  await expect(c.getByRole("link", { name: /^Your redo: / })).toBeVisible();
  await expect(c.getByRole("link", { name: /Book a free redo/ })).toHaveCount(0);

  await page.goto("/jobs?status=REDO");
  await expect(page.getByRole("link", { name: new RegExp(client.name) }).first()).toBeVisible();
  await page.goto(`/visits/${visitId}`);
  await page.getByRole("link", { name: /Free redo/ }).click();
  await expect(page.getByText("What wasn’t right: Missed the side walk")).toBeVisible();

  // Another visit, done three days ago: not the client's to book any more, but staff can, once they say so.
  const old = await doneHoursAgo(await newJob(page, client.id, { title: "Leaf raking" }), 72);
  await c.goto(`/redo/${await link("VISIT_REPORT", old)}`);
  await expect(c.getByText(/up to 24 hours after the visit/)).toBeVisible();
  await expect(c.getByRole("button", { name: "Book my free redo" })).toHaveCount(0);
  await page.goto(`/visits/${old}`);
  await page.getByText("Client not happy? Book a free redo").click();
  await expect(page.getByText("More than 24 hours ago.")).toBeVisible();
  await page.getByLabel("What wasn’t right").fill("Called to complain");
  await page.getByRole("button", { name: "Book free redo" }).click();
  await expect(page.getByRole("link", { name: /Free redo/ })).toHaveCount(0); // the box has to be ticked
  await page.getByLabel(/Redo it anyway/).check();
  await page.getByRole("button", { name: "Book free redo" }).click();
  await expect(page.getByRole("link", { name: /Free redo waiting for a time/ })).toBeVisible();
  await phone.close();
});
