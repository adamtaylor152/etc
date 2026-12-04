// Booking -> CRM records, in one transaction. Emails are enqueued in the same transaction and sent after
// commit, keeping the Python site's rule: a mail outage never loses a booking.
import type { ClientSource, PaymentMethod, Prisma } from "@/generated/prisma/client";
import { communityFor } from "../communities";
import { dateOnly, prettyDate, todayLocal, toDbDate } from "../dates";
import { db, type Tx } from "../db";
import { env } from "../env";
import { enqueue, kickOutbox } from "../email/outbox";
import { limited } from "../http";
import { logActivity, nextNumber } from "../records";
import { mintToken } from "../tokens";
import { BASE_NAME, carsPrice, snowCharge, snowPrices, sizeFromLabel, WALK_NAME } from "../ops/drive-size";
import { bookAssessment, claimSlot, slotText } from "./slots";
import { money } from "../money";
import { carsOn, CARS_NAME } from "../billing/charges";
import { autoInsert } from "../ops/auto-insert";
import { stillCleared, supersede } from "../ops/storms";
import { carsAddOn, OTHER, priceLabels, SEED_PRICES, serviceLines, tomorrowText, waitText, whenText, type Booking, type EstimatePrices } from "./validate";

export type BookingMeta = {
  businessId: string; source: ClientSource; ip?: string; userAgent?: string; raw?: unknown;
  legacyBookingId?: number; createdAt?: Date; sendEmails?: boolean; number?: number; when?: string;
  /** Client hub: the signed-in client (never matched by email) and, when they picked one, their property. */
  clientId?: string; propertyId?: string;
  /** Where a brand-new client came from (booking link's utm_source). Never changes an existing client. */
  leadSource?: string | null;
  /** Booked with a warning that the address may be outside our area: someone calls them first, so it isn't put on a route by itself. */
  outOfArea?: boolean;
};

const PAYMENT: Record<string, PaymentMethod> = { Cash: "CASH", "e-Transfer": "ETRANSFER" };
export const normalizeAddress = (s: string) => s.toLowerCase().replace(/[.,#]/g, " ").split(/\s+/).filter(Boolean).join(" ");

async function price(tx: Tx | typeof db, businessId: string, key: string, fallback: number) {
  const s = await tx.service.findUnique({ where: { businessId_key: { businessId, key } } });
  return s?.unitPriceCents ?? fallback;
}

/** The price book's prices for a booking estimate: the same rows the shovelling job is made from below. */
export async function bookingPrices(tx: Tx | typeof db, businessId: string): Promise<EstimatePrices> {
  const [snow, iceMelt, cars] = await Promise.all([snowPrices(tx, businessId), price(tx, businessId, "ice_melt", SEED_PRICES.iceMelt), carsPrice(tx, businessId)]);
  return { ...snow, iceMelt, cars };
}

/**
 * What the confirmation to the address typed into the public form may repeat. Anyone can type any address there, so
 * it must not carry their words to a stranger's inbox from our domain: the first name (short), the address as a
 * place, the services, time and estimate. Access notes and free-text notes go to the owners only. Pure, unit-tested.
 */
export function confirmationEcho<P extends { name: string; address: string; access: string; notes: string }>(p: P): P {
  return { ...p, name: p.name.split(" ")[0].slice(0, 30), address: p.address.slice(0, 120), access: "", notes: "" };
}
/** Booking confirmations to one address: at most this many a day, so the form can't be used to mail someone over and over. */
export const CONFIRMATIONS_PER_DAY = 3;

/** The season covering a date; creates "Winter YYYY–YY" (Oct 1 – Apr 30) if none exists yet. */
export async function seasonFor(tx: Tx, businessId: string, day: string) {
  const d = toDbDate(day);
  const found = await tx.season.findFirst({ where: { businessId, startsOn: { lte: d }, endsOn: { gte: d } }, orderBy: { startsOn: "desc" } }); // overlapping seasons: the latest one
  if (found) return found;
  const y = Number(day.slice(0, 4));
  const startY = Number(day.slice(5, 7)) >= 7 ? y : y - 1;
  return tx.season.create({
    data: { businessId, name: `Winter ${startY}–${String(startY + 1).slice(2)}`, startsOn: toDbDate(`${startY}-10-01`), endsOn: toDbDate(`${startY + 1}-04-30`) },
  });
}

/** The same booking sent again inside this long is the first one sent twice, not a second booking. */
const RESEND_MS = 10 * 60_000;
/** The booking's emails wait this long at most for the route to be looked at (createBooking lets them go as soon as it has been). */
const ROUTE_CHECK_MS = 2 * 60_000;
/** How long a resend waits for the first booking's route check before it answers anyway. */
const ROUTE_CHECK_WAIT_MS = 20_000;

export async function createBooking(b: Booking, meta: BookingMeta) {
  const { businessId } = meta;
  const community = await communityFor(b.lat, b.lng);
  const today = todayLocal(meta.createdAt);

  let booked: string | null = null; // a job made here: new work, which may belong on a route that's out now
  const result = await db.$transaction(async (tx) => {
    // 1. Client: match on email. Never overwrite an existing name from a public form.
    const email = b.email.toLowerCase();
    // One booking at a time for a client, so the same one sent twice at once is seen below (and a new client is made once).
    const guarded = meta.source !== "IMPORT" && (meta.clientId ?? email);
    if (guarded) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`booking:${businessId}:${guarded}`}))`;
    let client = meta.clientId
      ? await tx.client.findFirstOrThrow({ where: { id: meta.clientId, businessId } })
      : email ? await tx.client.findFirst({ where: { businessId, email }, orderBy: { createdAt: "asc" } }) : null; // no email (by phone) is not a match on everyone without one
    const [first, ...rest] = b.name.split(" ");
    const clientCreated = !client;
    // Knowing an email is not being that client: a public booking that lands on an existing client still makes its
    // request (and shovelling job), but changes nothing we already hold about them or their property.
    const byEmailOnly = !clientCreated && !meta.clientId && meta.source !== "IMPORT";
    const signedIn = !!meta.clientId && meta.source === "CLIENT_HUB"; // their own page, opened with their link
    if (!client) {
      client = await tx.client.create({
        data: {
          businessId, firstName: first, lastName: rest.join(" "), email, phone: b.phone || null,
          preferredPayment: PAYMENT[b.payment], source: meta.source, leadSource: meta.leadSource || null, tags: meta.source === "IMPORT" ? ["imported"] : [],
          createdAt: meta.createdAt,
        },
      });
    } else if (!client.phone && b.phone && !byEmailOnly) {
      client = await tx.client.update({ where: { id: client.id }, data: { phone: b.phone } });
    }

    // 2. Property: this client's address, matched by placeId or normalized text.
    const normalized = normalizeAddress(b.address);
    let property = meta.propertyId
      ? await tx.property.findFirstOrThrow({ where: { id: meta.propertyId, businessId, clientId: client.id } })
      : await tx.property.findFirst({ where: { businessId, clientId: client.id, OR: [{ normalized }, ...(b.placeId ? [{ placeId: b.placeId }] : [])] } });
    if (!property) {
      const isFirst = (await tx.property.count({ where: { clientId: client.id } })) === 0;
      property = await tx.property.create({
        data: {
          businessId, clientId: client.id, formatted: b.address, normalized, placeId: b.placeId || null,
          postalCode: b.postalCode || null, lat: b.lat, lng: b.lng, geocodeSource: b.lat == null ? "NONE" : meta.source === "PHONE" ? "GOOGLE_GEOCODING" : "PLACES_AUTOCOMPLETE",
          communityCode: community, accessNotes: b.access || null, isDefault: isFirst,
          ...(b.size ? { driveSize: sizeFromLabel(b.size), extraWalk: b.extraWalk } : {}),
        },
      });
    } else if (!byEmailOnly && ((b.access && b.access !== property.accessNotes) || (b.size && !property.sizeCheckedAt))) {
      // A size someone already checked on the satellite view beats what the form says.
      property = await tx.property.update({ where: { id: property.id }, data: {
        ...(b.access ? { accessNotes: b.access } : {}), ...(b.size && !property.sizeCheckedAt ? { driveSize: sizeFromLabel(b.size), extraWalk: b.extraWalk } : {}),
      } });
    }

    // 3. Request: always, with the raw payload and the exact estimate string the customer saw.
    // Oversized driveways (acreage, lanes, commercial) are quoted like any other job.
    const size = property.driveSize ?? sizeFromLabel(b.size);
    const shovelPicked = b.services.includes("Snow shovelling");
    const shovel = shovelPicked && size !== "OVERSIZED";
    const quoted = b.services.filter((s) => s !== "Snow shovelling" || !shovel);
    const snowPlan = !shovelPicked ? null : b.plan === "Every snowfall" ? "EVERY_SNOWFALL" as const : "ONE_TIME" as const;
    // The same booking again within a few minutes (a double tap, or a retry when the answer to the first was lost): the
    // first one stands, and is what they are told about. No second request, job, visit or email. The same in every word:
    // someone else typing a client's email into the public form with other notes is still a request of its own.
    // Sent again with another phone number or way to pay, it is still that booking, with a correction: the first one is
    // corrected, not booked a second time. One whose job was closed since is a new booking.
    // ponytail: a booking by phone with no email and no client isn't checked (nothing to match it on).
    const sentPhone = (meta.raw as { phone?: unknown } | null | undefined)?.phone; // the phone as the form sent it (the request keeps no column for it)
    const twin = !guarded || clientCreated ? null : await tx.request.findFirst({
      where: { businessId, clientId: client.id, propertyId: property.id, source: meta.source, services: { equals: b.services }, snowPlan, iceMelt: b.icemelt, notes: b.notes || null, accessNotes: b.access || null, estimateText: b.estimate, clearCars: b.clearCars, preferredDate: b.date ? toDbDate(b.date) : null, createdAt: { gt: new Date(Date.now() - RESEND_MS) } },
      orderBy: { createdAt: "desc" }, select: { id: true, number: true, preferredPayment: true, rawPayload: true },
    });
    const made = twin && await tx.activityEvent.findFirst({ where: { entityType: "Request", entityId: twin.id, type: "booking.received" }, select: { jobId: true } });
    const gone = !!made?.jobId && !!(await tx.job.findUnique({ where: { id: made.jobId }, select: { closedAt: true } }))?.closedAt;
    if (twin && !gone) {
      const was = twin.rawPayload as { phone?: unknown } | null, pay = PAYMENT[b.payment];
      const changes = [
        ...(typeof sentPhone === "string" && typeof was?.phone === "string" && was.phone !== sentPhone ? [{ field: "Phone", from: was.phone, to: sentPhone }] : []),
        ...(pay !== twin.preferredPayment ? [{ field: "Payment", from: twin.preferredPayment ?? "", to: pay ?? "" }] : []),
      ];
      if (changes.length) {
        await tx.request.update({ where: { id: twin.id }, data: { preferredPayment: pay, ...(was && typeof was === "object" && typeof sentPhone === "string" ? { rawPayload: { ...was, phone: sentPhone } as Prisma.InputJsonValue } : {}) } });
        // The client's own record too, only when they are signed in. Anyone can send a client's email, address and
        // service to the public form again: that corrects this request (and the owner hears), never the client.
        const own = signedIn;
        if (own) await tx.client.update({ where: { id: client.id }, data: { preferredPayment: pay, ...(changes[0].field === "Phone" && b.phone ? { phone: b.phone } : {}) } });
        await logActivity(tx, { businessId, type: "booking.corrected", entityType: "Request", entityId: twin.id, actorType: "CLIENT", actorClientId: client.id, clientId: client.id, jobId: made?.jobId ?? undefined, data: { changes } });
        // The owners' email about it went with what was sent first.
        if (meta.sendEmails !== false) for (const to of env.ownerEmails) await enqueue(tx, {
          businessId, template: "owner.notice", to, priority: 2, dedupeKey: `request:${twin.id}:corrected:${changes.map((c) => c.to).join(":")}:${to}`,
          props: { title: `Booking #${twin.number}: ${b.name} sent a correction`, body: `${changes.map((c) => `${c.field}: ${c.to} (was ${c.from || "none"})`).join(". ")}. The booking itself is unchanged.${own ? "" : " Their client record was left as it was: they weren’t signed in."}`, path: `/requests/${twin.id}` },
        });
      }
      // The answer is the confirmation again. A photo-upload link only for someone signed in: the first answer gave it to
      // the browser that booked, and this one may be another.
      const again = signedIn && quoted.length && meta.sendEmails !== false ? await mintToken(tx, businessId, "PHOTO_UPLOAD", { requestId: twin.id }) : null;
      return { requestId: twin.id, number: twin.number, clientId: client.id, clientCreated, jobId: made?.jobId ?? null, replaced: 0, uploadUrl: again ? `${env.appUrl}/u/${again}` : null, twin: true };
    }
    const number = meta.number ?? (await nextNumber(tx, businessId, "REQUEST"));
    const request = await tx.request.create({
      data: {
        businessId, number, clientId: client.id, propertyId: property.id, source: meta.source,
        title: b.services.join(", "), services: b.services,
        snowPlan,
        iceMelt: b.icemelt, clearCars: b.clearCars, preferredDate: b.date ? toDbDate(b.date) : null, preferredPayment: PAYMENT[b.payment],
        notes: b.notes || null, accessNotes: b.access || null, estimateText: b.estimate,
        rawPayload: (meta.raw ?? null) as Prisma.InputJsonValue, ip: meta.ip, userAgent: meta.userAgent?.slice(0, 300),
        legacyBookingId: meta.legacyBookingId, createdAt: meta.createdAt,
      },
    });

    // 4. Shovelling has a fixed price, so it becomes a job straight away. Everything else waits for a quote.
    let jobId: string | null = null;
    let replaced = 0; // one-time shovels the new plan took the place of
    if (shovel) {
      const iceMelt = await price(tx, businessId, "ice_melt", 500);
      const prices = await snowPrices(tx, businessId);
      const sz = size as "STANDARD" | "LARGE";
      const walkLine = (perVisit: boolean) => (property.extraWalk ? [{ name: WALK_NAME, unitPriceCents: prices.walk, totalCents: prices.walk, perVisit, sortOrder: 2 }] : []);
      const cars = b.clearCars ? await carsPrice(tx, businessId) : null;
      const carsLine = cars != null ? [{ name: CARS_NAME, quantity: b.clearCars, unitPriceCents: cars, totalCents: cars * b.clearCars, perVisit: true, sortOrder: 3 }] : [];
      if (b.plan === "Every snowfall") {
        const season = await seasonFor(tx, businessId, b.date || today);
        const push = snowCharge(prices, true, sz, false)!.base;
        const open = await tx.job.findFirst({ where: { businessId, propertyId: property.id, seasonId: season.id, kind: "SNOW_PLAN", closedAt: null }, include: { lineItems: true } });
        const job = open ?? await tx.job.create({
          data: {
            businessId, number: await nextNumber(tx, businessId, "JOB"), clientId: client.id, propertyId: property.id,
            requestId: request.id, seasonId: season.id, kind: "SNOW_PLAN", title: "Every snowfall",
            instructions: b.access || null, billingType: "PER_VISIT", invoiceSchedule: "PER_SNOW_EVENT",
            snowBillingMode: "PER_PUSH", triggerCm: season.defaultTriggerCm,
            pricePerPushCents: push, iceMelt: b.icemelt,
            lineItems: { create: [
              { name: BASE_NAME.plan[sz], unitPriceCents: push, totalCents: push, perVisit: true },
              ...(b.icemelt ? [{ name: "Ice melt", unitPriceCents: iceMelt, totalCents: iceMelt, perVisit: true, sortOrder: 1 }] : []),
              ...walkLine(true), ...carsLine,
            ] },
          },
        });
        jobId = job.id;
        if (!open) booked = job.id;
        // The plan covers the next snowfall there: a one-time shovel still waiting for it would be a second visit and a second charge.
        // One booked for a day of its own stays. Closed the way the office closes a job, so reopening brings the visit back.
        replaced = await supersede(tx, businessId, { clientId: client.id, propertyId: property.id }, () => ({ jobId: job.id }), client.id);
        // They already have this plan: booking again doesn't change it, so the owner hears what was asked for on top.
        const asked = open ? [b.icemelt && !open.iceMelt && "ice melt", b.clearCars > carsOn(open.lineItems) && carsAddOn(b.clearCars)].filter(Boolean) : [];
        if (asked.length && meta.sendEmails !== false) for (const to of env.ownerEmails) await enqueue(tx, {
          businessId, template: "owner.notice", to, priority: 2, dedupeKey: `request:${request.id}:plan-addons:${to}`,
          props: { title: `${b.name} booked a plan they already have`, body: `They asked for ${asked.join(" and ")}, which their plan doesn't have. Nothing was changed: add it on the plan if they want it.`, path: `/jobs/${job.id}` },
        });
      } else {
        const base = snowCharge(prices, false, sz, false)!.base;
        const job = await tx.job.create({
          data: {
            businessId, number: await nextNumber(tx, businessId, "JOB"), clientId: client.id, propertyId: property.id,
            requestId: request.id, kind: "ONE_OFF", title: "Snow shovelling", instructions: b.access || null,
            billingType: "PER_VISIT", invoiceSchedule: "AFTER_EACH_VISIT",
            lineItems: { create: [
              { name: BASE_NAME.once[sz], unitPriceCents: base, totalCents: base },
              ...(b.icemelt ? [{ name: "Ice melt", unitPriceCents: iceMelt, totalCents: iceMelt, sortOrder: 1 }] : []),
              ...walkLine(true), ...carsLine,
            ] },
            visits: { create: [{
              businessId, propertyId: property.id, scheduledDate: b.date ? toDbDate(b.date) : null, anytime: true,
              source: "BOOKING", iceMeltApplied: b.icemelt || null,
            }] },
          },
        });
        jobId = booked = job.id;
      }
      if (!quoted.length) await tx.request.update({ where: { id: request.id }, data: { status: "CONVERTED", convertedAt: meta.createdAt ?? new Date() } });
    }

    await logActivity(tx, {
      businessId, type: meta.source === "IMPORT" ? "booking.imported" : "booking.received", entityType: "Request", entityId: request.id,
      clientId: client.id, jobId: jobId ?? undefined, data: { estimate: b.estimate, services: b.services },
      ...(meta.source === "IMPORT" ? {} : { actorType: "CLIENT" as const, actorClientId: client.id }),
    });

    // 5. Emails (not for imports).
    if (meta.sendEmails !== false) {
      const props = {
        number, name: b.name, email: b.email, phone: b.phone, address: b.address, access: b.access, notes: b.notes,
        plan: b.plan, payment: b.payment, services: b.services, serviceLines: serviceLines(b), when: meta.when ?? whenText(b),
        estimate: b.estimate, site: env.siteUrl, phone_: env.phone, helpEmail: env.helpEmail, etransferEmail: env.etransferEmail,
      };
      const badge = shovel ? (b.plan === "Every snowfall" ? "Every snowfall" : "One-time") + (size === "LARGE" ? " · large" : "") : "Quote job";
      const owners = env.ownerEmails;
      const cc = env.ownerCc.filter((e) => !owners.includes(e.toLowerCase()));
      // New work is looked at against today's route below, and that can change when it is for. Neither email goes before it has been.
      const sendAfter = booked && !meta.outOfArea ? new Date(Date.now() + ROUTE_CHECK_MS) : undefined;
      for (const to of [...owners, ...cc]) {
        await enqueue(tx, {
          businessId, template: "owner.new_booking", to, replyTo: b.email || undefined, priority: 2, props: { requestId: request.id, badge, booking: props },
          dedupeKey: `request:${request.id}:owner:${to}`, clientId: client.id, entityType: "Request", entityId: request.id, sendAfter,
        });
      }
      // From the public form the address is unproven: repeat little, and not too often (the owners still get every booking).
      // Counted in this transaction: a booking that rolls back uses up none of the address's allowance.
      const open = !meta.clientId && meta.source !== "IMPORT";
      if (!open || !(await limited(`booking-confirm:${email}`, CONFIRMATIONS_PER_DAY, 86_400_000, Date.now(), tx))) await enqueue(tx, {
        businessId, template: "booking.confirmation", to: b.email, replyTo: env.helpEmail, priority: 2,
        props: { ...(open ? confirmationEcho(props) : props), requestId: request.id, wantsPhotos: quoted.length > 0 },
        dedupeKey: `request:${request.id}:confirmation`, clientId: client.id, entityType: "Request", entityId: request.id, sendAfter,
      });
    }
    // A link for the "send us photos" step on book.html's done screen.
    const uploadToken = quoted.length && meta.sendEmails !== false ? await mintToken(tx, businessId, "PHOTO_UPLOAD", { requestId: request.id }) : null;
    return { requestId: request.id, number, clientId: client.id, clientCreated, jobId, replaced, uploadUrl: uploadToken ? `${env.appUrl}/u/${uploadToken}` : null, twin: false };
  });
  // The same booking sent again: the first one stands, and may still be having its route looked at. Its emails are that
  // one's to let go (they may yet be changed to say tomorrow), and this answer says the day its visit has once they are:
  // held emails mean the first one's route check is still running. ponytail: polled, and not past ROUTE_CHECK_WAIT_MS.
  if (result.twin) {
    const held = { businessId, entityType: "Request", entityId: result.requestId, template: { in: ["booking.confirmation", "owner.new_booking"] }, status: "QUEUED" as const };
    for (const end = Date.now() + ROUTE_CHECK_WAIT_MS; Date.now() < end && await db.emailMessage.count({ where: { ...held, nextAttemptAt: { gt: new Date() } } });) await new Promise((r) => setTimeout(r, 200));
    const v = result.jobId ? await db.visit.findFirst({ where: { jobId: result.jobId, state: "SCHEDULED", isRedo: false, isReturn: false, scheduledDate: { gt: toDbDate(today) } }, orderBy: { createdAt: "desc" }, select: { id: true, scheduledDate: true } }) : null;
    const behind = v && await db.activityEvent.count({ where: { entityType: "Visit", entityId: v.id, type: "visit.behind_crew" } });
    return { ...result, tomorrow: behind ? dateOnly(v.scheduledDate) : null, waits: false };
  }

  // The public form, the client hub and the phone assistant all book through here. The emails written before the route was
  // looked at are still waiting (sendAfter, above): `say` puts the new day in them, and only then are they let go.
  const mails = { businessId, entityType: "Request", entityId: result.requestId, template: { in: ["booking.confirmation", "owner.new_booking"] }, status: "QUEUED" as const };
  const say = async (tx: Tx | typeof db, when: string) => {
    for (const m of await tx.emailMessage.findMany({ where: mails })) {
      const p = m.props as { when?: string; booking?: { when?: string } };
      await tx.emailMessage.updateMany({ where: { id: m.id, status: "QUEUED" }, data: { props: (p.booking ? { ...p, booking: { ...p.booking, when } } : { ...p, when }) as Prisma.InputJsonValue } });
    }
  };
  const routed = booked && meta.source !== "IMPORT" && !meta.outOfArea ? booked : null;
  // The client's booking: behind the crew is tomorrow, said in the same transaction that moves the visit.
  const tomorrow = routed ? await autoInsert(businessId, routed, undefined, (tx, day) => say(tx, tomorrowText(b, prettyDate(day)))) : null;
  // A one-time shovel "as soon as possible" where their plan's stop was already done this round: nobody is coming for this
  // snowfall, so they are told it waits for the next, and the owner is asked whether to go back (a return visit, terms 7.4).
  const cleared = routed && !tomorrow && b.plan !== "Every snowfall" && !b.date ? await stillCleared(businessId, routed).catch((e) => (console.error("stillCleared", e), null)) : null;
  if (cleared) {
    await say(db, waitText(env.phone));
    const title = `Booking #${result.number}: ${b.address.split(",")[0]} was already cleared this snowfall`;
    const body = `${b.name} booked a one-time shovel after their every-snowfall plan’s visit was done for this round, so it waits for the next snowfall. They were told that, and to call if they want us back sooner. If they should get a visit now, add a return visit to the done one.`;
    await db.task.create({ data: { businessId, title, date: toDbDate(todayLocal()), clientId: result.clientId, instructions: body } });
    if (meta.sendEmails !== false) for (const to of env.ownerEmails) await enqueue(db, { businessId, template: "owner.notice", to, priority: 2, dedupeKey: `request:${result.requestId}:cleared:${to}`, props: { title, body, path: `/visits/${cleared.id}` } });
  }
  await db.emailMessage.updateMany({ where: { ...mails, nextAttemptAt: { gt: new Date() } }, data: { nextAttemptAt: new Date() } });
  if (meta.sendEmails !== false) kickOutbox();
  return { ...result, tomorrow, waits: !!cleared };
}

/** What /book and the client hub offer: the active + bookable price book, one row per booking label, plus the catch-all. */
export async function bookingMenu(businessId: string) {
  const [services, prices] = await Promise.all([db.service.findMany({ where: { businessId, active: true, bookable: true }, orderBy: { sortOrder: "asc" } }), bookingPrices(db, businessId)]);
  // Several price-book rows can share one label (e.g. the snow variants); the first in price-book order wins.
  const byLabel = new Map<string, (typeof services)[number]>();
  for (const s of services) if (!byLabel.has(s.bookingLabel || s.name)) byLabel.set(s.bookingLabel || s.name, s);
  const list = [...byLabel].map(([label, s]) => ({
    label, description: s.description, price: label === "Snow shovelling" ? priceLabels(prices, false).from : s.unitPriceCents != null ? money(s.unitPriceCents) : null,
  }));
  if (!byLabel.has(OTHER)) list.push({ label: OTHER, description: null, price: null }); // the API always takes the catch-all
  return { services, list, prices }; // prices: for the form's "+$10"-style words (priceLabels), same as the estimate
}

/** A validated booking plus the assessment time they picked, if any: what the public form and the client hub both do.
 *  Returns null when that time has just been taken (nothing is saved). */
export async function placeBooking(b: Booking, pickedSlot: unknown, meta: BookingMeta) {
  // A picked time books the on-site assessment for quote services (snow shovelling is "anytime" and needs none).
  const quoted = b.services.some((s) => s !== "Snow shovelling");
  const slot = quoted && pickedSlot ? await claimSlot(meta.businessId, pickedSlot) : null;
  if (quoted && pickedSlot && !slot) return null;
  const res = await createBooking(b, { ...meta, when: slot ? `Assessment visit ${slotText(slot)}` : undefined });
  if (slot) await bookAssessment(meta.businessId, res.requestId, slot).catch((e) => console.error("assessment", e)); // booking is saved either way
  return { ...res, slot };
}

/** What happens next, for the screen shown after booking (the public form and the client hub): shovelling at a fixed
 *  price is booked (it has a job); anything else gets a look and a price first. */
export function nextSteps(b: Pick<Booking, "plan" | "date" | "services">, res: NonNullable<Awaited<ReturnType<typeof placeBooking>>>, email: string) {
  return [
    !res.jobId ? "" : res.tomorrow ? `${b.plan === "Every snowfall" ? "You’re on the snow route. Your first visit is" : "Shovelling is booked for"} tomorrow (${prettyDate(res.tomorrow)}): the crew has already been through your area today.`
      : res.waits ? `Shovelling is booked for ${waitText(env.phone)}.`
      : b.plan === "Every snowfall" ? "You’re on the snow route: we’ll clear it after every snowfall." : `Shovelling is booked${b.date ? ` for ${prettyDate(b.date)}` : ": we’ll be there as soon as we can"}.`,
    res.jobId && b.services.length === 1 ? "" : res.slot ? `We’ll come take a look ${slotText(res.slot)} and give you a price.` : "Silas will look it over and send you a price.",
    email.trim() && `A confirmation is on its way to ${email.trim()}.`,
  ].filter(Boolean).join(" ");
}
