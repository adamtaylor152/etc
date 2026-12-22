// Driveway size pricing for snow shovelling. Clients pick a size when booking; an owner checks it on the satellite view
// before the first visit, or the crew do when they get there. Smaller or same: price applied. Bigger: the job is held and the client gets a link to OK the
// new price (or cancel). Oversized: held until someone sends a quote.
import { CARS_KEY, CARS_NAME, carsOn, chargesForVisit, isCars, WALK_PREFIX } from "../billing/charges";
import { Prisma, type DriveSize } from "@/generated/prisma/client";
import { db, type Tx } from "../db";
import { enqueue, enqueueSms, kickOutbox } from "../email/outbox";
import { env } from "../env";
import { clientName } from "../queries";
import { logActivity } from "../records";
import { OPEN_VISIT } from "../status/visit";
import { iceMeltPrice, pricedNow } from "./visit-charges";
import { isSnowVisit } from "./visit-times";

type Actor = { id: string; businessId: string };
export const SIZES: Record<DriveSize, { label: string; short: string }> = {
  STANDARD: { label: "Standard (1–2 car, normal walk)", short: "Standard" },
  LARGE: { label: "Large (3 or more cars, long or wide)", short: "Large" },
  OVERSIZED: { label: "Oversized (acreage, lane, commercial)", short: "Oversized" },
};
/** "$45" or "$45.50" (prices include tax), for texts and emails; pages use `cad`. */
export const dollars = (c: number) => `$${(c / 100).toFixed(c % 100 ? 2 : 0)}`;
const SIZE_ORDER: DriveSize[] = ["STANDARD", "LARGE", "OVERSIZED"];
export const sizeFromLabel = (s: unknown): DriveSize => (s === "Large" ? "LARGE" : s === "Oversized" ? "OVERSIZED" : "STANDARD");

export type SnowPrices = { once: Record<"STANDARD" | "LARGE", number>; push: Record<"STANDARD" | "LARGE", number>; walk: number };
export async function snowPrices(tx: Tx | typeof db, businessId: string): Promise<SnowPrices> {
  const rows = await tx.service.findMany({ where: { businessId, key: { in: ["snow_once", "snow_once_large", "snow_plan_push", "snow_plan_push_large", "extra_walk"] } } });
  const p = (k: string, fallback: number) => rows.find((r) => r.key === k)?.unitPriceCents ?? fallback;
  return { once: { STANDARD: p("snow_once", 3500), LARGE: p("snow_once_large", 5000) }, push: { STANDARD: p("snow_plan_push", 3000), LARGE: p("snow_plan_push_large", 4500) }, walk: p("extra_walk", 1000) };
}

/** What cleaning off one car costs: the price book's fixed-price add-on, or null when it isn't offered. */
export async function carsPrice(tx: Tx | typeof db, businessId: string): Promise<number | null> {
  return (await tx.service.findFirst({ where: { businessId, key: CARS_KEY, active: true, isAddon: true, pricingMode: "FIXED" } }))?.unitPriceCents ?? null;
}

/** Price for a size (null = oversized, needs a quote). Pure. */
export function snowCharge(prices: SnowPrices, plan: boolean, size: DriveSize, extraWalk: boolean) {
  if (size === "OVERSIZED") return null;
  return { base: (plan ? prices.push : prices.once)[size], walk: extraWalk ? prices.walk : 0 };
}

const isBase = (name: string) => name.startsWith("Snow shovelling");
const isWalk = (name: string) => name.startsWith(WALK_PREFIX);
export const BASE_NAME = { plan: { STANDARD: "Snow shovelling, every snowfall (per push)", LARGE: "Snow shovelling, every snowfall, large driveway (per push)" }, once: { STANDARD: "Snow shovelling (one-time)", LARGE: "Snow shovelling (one-time), large driveway" } };
export const WALK_NAME = "Extra sidewalk (corner lot / long walk)";

/** What the job charges per visit now (base + extra sidewalk lines). */
export function currentCharge(lines: { name: string; unitPriceCents: number }[]) {
  return { base: lines.find((l) => isBase(l.name))?.unitPriceCents ?? 0, walk: lines.find((l) => isWalk(l.name))?.unitPriceCents ?? 0 };
}

/** The size check's extra-sidewalk box: ticked when the address has one, or a job there charges one (one added by hand). */
export const walkTicked = (p: { extraWalk: boolean; jobs: { lineItems: { name: string; unitPriceCents: number }[] }[] }) => p.extraWalk || p.jobs.some((j) => currentCharge(j.lineItems).walk > 0);

/** What a visit of this snow job charges on top of currentCharge (ice melt, cars, the owner's own lines): the same sum billing does, and in words. Pure, unit-tested. */
export function addOns(job: Omit<Parameters<typeof chargesForVisit>[0], "lineItems"> & { lineItems: { name: string; quantity: unknown; unitPriceCents: number }[] }, iceMeltCents: number) {
  const rest = job.lineItems.filter((l) => !isBase(l.name) && !isWalk(l.name)).map((l) => ({ ...l, quantity: Number(l.quantity), perVisit: true }));
  const lines = chargesForVisit({ ...job, billingType: "PER_VISIT", pricePerPushCents: 0, depthTiers: null, lineItems: rest }, { iceMeltApplied: null }, iceMeltCents).filter((l) => l.totalCents > 0);
  const words = lines.map((l) => (isCars(l.name) ? `${l.quantity} car${l.quantity === 1 ? "" : "s"} cleaned off` : l.name === "Ice melt" ? "ice melt" : l.name));
  return { cents: lines.reduce((a, l) => a + l.totalCents, 0), words: words.join(", ").replace(/, (?=[^,]*$)/, " and ") };
}

async function applyCharge(tx: Tx, job: { id: string; kind: string }, size: "STANDARD" | "LARGE", c: { base: number; walk: number }) {
  const plan = job.kind === "SNOW_PLAN";
  const lines = await tx.jobLineItem.findMany({ where: { jobId: job.id } });
  const base = lines.find((l) => isBase(l.name));
  const name = (plan ? BASE_NAME.plan : BASE_NAME.once)[size];
  if (base) await tx.jobLineItem.update({ where: { id: base.id }, data: { name, unitPriceCents: c.base, totalCents: c.base, quantity: 1 } });
  else await tx.jobLineItem.create({ data: { jobId: job.id, name, unitPriceCents: c.base, totalCents: c.base, perVisit: true } });
  await setWalkLine(tx, job.id, c.walk);
  await tx.job.update({ where: { id: job.id }, data: { ...(plan ? { pricePerPushCents: c.base } : {}), sizeHoldAt: null, pendingPrice: Prisma.DbNull } });
}

/** The job's extra-sidewalk line at this price per visit (0 = no extra sidewalk). */
export async function setWalkLine(tx: Tx, jobId: string, cents: number) {
  const walk = (await tx.jobLineItem.findMany({ where: { jobId } })).find((l) => isWalk(l.name));
  if (cents && walk) await tx.jobLineItem.update({ where: { id: walk.id }, data: { unitPriceCents: cents, totalCents: cents } });
  else if (cents) await tx.jobLineItem.create({ data: { jobId, name: WALK_NAME, unitPriceCents: cents, totalCents: cents, perVisit: true, sortOrder: 2 } });
  else if (walk) await tx.jobLineItem.delete({ where: { id: walk.id } });
}

/** How many cars the job cleans off each visit (0 = none), at this price a car. */
export async function setCarsLine(tx: Tx, jobId: string, n: number, cents: number) {
  const lines = (await tx.jobLineItem.findMany({ where: { jobId } })).filter((l) => isCars(l.name));
  if (n === carsOn(lines)) return;
  await tx.jobLineItem.deleteMany({ where: { id: { in: lines.map((l) => l.id) } } });
  if (n) await tx.jobLineItem.create({ data: { jobId, name: CARS_NAME, quantity: n, unitPriceCents: cents, totalCents: cents * n, perVisit: true, sortOrder: 3 } });
}

export const openSnowJobs = (businessId: string, propertyId: string) => ({
  businessId, propertyId, closedAt: null, OR: [{ kind: "SNOW_PLAN" as const }, { kind: "ONE_OFF" as const, title: { startsWith: "Snow" } }],
});

export type Pending = { size: DriveSize; extraWalk: boolean; base: number; walk: number; quote?: boolean };

/**
 * Someone confirmed the size: an owner from the satellite view, or (`crew`, with the size that was booked) the crew at the
 * driveway. Returns what happened to each open snow job; null when the crew's came after someone else's check.
 * An owner sets the price book's price for the size. The crew only say what it is: as booked changes no price, smaller only
 * ever lowers it, bigger only ever asks; a price the owner set, and the extra sidewalk, stay.
 */
export async function confirmSize(user: Actor, propertyId: string, size: DriveSize, extraWalk: boolean, crew?: { booked: DriveSize }) {
  const prices = await snowPrices(db, user.businessId);
  const out: ("applied" | "asked" | "quote")[] = [];
  const raced = await db.$transaction(async (tx) => {
    if (crew) {
      const { count } = await tx.property.updateMany({ where: { id: propertyId, businessId: user.businessId, sizeCheckedAt: null }, data: { driveSize: size, sizeCheckedAt: new Date() } });
      if (!count) return true;
      if (size === crew.booked) return false;
    } else await tx.property.update({ where: { id: propertyId, businessId: user.businessId }, data: { driveSize: size, extraWalk, sizeCheckedAt: new Date() } });
    const prop = await tx.property.findUniqueOrThrow({ where: { id: propertyId }, include: { client: true } });
    const jobs = await tx.job.findMany({ where: openSnowJobs(user.businessId, propertyId), include: { lineItems: true } });
    for (const job of jobs) {
      // A one-time shovel already done: its price stands (nobody is asked about work that's over). A free redo or a return isn't new work.
      if (job.kind === "ONE_OFF" && !(await tx.visit.count({ where: { jobId: job.id, isRedo: false, isReturn: false, state: { in: OPEN_VISIT } } }))) { out.push("applied"); continue; }
      if (job.snowBillingMode === "SEASONAL" || (crew && job.snowBillingMode === "PER_EVENT")) { out.push("applied"); continue; } // a flat season price: the size doesn't reprice it; nor do the crew a per-storm one (the price book is per push)
      const now = currentCharge(job.lineItems), priced = snowCharge(prices, job.kind === "SNOW_PLAN", size, extraWalk);
      if (!priced) {
        await tx.job.update({ where: { id: job.id }, data: { sizeHoldAt: new Date(), pendingPrice: { size, extraWalk, base: 0, walk: 0, quote: true } satisfies Pending as unknown as Prisma.InputJsonValue } });
        out.push("quote");
        continue;
      }
      // The extra sidewalk ticked: a line the job has already (added by hand, or at an older price) stays as it is.
      const next = { base: priced.base, walk: crew || (extraWalk && now.walk) ? now.walk : priced.walk };
      const more = next.base + next.walk > now.base + now.walk, bigger = crew && SIZE_ORDER.indexOf(size) > SIZE_ORDER.indexOf(crew.booked);
      if (crew && bigger !== more) { out.push("applied"); continue; } // a price of its own already past what the price book would say
      if (!more) { await applyCharge(tx, job, size as "STANDARD" | "LARGE", next); out.push("applied"); continue; }
      const was = job.sizeHoldAt ? (job.pendingPrice as unknown as Pending | null) : null;
      if (was && !was.quote && was.size === size && was.base === next.base && was.walk === next.walk) { out.push("asked"); continue; } // asked already, and waiting
      await tx.job.update({ where: { id: job.id }, data: { sizeHoldAt: new Date(), pendingPrice: { size, extraWalk, ...next } satisfies Pending as unknown as Prisma.InputJsonValue } });
      const key = `${job.id}:${next.base + next.walk}:${Date.now()}`; // asked again after a correction is a new message
      if (prop.client.email && !prop.client.emailBouncedAt) {
        await enqueue(tx, { businessId: user.businessId, template: "price.change", to: prop.client.email, replyTo: env.helpEmail, priority: 2, props: { jobId: job.id }, dedupeKey: `price-change:${key}`, clientId: prop.clientId, entityType: "Job", entityId: job.id });
      }
      if (prop.client.smsOptIn && prop.client.phone) await enqueueSms(tx, { businessId: user.businessId, template: "sms.price_change", client: prop.client, props: { jobId: job.id }, dedupeKey: `price-change-sms:${key}` });
      await logActivity(tx, { businessId: user.businessId, type: "job.price_change_sent", entityType: "Job", entityId: job.id, actorType: "USER", actorUserId: user.id, clientId: job.clientId, jobId: job.id, data: { size, cents: next.base + next.walk } });
      out.push("asked");
    }
    return false;
  });
  kickOutbox();
  return raced ? null : out;
}

/** The client's answer: from the price-change page, or told to an owner (`by`). */
export async function answerPrice(jobId: string, yes: boolean, by?: Actor, shown?: number) {
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Job" WHERE id = ${jobId} FOR NO KEY UPDATE`; // a yes and a no at once: the second finds it answered
    const job = await tx.job.findUniqueOrThrow({ where: { id: jobId }, include: { client: true, lineItems: true } });
    const p = job.pendingPrice as unknown as Pending | null;
    if (!job.sizeHoldAt || !p || p.quote) return;
    if (yes && shown != null && shown !== p.base + p.walk) return; // the price changed since they were shown it: they see the new one
    const was = await pricedNow(tx, job);
    const extra = addOns(job, await iceMeltPrice(tx, job.businessId)); // in the price they were shown
    if (yes) await applyCharge(tx, job, p.size as "STANDARD" | "LARGE", p);
    else {
      await tx.job.update({ where: { id: job.id }, data: { closedAt: new Date(), sizeHoldAt: null, pendingPrice: Prisma.DbNull } });
      await tx.visit.updateMany({ where: { jobId: job.id, state: { in: ["SCHEDULED", "EN_ROUTE"] } }, data: { state: "CANCELLED" } }); // one under way is being cleared at the price booked
    }
    await logActivity(tx, { businessId: job.businessId, type: yes ? "job.price_accepted" : "job.price_declined", entityType: "Job", entityId: job.id, ...(by ? { actorType: "USER" as const, actorUserId: by.id } : { actorType: "CLIENT" as const, actorClientId: job.clientId }), data: { was, ...(by ? { byPhone: true } : {}) } as unknown as Prisma.InputJsonValue, clientId: job.clientId, jobId: job.id });
    if (!by) for (const to of env.ownerEmails) {
      await enqueue(tx, { businessId: job.businessId, template: "owner.notice", to, priority: 2, dedupeKey: `price-answer:${job.id}:${yes}:${p.base + p.walk}:${to}`, props: {
        title: `${clientName(job.client)} ${yes ? "accepted" : "declined"} the new snow price`,
        body: yes ? `${dollars(p.base + p.walk + extra.cents)} per visit${extra.words ? `, ${extra.words} included` : ""}. Back on the route.` : "The snow job was closed and its scheduled visits cancelled.", path: `/jobs/${job.id}`,
      } });
    }
  });
  kickOutbox();
}

/**
 * The crew are standing at it. Checked by someone already: that stands (sending this again does nothing), and the owners
 * hear when the crew see something bigger. Bigger than booked: the client is asked and the job waits, except the stop the
 * crew are at when they cleared the size that was booked. The owners are told of anything but "as booked".
 */
export async function crewSize(user: Actor, visitId: string, size: DriveSize): Promise<{ held: boolean; checked?: DriveSize }> {
  const v = await db.visit.findFirstOrThrow({ where: { id: visitId, businessId: user.businessId }, include: { property: { include: { client: true } }, job: { select: { kind: true, title: true } } } });
  const p = v.property, booked = p.driveSize ?? "STANDARD";
  if (v.isRedo || v.isReturn || !isSnowVisit(v)) return { held: false };
  const jobs = () => db.job.findMany({ where: openSnowJobs(user.businessId, p.id), include: { lineItems: true } });
  const total = (j: Awaited<ReturnType<typeof jobs>>) => { const c = j[0] ? currentCharge(j[0].lineItems) : { base: 0, walk: 0 }; return c.base + c.walk; };
  const tell = async (title: string, body: string) => {
    for (const to of env.ownerEmails) await enqueue(db, { businessId: user.businessId, template: "owner.notice", to, priority: 2, dedupeKey: `crew-size:${p.id}:${size}:${to}`, props: { title: `${clientName(p.client)}: ${title}`, body, path: "/snow/sizes" } });
    kickOutbox();
  };
  const before = total(await jobs());
  const res = p.sizeCheckedAt ? null : await confirmSize(user, p.id, size, p.extraWalk, { booked });
  if (!res) {
    const checked = (await db.property.findUniqueOrThrow({ where: { id: p.id } })).driveSize ?? "STANDARD";
    if (SIZE_ORDER.indexOf(size) > SIZE_ORDER.indexOf(checked)) await tell(`the crew say ${SIZES[size].short.toLowerCase()}`, `It was already checked as ${SIZES[checked].short}, so nothing has changed and the client wasn’t asked. Check the size again if the crew are right.`);
    return { held: false, checked };
  }
  const held = res.includes("asked") || res.includes("quote");
  if (size !== booked) {
    const reach = [p.client.email && !p.client.emailBouncedAt && "email", p.client.smsOptIn && p.client.phone && "text"].filter(Boolean).join(" and ");
    const after = total(await jobs());
    await tell(`the crew found a ${SIZES[size].short.toLowerCase()} driveway`, `Booked as ${SIZES[booked].short}. ` + (res.includes("quote") ? "It’s held until you send a quote."
      : res.includes("asked") ? (reach ? `The new price went to the client by ${reach} to OK; the job waits for their answer.` : "The client has no email or texts to ask by: call them, then record their answer in Size check.")
      : after < before ? `The price is now ${dollars(after)} (it was ${dollars(before)}). Visits already paid this season are owed the difference as a credit: give it on the client’s page.`
      : "The price stays as it is: the size is saved. If it should cost more, change it on the plan (the client has to agree first)."));
  }
  return { held };
}
