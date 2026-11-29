// The rest of the security and deploy reviews, as pure rules: whose IP to believe, when a text may go, which emails
// carry the client's whole hub, what a public booking confirmation repeats, and the booking estimate from the price book.
import { describe, expect, it } from "vitest";
import { confirmationEcho } from "@/server/booking/create";
import { fromLocalInput } from "@/server/dates";
import { estimate, priceLabels, SEED_PRICES, validate, type EstimatePrices } from "@/server/booking/validate";
import { textTiming } from "@/server/email/outbox";
import { hubLinkFor } from "@/server/email/templates";
import { clientIp, fromCloudflare } from "@/server/http";
import { childRaw, TOKEN_RULES } from "@/server/tokens";

const headers = (h: Record<string, string>) => new Headers(h);

describe("client IP (Cloudflare -> Traefik -> Next)", () => {
  it("knows Cloudflare's edge addresses, IPv4 and IPv6", () => {
    for (const ip of ["173.245.48.1", "104.16.0.1", "172.71.255.254", "::ffff:162.158.1.1", "2606:4700::6810:84e5", "2a06:98c7:ffff::1"]) expect(fromCloudflare(ip)).toBe(true);
    for (const ip of ["203.0.113.9", "10.0.0.2", "172.80.0.1", "2001:db8::1", "not an ip", ""]) expect(fromCloudflare(ip)).toBe(false);
  });
  it("believes CF-Connecting-IP only when Cloudflare is the hop that connected", () => {
    expect(clientIp(headers({ "cf-connecting-ip": "198.51.100.7", "x-forwarded-for": "162.158.10.20" }))).toBe("198.51.100.7");
    // Sent straight to the origin: the header is whatever the caller typed, so the connecting address counts.
    expect(clientIp(headers({ "cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "203.0.113.9" }))).toBe("203.0.113.9");
    // Earlier X-Forwarded-For entries are the caller's own; only the last (added by Traefik) is real.
    expect(clientIp(headers({ "cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "162.158.10.20, 203.0.113.9" }))).toBe("203.0.113.9");
    expect(clientIp(headers({ "x-forwarded-for": "9.9.9.9, 162.158.10.20", "cf-connecting-ip": "198.51.100.7" }))).toBe("198.51.100.7");
    expect(clientIp(headers({ "cf-connecting-ip": "junk", "x-forwarded-for": "162.158.10.20" }))).toBe("162.158.10.20");
    expect(clientIp(headers({ "cf-connecting-ip": "198.51.100.7" }))).toBeNull(); // no hop at all: nothing to trust it by
    expect(clientIp(headers({}))).toBeNull();
    expect(clientIp(new Request("http://x/", { headers: { "x-forwarded-for": "203.0.113.9" } }))).toBe("203.0.113.9");
    // Next's headers() object carries an internal `headers` field of its own; it must be read as headers, not unwrapped.
    const nextLike = Object.assign(headers({ "x-forwarded-for": "203.0.113.9" }), { headers: {} });
    expect(clientIp(nextLike)).toBe("203.0.113.9");
  });
});

describe("quiet hours for texts (9 p.m. to 8 a.m. Calgary)", () => {
  // Built from Calgary wall-clock times (the offset comes from the time-zone data, not hard-coded here).
  const at = (local: string) => fromLocalInput(local)!;
  const night = at("2026-12-01T23:30"), early = at("2026-12-02T05:00"), day = at("2026-12-02T11:00"), eight = at("2026-12-02T08:00");
  it("automatic texts wait for 8 a.m., and so do their retries", () => {
    for (const t of ["sms.visit_reminder", "sms.quote", "sms.opt_in", "sms.review_request", "sms.price_change"]) {
      expect(textTiming(t, night, false)).toEqual(eight);
      expect(textTiming(t, early, true)).toEqual(eight);
      expect(textTiming(t, day, true)).toBe("now");
      expect(textTiming(t, at("2026-12-02T21:00"), false)).toEqual(at("2026-12-03T08:00"));
    }
  });
  it("texts sent as the crew works go at once, but a retry in quiet hours is dropped as stale", () => {
    for (const t of ["sms.on_my_way", "sms.visit_done", "sms.visit_skipped", "sms.storm_heads_up"]) {
      expect(textTiming(t, early, false)).toBe("now");
      expect(textTiming(t, early, true)).toBe("drop");
      expect(textTiming(t, day, true)).toBe("now");
    }
  });
  it("texts their caller already timed keep that time on the first try", () => {
    expect(textTiming("sms.missed_call", night, false)).toBe("now");
    expect(textTiming("sms.missed_call", night, true)).toEqual(eight);
  });
});

describe("links in emails", () => {
  it("only the client's own address gets the hub link", () => {
    expect(hubLinkFor("Pat@Example.com", "pat@example.com")).toBe(true);
    expect(hubLinkFor("accounts@manager.example", "pat@example.com")).toBe(false);
    expect(hubLinkFor("", "")).toBe(false);
  });
  it("owner notice sign-in links last a day and work once", () => {
    expect(TOKEN_RULES.OWNER_DEEP_LINK).toEqual({ ttlMs: 86_400_000, maxUses: 1 });
  });
  it("a child link is the same for the same parent and document, and different otherwise", () => {
    const a = childRaw("s".repeat(20), "parent1", "INVOICE", { clientId: "c1", invoiceId: "i1" });
    expect(childRaw("s".repeat(20), "parent1", "INVOICE", { clientId: "c1", invoiceId: "i1" })).toBe(a);
    expect(childRaw("s".repeat(20), "parent2", "INVOICE", { clientId: "c1", invoiceId: "i1" })).not.toBe(a);
    expect(childRaw("s".repeat(20), "parent1", "INVOICE", { clientId: "c1", invoiceId: "i2" })).not.toBe(a);
    expect(childRaw("t".repeat(20), "parent1", "INVOICE", { clientId: "c1", invoiceId: "i1" })).not.toBe(a);
  });
});

describe("public booking confirmation", () => {
  it("repeats a short first name and the address, never the access or free-text notes", () => {
    const p = confirmationEcho({ name: "Buy cheap pills at spam.example now", address: "x".repeat(300), access: "click http://spam.example", notes: "a".repeat(2000), estimate: "$35" });
    expect(p).toEqual({ name: "Buy", address: "x".repeat(120), access: "", notes: "", estimate: "$35" });
    expect(confirmationEcho({ name: "A".repeat(80), address: "1 Main St", access: "", notes: "" }).name).toHaveLength(30);
  });
});

describe("booking estimate from the price book", () => {
  const raised: EstimatePrices = { once: { STANDARD: 4000, LARGE: 5750 }, push: { STANDARD: 3200, LARGE: 4800 }, walk: 1250, iceMelt: 600 };
  it("the seeded prices still give the strings the Python site pinned", () => {
    expect(estimate({ services: ["Snow shovelling"], plan: "One-time visit", icemelt: false })).toBe("$35");
    expect(estimate({ services: ["Snow shovelling"], plan: "Every snowfall", icemelt: true, size: "Large", extraWalk: true }, SEED_PRICES)).toBe("$60 / snowfall");
  });
  it("follows the owner's prices", () => {
    expect(estimate({ services: ["Snow shovelling"], plan: "One-time visit", icemelt: false }, raised)).toBe("$40");
    expect(estimate({ services: ["Snow shovelling", "Window cleaning"], plan: "Every snowfall", icemelt: true, size: "Large", extraWalk: true }, raised)).toBe("$66.50 / snowfall + quote");
    expect(estimate({ services: ["Snow shovelling"], plan: "One-time visit", icemelt: false, size: "Oversized" }, raised)).toBe("Quote");
    const b = validate({ name: "A B", email: "a@example.com", address: "1 Main St", payment: "Cash", plan: "One-time visit", services: ["Snow shovelling"], size: "Large", icemelt: true }, "2026-12-01", ["Snow shovelling"], raised);
    expect(b.estimate).toBe("$63.50");
  });
  it("labels the form's choices with the same prices", () => {
    expect(priceLabels(SEED_PRICES, false)).toEqual({ cars: null, from: "from $30", planOff: "$5 off every time", large: " (+$15)", walk: "+$10", iceMelt: "+$5" });
    expect(priceLabels(raised, true)).toEqual({ cars: null, from: "from $32", planOff: "$8 off every time", large: " (+$16)", walk: "+$12.50", iceMelt: "+$6" });
    expect(priceLabels({ ...raised, push: raised.once }, false).planOff).toBeNull(); // no discount, no promise of one
  });
});
