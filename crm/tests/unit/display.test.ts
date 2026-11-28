import { describe, expect, it } from "vitest";
import { moveStatus } from "@/components/move-status";
import { prettyPhone } from "@/components/phone";
import { cleanContactPoints } from "@/server/clients";
import { dateLabel, dateOnly, localDayStart, paidWhen, prettyDate, prettyDateTime, toDbDate } from "@/server/dates";
import { toE164 } from "@/server/sms";

describe("prettyPhone", () => {
  it("shows every ten-digit number the same way", () => {
    for (const raw of ["+14035559876", "403-555-9876", "(403) 555-9876", "4035559876", "1 403 555 9876"]) expect(prettyPhone(raw)).toBe("(403) 555-9876");
  });
  it("leaves anything else as typed", () => {
    expect(prettyPhone("403-555-9876 x12")).toBe("403-555-9876 x12");
    expect(prettyPhone("+44 20 7946 0958")).toBe("+44 20 7946 0958");
    expect(prettyPhone(null)).toBe("");
  });
  it("saves back as the same number (the edit client form shows prettyPhone and posts it)", () => {
    for (const raw of ["+14035559876", "403-555-9876", "4035559876", "1 403 555 9876", "403-555-9876 x12", "+44 20 7946 0958", "555-9876", ""]) {
      expect(toE164(prettyPhone(raw)) ?? prettyPhone(raw)).toBe(toE164(raw) ?? raw);
    }
    const stored = [{ number: "+14035559876", label: "Mobile", sms: true }];
    expect(cleanContactPoints({ phones: stored.map((p) => ({ ...p, number: prettyPhone(p.number) })), emails: [] }).phones).toEqual(stored);
  });
});

describe("moveStatus", () => {
  it("says whether the client was told", () => {
    expect(moveStatus({ warnings: [], notified: "email" })).toBe("Saved. Client emailed about the new time.");
    expect(moveStatus({ warnings: [], notified: "text" })).toBe("Saved. Client texted about the new time.");
    expect(moveStatus({ warnings: [], notified: null })).toBe("Saved.");
  });
  it("keeps conflicts in the message", () => {
    expect(moveStatus({ warnings: ["dad is already booked then"], notified: "email" })).toBe("Saved, but: dad is already booked then. Client emailed about the new time.");
  });
});

describe("dates name their year when it isn't this one", () => {
  const now = new Date("2026-11-28T18:00:00Z");
  it("leaves this year as it was", () => {
    expect(prettyDate("2026-12-04", now)).toBe("Fri, Dec 4");
    expect(prettyDateTime(new Date("2026-11-28T20:37:00Z"), now)).toMatch(/^Nov\.? 28, 2:37 p\.m\.$/);
    expect([prettyDate(null), prettyDateTime(null), dateLabel(null), paidWhen(null)]).toEqual(["", "", "", ""]);
  });
  it("adds the year to last year and next year", () => {
    expect(prettyDate("2025-12-04", now)).toBe("Thu, Dec 4, 2025");
    expect(prettyDate("2027-01-01", now)).toBe("Fri, Jan 1, 2027");
    expect(prettyDateTime(new Date("2025-08-20T20:37:00Z"), now)).toMatch(/^Aug\.? 20, 2025, 2:37 p\.m\.$/);
  });
  it("goes by the year in Calgary, where New Year comes after midnight UTC", () => {
    const eve = new Date("2027-01-01T03:00:00Z"); // still Dec 31, 2026 in Calgary
    expect(prettyDate("2026-12-31", eve)).toBe("Thu, Dec 31");
    expect(prettyDateTime(eve, eve)).toMatch(/^Dec\.? 31, \d{1,2}:/);
    expect(prettyDateTime(eve, new Date("2027-02-01T18:00:00Z"))).toMatch(/^Dec\.? 31, 2026, /);
  });
  it("always shows it on documents", () => expect(dateLabel("2026-12-04")).toBe("Dec 4, 2026"));
  it("shows no time for money that only has a day (midnight in Calgary, summer or winter)", () => {
    expect(paidWhen(localDayStart("2026-08-20"), now)).toMatch(/^Aug\.? 20$/);
    expect(paidWhen(localDayStart("2025-01-15"), now)).toMatch(/^Jan\.? 15, 2025$/);
    const timed = new Date(localDayStart("2026-08-20").getTime() + 60_000);
    expect(paidWhen(timed, now)).toBe(prettyDateTime(timed, now));
  });
});

describe("dateOnly", () => {
  it("reads a calendar date as it is and an instant as its day in Calgary", () => {
    expect(dateOnly(toDbDate("2026-11-28"))).toBe("2026-11-28");
    expect(dateOnly(new Date("2026-08-01T02:30:00Z"))).toBe("2026-07-31"); // 8:30 p.m. the evening before
    expect(dateOnly(new Date("2026-07-31T18:00:00Z"))).toBe("2026-07-31");
    expect(dateOnly(localDayStart("2026-07-31"))).toBe("2026-07-31");
    expect(dateOnly(null)).toBeNull();
  });
});
