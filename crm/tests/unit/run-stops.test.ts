// Which stop the crew's phone shows, and what a reload keeps.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { RouteRunner, currentStop, rowDetail, withQueued } from "@/components/route-runner";
import { touchedAnswers, withPhotos } from "@/server/ops/stop-forms";
import type { RunStop } from "@/server/runner";

const stop = (visitId: string, state = "SCHEDULED", startedBy: string | null = null) => ({ visitId, state, startedBy }) as RunStop;

it("shows where I am, then where I'm heading, never where someone else is; one picked comes first", () => {
  const id = (stops: RunStop[], picked = "") => currentStop(stops, "me", picked)?.visitId;
  expect(id([stop("a"), stop("b", "EN_ROUTE", "me"), stop("c", "IN_PROGRESS", "me")])).toBe("c");
  expect(id([stop("a"), stop("b", "EN_ROUTE", "me"), stop("c", "IN_PROGRESS", "other")])).toBe("b");
  expect(id([stop("a"), stop("c", "IN_PROGRESS", "other")])).toBe("a");
  expect(id([stop("a", "IN_PROGRESS", "other"), stop("b")])).toBe("b");
  expect(id([stop("a"), stop("b", "EN_ROUTE", "me"), stop("c")], "c")).toBe("c");
  expect(id([stop("a"), stop("c", "COMPLETED", "me")], "c")).toBe("a");
});

it("keeps taps that haven't been sent yet on top of what the office has", () => {
  const q = [{ id: "1", visitId: "a", to: "IN_PROGRESS" as const }, { id: "2", visitId: "a", to: "COMPLETED" as const }, { id: "3", visitId: "b", to: "RETURN" as const }];
  expect(withQueued([stop("a"), stop("b", "COMPLETED")], q, "me").map((s) => s.state)).toEqual(["COMPLETED", "COMPLETED"]);
  expect(currentStop(withQueued([stop("z"), stop("a")], q.slice(0, 1), "me"), "me", "")?.visitId).toBe("a"); // still where they are
});

it("keeps a checklist and signature taken on the phone over a reload, and says what Done still waits for", () => {
  const items = [{ id: "a", label: "Gate shut", type: "CHECKBOX" as const, required: true }, { id: "p", label: "After photo", type: "PHOTO" as const, required: true }];
  const s = { ...stop("a"), checklist: { name: "Walk", items, answers: {}, photos: [] }, sign: "The work was completed to my satisfaction.", needs: "the checklist and the client’s signature" };
  const one = withQueued([s, stop("b")], [{ id: "1", visitId: "a", to: "CHECKLIST", answers: { a: true } }], "me");
  expect(one[0]).toMatchObject({ state: "SCHEDULED", needs: "the checklist and the client’s signature", checklist: { answers: { a: true } } }); // the photo is still missing
  expect(one[1]).toEqual(stop("b"));
  const two = withQueued(one, [{ id: "2", visitId: "a", to: "SIGN", name: "Pat" }], "me");
  expect(two[0]).toMatchObject({ state: "SCHEDULED", sign: null, needs: "the checklist" });
  expect(withPhotos(two, [{ visitId: "a", caption: "checklist:p" }, { visitId: "a" }, { visitId: "b", caption: "checklist:p" }])[0]).toMatchObject({ needs: null, checklist: { photos: ["p"] } });
});

it("sends only the checklist answers touched on this phone, not its old copy of the rest", () => {
  const onPhone = { gate: true, note: "as it was an hour ago", bags: 2 };
  expect(touchedAnswers(onPhone, ["bags"])).toEqual({ bags: 2 });
  expect(touchedAnswers(onPhone, [])).toEqual({});
  expect(touchedAnswers({ ...onPhone, gate: false }, new Set(["gate", "bags"]))).toEqual({ gate: false, bags: 2 });
});

it("shows each stop's notes for the crew on the route itself, and nothing extra on a stop with none", () => {
  const full = (visitId: string, address: string, notes: string | null) => ({ ...stop(visitId), address, client: "Dana Fox", job: "Snow", notes, people: [], extras: [], targetMin: 20 }) as RunStop;
  const html = (stops: RunStop[]) => renderToStaticMarkup(createElement(RouteRunner, { date: "2026-01-05-me", initial: stops, me: "me" }));
  const page = html([full("a", "1 A St", "Salt the steps"), full("b", "2 B St", "Side gate sticks"), full("c", "3 C St", null)]);
  expect(page.split("Salt the steps").length - 1).toBe(2); // the stop I'm on: on its card and on its row in the list
  expect(page.split("Side gate sticks").length - 1).toBe(1); // a later stop: on its row, before it is opened
  expect(html([full("c", "3 C St", null)])).not.toContain("amber"); // no notes, nothing to warn about
});

it("says on the closed list that stops ahead have notes, shows what each stop is, and greys a finished stop's notes", () => {
  const full = (visitId: string, over: Partial<RunStop>) => ({ ...stop(visitId), address: `${visitId} St`, client: "Dana Fox", job: "Snow", notes: null, people: [], extras: [], targetMin: 20, ...over }) as RunStop;
  const html = (stops: RunStop[]) => renderToStaticMarkup(createElement(RouteRunner, { date: "2026-01-05-me", initial: stops, me: "me" }));
  expect(rowDetail(full("a", { time: "10:30 a.m.", job: "Hang shelves", gate: "2290", hazards: "icy steps", extras: ["Ice melt", "2 cars"] }))).toBe("10:30 a.m. · Hang shelves · Gate 2290 · Careful: icy steps · Ice melt · 2 cars");
  expect(rowDetail(full("a", { job: "Return visit", isReturn: true }))).toBe(""); // its address already says so
  const page = html([full("a", { state: "COMPLETED", notes: "Shovel to the curb" }), full("b", { notes: "Salt the steps" }), full("c", { notes: "Side gate sticks" }), full("d", {})]);
  expect(page).toContain("1 ahead has notes"); // c: not the one I'm on (b), not the finished one (a)
  expect(page).toMatch(/font-normal">Shovel to the curb/); // finished: no longer amber
  expect(page).toMatch(/text-amber-300">Side gate sticks/);
  expect(html([full("b", { notes: "Salt the steps" }), full("d", {})])).not.toContain("ahead ha"); // only my own stop has notes
});
