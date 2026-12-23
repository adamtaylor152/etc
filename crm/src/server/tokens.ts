// Link tokens: 32 random bytes (base64url) in the link, only the sha256 in the DB.
// Used for owner login, owner deep links from emails, and every customer-facing page (quote, invoice, upload, hub).
import { createHash, createHmac, randomBytes, randomInt } from "node:crypto";
import type { LinkToken, Prisma, TokenPurpose } from "@/generated/prisma/client";
import type { Db } from "./db";
import { configuredSecret } from "./secret";

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const newRawToken = () => randomBytes(32).toString("base64url");
const ALNUM = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** For a link in a text, where length costs: 10 letters and digits (about 60 bits, still far past guessing over the web), none a phone would leave off the end of a link. */
export const newShortToken = () => Array.from({ length: 10 }, () => ALNUM[randomInt(ALNUM.length)]).join("");

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const TOKEN_RULES: Record<TokenPurpose, { ttlMs: number; maxUses: number | null }> = {
  LOGIN: { ttlMs: 20 * MINUTE, maxUses: 1 },
  // A sign-in link inside every owner notice: a forwarded email (or a proxy log of the URL) must not be a week of owner
  // access. One tap signs in; an owner already signed in on that device goes straight there without using it up.
  OWNER_DEEP_LINK: { ttlMs: DAY, maxUses: 1 },
  QUOTE: { ttlMs: 60 * DAY, maxUses: null },
  INVOICE: { ttlMs: 180 * DAY, maxUses: null },
  CLIENT_HUB: { ttlMs: 90 * DAY, maxUses: null },
  PHOTO_UPLOAD: { ttlMs: 14 * DAY, maxUses: null },
  VISIT_REPORT: { ttlMs: 365 * DAY, maxUses: null },
  REVIEW: { ttlMs: 60 * DAY, maxUses: null },
  VISIT_CONFIRM: { ttlMs: 14 * DAY, maxUses: null },
  PRICE_CHANGE: { ttlMs: 30 * DAY, maxUses: null },
  MESSAGE_VIEW: { ttlMs: 180 * DAY, maxUses: null },
  APP_CODE: { ttlMs: 10 * MINUTE, maxUses: 1 },
};

/**
 * The phone app's 6-digit sign-in code. Stored like a link: only the hash of "app-code:<user>:<code>", so a code is
 * only good for the person it was sent to, and checking one is consumeToken(db, appCodeRaw(user, code), ["APP_CODE"]).
 */
export const appCodeRaw = (userId: string, code: string) => `app-code:${userId}:${code}`;
export async function mintAppCode(db: Db, businessId: string, userId: string, now = new Date()) {
  await db.linkToken.updateMany({ where: { userId, purpose: "APP_CODE", revokedAt: null }, data: { revokedAt: now } }); // the newest code is the only one that works
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  await db.linkToken.create({ data: { businessId, purpose: "APP_CODE", userId, tokenHash: sha256(appCodeRaw(userId, code)), expiresAt: new Date(now.getTime() + TOKEN_RULES.APP_CODE.ttlMs), maxUses: 1 } });
  return code;
}

type Refs = Partial<Pick<LinkToken, "userId" | "clientId" | "requestId" | "quoteId" | "invoiceId" | "jobId" | "visitId" | "redirectPath">>;

export async function mintToken(db: Db, businessId: string, purpose: TokenPurpose, refs: Refs = {}, now = new Date(), raw = newRawToken()) {
  const rule = TOKEN_RULES[purpose];
  await db.linkToken.create({
    data: { businessId, purpose, tokenHash: sha256(raw), expiresAt: new Date(now.getTime() + rule.ttlMs), maxUses: rule.maxUses, ...refs },
  });
  return raw;
}

/** The raw child link for (parent, purpose, refs): an HMAC with the signing secret, so the database alone can't produce it. Pure, unit-tested. */
export const childRaw = (secret: string, parentId: string, purpose: TokenPurpose, refs: Refs, n = 0) =>
  createHmac("sha256", secret).update(`link:${parentId}:${purpose}:${JSON.stringify(refs)}${n ? `:${n}` : ""}`).digest("base64url");

/**
 * A link a page hands out under the link it was opened with (the hub's quote, invoice and report links; a quote's
 * deposit invoice). The same link on every view, so viewing writes one row per document the first time and nothing
 * after. It never outlives its parent, and revoking the parent (revokeTokens) revokes it. Only the hash is stored, as
 * for every link. Without a signing secret (local development) it falls back to a fresh link per view.
 */
export async function childToken(db: Db, parent: Pick<LinkToken, "id" | "businessId" | "expiresAt">, purpose: TokenPurpose, refs: Refs, now = new Date()) {
  const expiresAt = new Date(Math.min(now.getTime() + TOKEN_RULES[purpose].ttlMs, parent.expiresAt.getTime()));
  const secret = configuredSecret();
  if (!secret) {
    const raw = newRawToken();
    await db.linkToken.create({ data: { businessId: parent.businessId, purpose, tokenHash: sha256(raw), expiresAt, maxUses: TOKEN_RULES[purpose].maxUses, parentId: parent.id, ...refs } });
    return raw;
  }
  // One that was revoked or ran out is followed by the next in line, reused in its turn. Ends: each turn passes a row that exists.
  for (let n = 0; ; n++) {
    const raw = childRaw(secret, parent.id, purpose, refs, n), tokenHash = sha256(raw);
    const row = await db.linkToken.findUnique({ where: { tokenHash } });
    if (row && checkToken(row, [purpose], now)) continue;
    // skipDuplicates: two views at once both find nothing and both insert; the second is a no-op.
    if (!row) await db.linkToken.createMany({ data: [{ businessId: parent.businessId, purpose, tokenHash, expiresAt, maxUses: TOKEN_RULES[purpose].maxUses, parentId: parent.id, ...refs }], skipDuplicates: true });
    return raw;
  }
}

/** Revoke links and every link handed out under them, all the way down (a hub's quote's deposit link), so none outlives a revoked hub link. */
export async function revokeTokens(db: Db, where: Prisma.LinkTokenWhereInput, now = new Date()) {
  const ids = new Set((await db.linkToken.findMany({ where: { ...where, revokedAt: null }, select: { id: true } })).map((t) => t.id));
  for (let level = [...ids]; level.length; ) {
    level = (await db.linkToken.findMany({ where: { parentId: { in: level } }, select: { id: true } })).map((t) => t.id).filter((id) => !ids.has(id));
    for (const id of level) ids.add(id);
  }
  if (!ids.size) return 0;
  return (await db.linkToken.updateMany({ where: { id: { in: [...ids] }, revokedAt: null }, data: { revokedAt: now } })).count;
}

/** Daily sweep: a link that expired more than a day ago can never work again and is deleted. */
export const sweepExpiredTokens = (db: Db, now = Date.now()) => db.linkToken.deleteMany({ where: { expiresAt: { lt: new Date(now - DAY) } } });

export type TokenProblem = "missing" | "wrong_purpose" | "revoked" | "expired" | "used_up";

/** Pure check, unit-tested. */
export function checkToken(row: Pick<LinkToken, "purpose" | "revokedAt" | "expiresAt" | "maxUses" | "useCount"> | null,
                           purposes: TokenPurpose[], now = new Date()): TokenProblem | null {
  if (!row) return "missing";
  if (!purposes.includes(row.purpose)) return "wrong_purpose";
  if (row.revokedAt) return "revoked";
  if (row.expiresAt <= now) return "expired";
  if (row.maxUses != null && row.useCount >= row.maxUses) return "used_up";
  return null;
}

/** Look up without using it (GET pages). */
export async function peekToken(db: Db, raw: string, purposes: TokenPurpose[]) {
  const row = raw ? await db.linkToken.findUnique({ where: { tokenHash: sha256(raw) } }) : null;
  const problem = checkToken(row, purposes);
  return problem ? { ok: false as const, problem, row } : { ok: true as const, token: row! };
}

/** Use it (POST). The conditional update makes concurrent double-use safe for single-use tokens. */
export async function consumeToken(db: Db, raw: string, purposes: TokenPurpose[]) {
  const peek = await peekToken(db, raw, purposes);
  if (!peek.ok) return peek;
  const t = peek.token;
  const res = await db.linkToken.updateMany({
    where: { id: t.id, useCount: t.useCount, revokedAt: null },
    data: { useCount: { increment: 1 }, lastUsedAt: new Date() },
  });
  return res.count === 1 ? peek : { ok: false as const, problem: "used_up" as TokenProblem };
}
