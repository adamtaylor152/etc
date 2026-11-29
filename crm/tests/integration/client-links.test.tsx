// A client's link that no longer works offers the way back in (a new link to their own page, by email), and a snow job
// held for a bigger driveway price shows on that page with the link to approve it.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { mintToken, peekToken } from "@/server/tokens";
import Hub from "@/app/(public)/hub/[token]/page";
import Invoice from "@/app/(public)/i/[token]/page";
import PriceChange from "@/app/(public)/p/[token]/page";
import Quote from "@/app/(public)/q/[token]/page";
import Review from "@/app/(public)/r/[token]/page";
import Upload from "@/app/(public)/u/[token]/page";
import Visit from "@/app/(public)/v/[token]/page";

const t = Math.random().toString(36).slice(2, 10);
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each page has its own PageProps<"/route">
const show = async (Page: (p: any) => Promise<React.ReactNode>, token: string) => renderToStaticMarkup(await Page({ params: Promise.resolve({ token }), searchParams: Promise.resolve({}) })).replace(/<!-- -->/g, "");
let bid = "", clientId = "", propertyId = "";

beforeAll(async () => {
  bid = (await db.business.create({ data: { slug: `cl-${t}`, name: "T" } })).id;
  clientId = (await db.client.create({ data: { businessId: bid, firstName: "Rae", lastName: "Fox", email: `rae-${t}@example.test`, source: "MANUAL" } })).id;
  propertyId = (await db.property.create({ data: { businessId: bid, clientId, formatted: `${t} Held Rd SW, Calgary`, normalized: `${t} held rd` } })).id;
});

describe("a link that no longer works", () => {
  it("offers a new link by email on every page, never a dead end", async () => {
    const old = await mintToken(db, bid, "CLIENT_HUB", { clientId }, new Date(Date.now() - 400 * 864e5)); // long expired
    for (const [Page, token] of [[Hub, old], [Hub, "nope"], [Invoice, "nope"], [Quote, "nope"], [Visit, "nope"], [PriceChange, "nope"], [Invoice, old]] as const) {
      const html = await show(Page, token);
      expect(html).toContain("This link has expired");
      expect(html).toMatch(/<a [^>]*href="\/hub"[^>]*>Get a new link by email<\/a>/);
    }
  });
  it("a review or photo link too, without promising the same link back: their page can't send one", async () => {
    const old = await mintToken(db, bid, "CLIENT_HUB", { clientId }, new Date(Date.now() - 400 * 864e5));
    for (const [Page, token, says] of [[Review, "nope", "We can’t send this review link again"], [Review, old, "We can’t send this review link again"], [Upload, "nope", "reply to our email or call us and we’ll send a fresh photo link"], [Upload, old, "fresh photo link"]] as const) {
      const html = await show(Page, token);
      expect(html).toContain("This link has expired");
      expect(html).toContain(says);
      expect(html).toContain("we’ll send a link to your page");
      expect(html).not.toContain("quotes, invoices and visits"); // the usual promise is of a page that lists the thing they came for
      expect(html).toMatch(/<a [^>]*href="\/hub"[^>]*>Get a new link by email<\/a>/);
    }
  });
});

describe("a snow job waiting on a new driveway price", () => {
  const job = (pendingPrice: object | undefined, n: number) => db.job.create({ data: {
    businessId: bid, number: n, clientId, propertyId, kind: "ONE_OFF", title: "Snow shovelling", billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT",
    ...(pendingPrice ? { sizeHoldAt: new Date(), pendingPrice } : {}), lineItems: { create: [{ name: "Snow shovelling (one-time)", unitPriceCents: 3500, totalCents: 3500 }] },
  } });
  it("shows on their page with a link that opens the price to approve", async () => {
    const hub = await mintToken(db, bid, "CLIENT_HUB", { clientId });
    await job(undefined, 1);
    expect(await show(Hub, hub)).not.toContain("snow price"); // nothing held: no notice
    const held = await job({ size: "LARGE", extraWalk: false, base: 5000, walk: 0 }, 2);
    const html = await show(Hub, hub);
    expect(html).toContain("Your snow price needs your OK");
    expect(html).toContain(`We checked the driveway at ${t} Held Rd SW and it’s bigger than the size booked.`);
    const link = /href="\/p\/([\w-]+)"[^>]*>See the new price</.exec(html)?.[1] ?? "";
    expect(await peekToken(db, link, ["PRICE_CHANGE"])).toMatchObject({ ok: true, token: { jobId: held.id, clientId } });
    const page = await show(PriceChange, link);
    expect(page).toContain("$50.00");
    expect(page).toContain("Sounds good, keep me booked");
    // Answered (here: cancelled), the notice goes.
    await db.job.update({ where: { id: held.id }, data: { closedAt: new Date() } });
    expect(await show(Hub, hub)).not.toContain("snow price");
  });
  it("an oversized driveway waits for our quote: a notice, and nothing to approve yet", async () => {
    const hub = await mintToken(db, bid, "CLIENT_HUB", { clientId });
    await job({ size: "OVERSIZED", extraWalk: false, base: 0, walk: 0, quote: true }, 3);
    const html = await show(Hub, hub);
    expect(html).toContain("We’re working out your snow price");
    expect(html).not.toContain("See the new price");
  });
});
