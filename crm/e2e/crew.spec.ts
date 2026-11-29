// Who sees what: signed-out visitors sign in first; crew get their route and their time, never prices, billing or clients.
import { expect, test } from "@playwright/test";
import { drawSignature, expectPhoneFriendly, newClient, newJob, sql, STATE, unique } from "./helpers";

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
  if ((await stop.innerText()).includes(names[1])) names.reverse(); // two stops at one address: either can come first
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
  await expect.poll(() => page.evaluate(() => localStorage.getItem("etc-run-queue")), { timeout: 12_000 }).toBe("[]"); // sent once it can't be undone
  await crew.close();
});

test("with no signal a Done is kept over a reload; one for a stop given to someone else says so", async ({ browser }) => {
  const owner = await browser.newContext({ storageState: STATE.owner });
  const op = await owner.newPage();
  const client = await newClient(op, "Signal");
  await newJob(op, client.id, { title: unique("Signal"), start: "04:00", end: "04:30", crew: true });
  const visit = (await op.locator("a[href^='/visits/']").first().getAttribute("href"))!.split("/").pop()!.split("?")[0];
  await owner.close();
  const crew = await browser.newContext({ storageState: STATE.crew });
  const page = await crew.newPage();
  await page.goto("/run");
  const stop = page.getByRole("region", { name: "Current stop" });
  const pick = page.getByRole("button", { name: new RegExp(`^Go to this stop.*${client.first}`) });
  if (await pick.isVisible()) await pick.click();
  await expect(stop).toContainText(client.first);
  await page.route("**/api/run", (r) => r.abort());
  await stop.getByRole("button", { name: "Done" }).click();
  await expect(stop.getByText(client.first)).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: "My route" })).toBeVisible();
  await expect(stop.getByText(client.first)).toHaveCount(0);
  await sql(`UPDATE "VisitAssignee" SET "userId" = (SELECT id FROM "User" WHERE role = 'OWNER' AND active LIMIT 1) WHERE "visitId" = $1`, [visit]);
  await page.unroute("**/api/run");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByText("it’s no longer on your route")).toBeVisible();
  await crew.close();
});

test("a double tap on Done finishes one stop; what someone else left unsent on a shared phone isn't sent", async ({ browser }) => {
  const owner = await browser.newContext({ storageState: STATE.owner });
  const op = await owner.newPage();
  const client = await newClient(op, "Tap");
  for (const start of ["03:00", "03:30"]) await newJob(op, client.id, { title: unique("Tap"), start, end: "04:00", crew: true });
  const visit = (await op.locator("a[href^='/visits/']").first().getAttribute("href"))!.split("/").pop()!.split("?")[0];
  await owner.close();
  const crew = await browser.newContext({ storageState: STATE.crew });
  const page = await crew.newPage();
  await page.addInitScript((id) => localStorage.setItem("etc-run-queue", JSON.stringify([{ id: "x", visitId: id, to: "SKIPPED", skipReason: "OTHER", by: "someone-else" }])), visit);
  await page.goto("/run");
  const stop = page.getByRole("region", { name: "Current stop" });
  const left = Number((await page.getByText(/^\d+ stops? left/).textContent())!.match(/\d+/)![0]);
  const box = (await stop.getByRole("button", { name: "Done" }).boundingBox())!;
  await page.mouse.click(box.x + 60, box.y + 30);
  await page.waitForTimeout(200);
  const again = await stop.getByRole("button", { name: "Done" }).boundingBox();
  if (again) await page.mouse.click(again.x + 60, again.y + 30);
  await expect(page.getByText(new RegExp(`^${left - 1} stops? left`))).toBeVisible();
  await page.waitForTimeout(1200);
  await expect(page.getByText(new RegExp(`^${left - 1} stops? left`))).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("etc-run-queue"))).toContain("someone-else");
  expect((await sql<{ state: string }>(`SELECT state FROM "Visit" WHERE id = $1`, [visit]))[0].state).not.toBe("SKIPPED");
  await crew.close();
});

test("a Done can be taken back for a few seconds: nothing was sent", async ({ browser }) => {
  const owner = await browser.newContext({ storageState: STATE.owner });
  const op = await owner.newPage();
  const client = await newClient(op, "Undo");
  await newJob(op, client.id, { title: unique("Undo"), start: "02:00", end: "02:30", crew: true });
  const visit = (await op.locator("a[href^='/visits/']").first().getAttribute("href"))!.split("/").pop()!.split("?")[0];
  await owner.close();
  const state = async () => (await sql<{ state: string }>(`SELECT state FROM "Visit" WHERE id = $1`, [visit]))[0].state;
  const crew = await browser.newContext({ storageState: STATE.crew });
  const page = await crew.newPage();
  await page.goto("/run");
  const stop = page.getByRole("region", { name: "Current stop" });
  const pick = page.getByRole("button", { name: new RegExp(`^Go to this stop.*${client.first}`) });
  if (await pick.isVisible()) await pick.click();
  await expect(stop).toContainText(client.first);
  await stop.getByRole("button", { name: "Done" }).click();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(stop).toContainText(client.first);
  await page.waitForTimeout(7000);
  expect(await state()).toBe("SCHEDULED");
  await stop.getByRole("button", { name: "Done" }).click();
  await expect.poll(state, { timeout: 12_000 }).toBe("COMPLETED");
  await expect(page.getByRole("button", { name: "Undo" })).toHaveCount(0);
  await crew.close();
});

test("with nothing on the route, what was left unsent still goes", async ({ browser }) => {
  const crew = await browser.newContext({ storageState: STATE.crew });
  const page = await crew.newPage();
  await page.addInitScript(() => { if (!sessionStorage.getItem("seeded")) { sessionStorage.setItem("seeded", "1"); localStorage.setItem("etc-run-queue", JSON.stringify([{ id: "y", visitId: "gone", to: "COMPLETED" }])); } });
  await page.goto("/run?date=2031-01-01");
  await expect(page.getByText("Nothing on your route")).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("etc-run-queue"))).toBe("[]");
  await crew.close();
});

test("a Done is sent when they leave the route at once, and on time when they go on to the next stop", async ({ browser }) => {
  const owner = await browser.newContext({ storageState: STATE.owner });
  const op = await owner.newPage();
  const client = await newClient(op, "Leave"), visits: string[] = [];
  for (const start of ["00:10", "00:20", "00:30"]) {
    await newJob(op, client.id, { title: unique("Leave"), start, end: "00:50", crew: true });
    visits.push((await op.locator("a[href^='/visits/']").first().getAttribute("href"))!.split("/").pop()!.split("?")[0]);
  }
  await owner.close();
  const done = async () => Number((await sql<{ n: string }>(`SELECT count(*) AS n FROM "Visit" WHERE id = ANY($1) AND state = 'COMPLETED'`, [visits]))[0].n);
  const crew = await browser.newContext({ storageState: STATE.crew });
  const page = await crew.newPage();
  await page.goto("/run");
  const stop = page.getByRole("region", { name: "Current stop" });
  const go = async () => { if (!(await stop.innerText()).includes(client.first)) await page.getByRole("button", { name: new RegExp(`^Go to this stop.*${client.first}`) }).first().click(); await expect(stop).toContainText(client.first); };
  await go();
  await stop.getByRole("button", { name: "Done" }).click();
  await go();
  await stop.getByRole("button", { name: "Arrived" }).click(); // the next tap doesn't hold the first one up
  await expect.poll(done, { timeout: 10_000 }).toBe(1);
  await stop.getByRole("button", { name: "Done" }).click();
  await page.getByRole("navigation", { name: "Crew" }).getByRole("link", { name: "Time" }).click();
  await expect(page).toHaveURL(/\/time/);
  await expect.poll(done, { timeout: 5000 }).toBe(2);
  await crew.close();
});

test("the crew say how big a driveway is where they stand; a bigger one waits for the client", async ({ browser }) => {
  const owner = await browser.newContext({ storageState: STATE.owner });
  const op = await owner.newPage();
  const client = await newClient(op, "Size");
  const [b] = await sql<{ id: string }>('SELECT id FROM "Business" LIMIT 1'), [season] = await sql<{ id: string }>('SELECT id FROM "Season" LIMIT 1'), storm = unique("size").replace(" ", "");
  await sql('INSERT INTO "SnowEvent" (id,"businessId","seasonId",number,name,status,"measuredCm") VALUES ($1,$2,$3,$4,$1,\'COMPLETED\',8)', [storm, b.id, season.id, Math.floor(Math.random() * 1e8)]);
  const visits: string[] = [];
  await newJob(op, client.id, { title: unique("Snow shovelling"), start: "01:00", end: "02:00", crew: true, price: "35" });
  visits.push((await op.locator("a[href^='/visits/']").first().getAttribute("href"))!.split("/").pop()!.split("?")[0]);
  await sql('UPDATE "Visit" SET "snowEventId" = $2 WHERE id = $1', [visits[0], storm]);
  await owner.close();
  const crew = await browser.newContext({ storageState: STATE.crew, viewport: { width: 390, height: 844 } });
  const page = await crew.newPage();
  await page.goto("/run");
  const stop = page.getByRole("region", { name: "Current stop" }), size = stop.getByRole("group", { name: "Driveway size" });
  if (!(await size.isVisible())) {
    await page.getByRole("button", { name: /^All stops/ }).click();
    const pick = page.getByRole("button", { name: new RegExp(`^Go to this stop.*${client.first}`) });
    if (await pick.isVisible()) await pick.click();
  }
  await expect(size).toContainText("Booked as standard");
  await size.getByRole("button", { name: /^Large/ }).click();
  await size.getByRole("button", { name: "Back" }).click();
  await size.getByRole("button", { name: /^Large/ }).click();
  await expectPhoneFriendly(page);
  // A mis-tap can be taken back before the client is messaged: the stop is back, still asking its size.
  await size.getByRole("button", { name: "Ask the client and move on" }).click();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(size).toContainText("Booked as standard");
  await size.getByRole("button", { name: /^Large/ }).click();
  await size.getByRole("button", { name: "Ask the client and move on" }).click();
  await expect(page.getByText("the client is being asked")).toBeVisible();
  await expect.poll(async () => (await sql<{ h: Date | null }>('SELECT j."sizeHoldAt" AS h FROM "Job" j JOIN "Visit" v ON v."jobId" = j.id WHERE v.id = $1', [visits[0]]))[0].h).not.toBeNull();
  await crew.close();
});

test("with no signal the checklist and the client's signature are taken on the phone, and sent before the stop's Done", async ({ browser }) => {
  const owner = await browser.newContext({ storageState: STATE.owner });
  const op = await owner.newPage();
  const client = await newClient(op, "Offline");
  await newJob(op, client.id, { title: unique("Offline"), start: "00:40", end: "00:55", crew: true });
  const visit = (await op.locator("a[href^='/visits/']").first().getAttribute("href"))!.split("/").pop()!.split("?")[0];
  await owner.close();
  const [b] = await sql<{ id: string }>('SELECT "businessId" AS id FROM "Visit" WHERE id = $1', [visit]), tpl = unique("tpl").replace(" ", "");
  await sql('INSERT INTO "ChecklistTemplate" (id,"businessId",name,items) VALUES ($1,$2,\'Walk\',$3)', [tpl, b.id, JSON.stringify([{ id: "a", label: "Gate shut", type: "CHECKBOX", required: true }, { id: "b", label: "Ice melt put down", type: "YESNO", required: true }, { id: "c", label: "Anything to flag", type: "TEXT", required: false }])]);
  await sql('UPDATE "Job" SET "checklistTemplateId" = $2, "requireSignature" = true WHERE id = (SELECT "jobId" FROM "Visit" WHERE id = $1)', [visit, tpl]);
  // The visit was made before its job had a checklist, so it gets its copy here (a visit is given one when it is made).
  await sql('INSERT INTO "VisitChecklist" (id,"businessId","visitId","templateName",items,answers,"updatedAt") SELECT $1 || \'v\', "businessId", $2, name, items, \'{}\'::jsonb, now() FROM "ChecklistTemplate" WHERE id = $1', [tpl, visit]);
  const saved = async () => (await sql<{ state: string; answers: unknown; signed: string }>('SELECT v.state, (SELECT answers FROM "VisitChecklist" WHERE "visitId" = v.id) AS answers, (SELECT count(*) FROM "Signature" WHERE "visitId" = v.id) AS signed FROM "Visit" v WHERE v.id = $1', [visit]))[0];

  const crew = await browser.newContext({ storageState: STATE.crew, viewport: { width: 390, height: 844 } });
  const page = await crew.newPage();
  await page.goto("/run");
  const stop = page.getByRole("region", { name: "Current stop" });
  if (!(await stop.innerText()).includes(client.first)) {
    await page.getByRole("button", { name: /^All stops/ }).click();
    await page.getByRole("button", { name: new RegExp(`^Go to this stop.*${client.first}`) }).click();
  }
  await expect(stop).toContainText(client.first);
  await expect(stop.getByRole("button", { name: "Checklist and signature first" })).toBeEnabled(); // it opens the sheet (below)

  await crew.setOffline(true);
  await expect(page.getByText(/^No signal/).first()).toBeVisible();
  await stop.getByRole("button", { name: "Checklist and signature first" }).click();
  const sheet = page.getByRole("dialog", { name: "Checklist and signature" });
  await expect(sheet.getByText("2 required left")).toBeVisible();
  await sheet.getByRole("checkbox", { name: /Gate shut/ }).check();
  await sheet.getByRole("group", { name: "Ice melt put down" }).getByRole("radio", { name: "No" }).check();
  await sheet.getByRole("textbox", { name: "Anything to flag" }).fill("Ice by the steps");
  await expectPhoneFriendly(page);
  await sheet.getByRole("button", { name: "Save checklist" }).click();
  await expect(sheet.getByText("Checklist saved on this phone")).toBeVisible();
  await sheet.getByRole("button", { name: "Save signature" }).click(); // nothing drawn yet
  await expect(sheet.getByText("Sign in the box first")).toBeVisible();
  await drawSignature(page);
  await sheet.getByRole("button", { name: "Save signature" }).click();
  await expect(sheet.getByText(/^Signed by/)).toBeVisible();
  await sheet.getByRole("button", { name: "Back to the stop to mark it done" }).click();
  await stop.getByRole("button", { name: "Done", exact: true }).click();
  await expect(stop.getByText(client.first)).toHaveCount(0);
  expect(await saved()).toMatchObject({ state: "SCHEDULED", answers: {}, signed: "0" }); // all of it is still on the phone

  await crew.setOffline(false);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("etc-run-queue")), { timeout: 20_000 }).toBe("[]");
  expect(await saved()).toMatchObject({ state: "COMPLETED", answers: { a: true, b: "no", c: "Ice by the steps" }, signed: "1" });
  await expect(page.getByText("wasn’t updated")).toHaveCount(0);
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
