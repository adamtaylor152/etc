// Signs in without email: writes an owner session and a crew user + session straight into the test database
// (the cookie holds a random value, the Session row its sha256; see src/server/auth.ts), then saves each cookie
// as a Playwright storage state. Expects `pnpm prisma migrate deploy && pnpm db:seed` with OWNER_EMAILS=owner@example.com.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import type { FullConfig } from "@playwright/test";
import pg from "pg";
import { CREW_EMAIL, OWNER_EMAIL, STATE } from "./helpers";

export default async function globalSetup(config: FullConfig) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL to the test database");
  const host = new URL(config.projects[0].use.baseURL!).hostname;
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const biz = (await client.query(`select id from "Business" where slug = $1`, [process.env.BUSINESS_SLUG ?? "etc"])).rows[0];
    if (!biz) throw new Error("No business: run pnpm db:seed first");
    const owner = (await client.query(`select id from "User" where "businessId" = $1 and email = $2 and role = 'OWNER'`, [biz.id, OWNER_EMAIL])).rows[0];
    if (!owner) throw new Error(`No owner ${OWNER_EMAIL}: seed with OWNER_EMAILS=${OWNER_EMAIL}`);
    const crew = (await client.query(
      `insert into "User" (id, "businessId", email, name, role) values ($1, $2, $3, 'Casey Crew', 'CREW')
       on conflict ("businessId", email) do update set active = true, role = 'CREW' returning id`,
      [randomUUID(), biz.id, CREW_EMAIL])).rows[0];

    mkdirSync(STATE.dir, { recursive: true });
    for (const [userId, file] of [[owner.id, STATE.owner], [crew.id, STATE.crew]]) {
      const raw = randomBytes(32).toString("base64url");
      // Timestamps are UTC in timestamp-without-time-zone columns (Prisma's convention), so compute them in SQL.
      await client.query(
        `insert into "Session" (id, "userId", "businessId", "expiresAt", "lastSeenAt")
         values ($1, $2, $3, (now() at time zone 'utc') + interval '30 days', now() at time zone 'utc')`,
        [createHash("sha256").update(raw).digest("hex"), userId, biz.id]);
      writeFileSync(file, JSON.stringify({
        cookies: [{ name: "etc_session", value: raw, domain: host, path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" }],
        origins: [],
      }));
    }
  } finally {
    await client.end();
  }
}
