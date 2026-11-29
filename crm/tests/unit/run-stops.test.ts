// Which stop the crew's phone shows, and what a reload keeps.
import { expect, it } from "vitest";
import { currentStop, withQueued } from "@/components/route-runner";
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
