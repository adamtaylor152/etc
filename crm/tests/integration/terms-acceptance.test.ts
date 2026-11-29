// The booking forms refuse a booking without the terms box, and the tick is kept with the request.
import { expect, it } from "vitest";
import { POST } from "@/app/api/public/bookings/route";
import { db } from "@/server/db";

const email = `terms-${Date.now().toString(36)}@example.com`;
const book = (extra: object) => POST(new Request("http://x/api/public/bookings", { method: "POST", headers: { "x-forwarded-for": `10.9.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` }, body: JSON.stringify({ name: "Terry", email, address: "1 Test St SW, Calgary", services: ["Something else"], payment: "Cash", ...extra }) }));

it("needs a real tick", async () => {
  for (const extra of [{}, { acceptTerms: false }, { acceptTerms: "true" }]) {
    const r = await book(extra);
    expect(r.status).toBe(400);
    expect((await r.json()).error).toMatch(/^Please accept our terms/);
  }
  expect(await db.client.count({ where: { email } })).toBe(0);
  expect((await book({ acceptTerms: true })).status).toBe(201);
  const req = await db.request.findFirstOrThrow({ where: { client: { email } } });
  expect(req.rawPayload).toMatchObject({ acceptTerms: true });
});
