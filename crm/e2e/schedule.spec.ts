// Dragging a visit on the week calendar reschedules it, and the status line says whether the client was told.
import { expect, test, type Page } from "@playwright/test";
import { addDays, newClient, newJob, STATE, todayYmd, unique } from "./helpers";

// Tall enough that 6 a.m. to 9 p.m. fits on screen: the mouse can only drag to what it can reach.
test.use({ storageState: STATE.owner, viewport: { width: 1280, height: 1200 } });

const longDay = (ymd: string) => new Date(`${ymd}T12:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "long", day: "numeric", year: "numeric" });
const shortDay = (ymd: string) => new Date(`${ymd}T12:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
const block = (page: Page, time: string, title: string) => page.getByRole("button", { name: new RegExp(`^${time.replace(/\./g, "\\.")} .*${title}$`) });

/** Drags an event on the week grid: FullCalendar moves it by how far the pointer travels (day columns across, slots down). */
async function drag(page: Page, event: ReturnType<Page["getByRole"]>, from: { day: string; time: string }, to: { day: string; time: string }) {
  const col = async (ymd: string) => (await page.getByRole("columnheader", { name: longDay(ymd) }).boundingBox())!.x;
  const slot = async (t: string) => (await page.locator(`[data-time="${t}:00"]`).last().boundingBox())!.y;
  const dx = (await col(to.day)) - (await col(from.day));
  const dy = (await slot(to.time)) - (await slot(from.time));
  const box = (await event.boundingBox())!;
  const p = { x: box.x + box.width / 2, y: box.y + Math.min(10, box.height / 2) };
  await page.mouse.move(p.x, p.y);
  await page.mouse.down();
  await page.mouse.move(p.x + dx / 2, p.y + dy / 2, { steps: 10 });
  await page.mouse.move(p.x + dx, p.y + dy, { steps: 10 });
  await page.mouse.up();
}

test("drag a visit to another day and time", async ({ page }) => {
  // Next week's Monday 9-10 a.m. -> Tuesday 1-2 p.m.: always in the future, always in one week view.
  const today = todayYmd();
  const monday = addDays(today, 7 - ((new Date(`${today}T12:00Z`).getUTCDay() + 6) % 7));
  const tuesday = addDays(monday, 1);
  const title = unique("Drag");
  const client = await newClient(page, "Drag");
  const jobUrl = await newJob(page, client.id, { title, date: monday, start: "09:00", end: "10:00" });
  const status = page.getByRole("status").filter({ hasText: /^Saved/ });

  await page.goto("/schedule");
  await page.getByRole("button", { name: "Next Week" }).click();
  await drag(page, block(page, "9:00 – 10:00 a.m.", title), { day: monday, time: "09:00" }, { day: tuesday, time: "13:00" });
  await expect(status).toHaveText("Saved. Client emailed about the new time.");

  await page.reload();
  await page.getByRole("button", { name: "Next Week" }).click();
  const moved = block(page, "1:00 – 2:00 p.m.", title);
  await expect(moved).toBeVisible();

  // A second move on the same day queues nothing new for the client, and the status line says so.
  await drag(page, moved, { day: tuesday, time: "13:00" }, { day: tuesday, time: "15:00" });
  await expect(status).toHaveText("Saved.");
  await page.reload();
  await page.getByRole("button", { name: "Next Week" }).click();
  await expect(block(page, "3:00 – 4:00 p.m.", title)).toBeVisible();

  await page.goto(jobUrl);
  await expect(page.getByRole("link", { name: shortDay(tuesday) })).toBeVisible();
  // Leave next week's grid empty for the next run (stacked blocks get too narrow to grab).
  page.once("dialog", (d) => void d.accept());
  await page.getByRole("button", { name: "Delete visit" }).click();
  await expect(page.getByRole("link", { name: shortDay(tuesday) })).toBeHidden();
});
