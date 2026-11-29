// Which stop the crew's phone shows, and what a reload keeps.
import { expect, it } from "vitest";
import { currentStop, withQueued } from "@/components/route-runner";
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
