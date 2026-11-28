import { beforeAll, describe, expect, it } from "vitest";
import { feedPath, feedUser, newCalendarKey, toIcs } from "@/server/ical";

describe("toIcs", () => {
  it("writes timed and all-day events with escaped text", () => {
    const ics = toIcs("etc. · Sam", [
      { uid: "visit-1", title: "Gutters; front, back", location: "12 Elm St, Calgary", notes: "Gate code 1234\nDog in yard", date: "2026-12-02", start: new Date("2026-12-02T16:00:00Z"), end: new Date("2026-12-02T18:00:00Z") },
      { uid: "task-2", title: "Buy ice melt", date: "2026-12-31" },
    ], new Date("2026-12-01T00:00:00Z"));
    expect(ics).toContain("DTSTART:20261202T160000Z\r\nDTEND:20261202T180000Z");
    expect(ics).toContain(String.raw`SUMMARY:Gutters\; front\, back`);
    expect(ics).toContain("DESCRIPTION:Gate code 1234\\nDog in yard");
    expect(ics).toContain("DTSTART;VALUE=DATE:20261231\r\nDTEND;VALUE=DATE:20270101"); // all-day ends the next day, across a year
    expect(ics.startsWith("BEGIN:VCALENDAR\r\n") && ics.endsWith("END:VCALENDAR\r\n")).toBe(true);
  });
});

describe("feed links", () => {
  beforeAll(() => { process.env.MEDIA_SIGNING_SECRET = "test-secret-at-least-16"; });
  const people = new Map([["user123", { id: "user123", calendarKey: null as string | null }], ["user999", { id: "user999", calendarKey: null }]]);
  const load = async (id: string) => people.get(id) ?? null;
  it("accept their own signature and nothing else", async () => {
    const key = feedPath(people.get("user123")!).split("/").pop()!;
    expect((await feedUser(key, load))?.id).toBe("user123");
    expect((await feedUser(`${key}.ics`, load))?.id).toBe("user123");
    expect(await feedUser(key.replace("user123", "user999"), load)).toBeNull();
    expect(await feedUser("user123.", load)).toBeNull();
    expect(await feedUser("user123", load)).toBeNull();
    expect(await feedUser(key.replace("user123", "nobody"), load)).toBeNull();
  });
  it("resetting one person's calendar key kills their old link, and only theirs", async () => {
    const u = people.get("user123")!, other = people.get("user999")!;
    const oldKey = feedPath(u).split("/").pop()!, otherKey = feedPath(other).split("/").pop()!;
    u.calendarKey = newCalendarKey();
    const newKey = feedPath(u).split("/").pop()!;
    expect(newKey).not.toBe(oldKey);
    expect(await feedUser(oldKey, load)).toBeNull();
    expect((await feedUser(newKey, load))?.id).toBe("user123");
    expect((await feedUser(otherKey, load))?.id).toBe("user999");
    expect(newCalendarKey()).not.toBe(u.calendarKey);
  });
});
