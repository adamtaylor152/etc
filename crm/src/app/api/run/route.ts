// Route runner API. GET: my stops for a day (cached on the phone for offline). POST: a visit action, safe to replay
// (the phone queues actions while offline and resends them; repeating one that already happened is a no-op).
import { z } from "zod";
import type { SkipReason, VisitState } from "@/generated/prisma/client";
import { currentUser } from "@/server/auth";
import { MAX_CARS_DONE } from "@/server/billing/charges";
import { crewSize } from "@/server/ops/drive-size";
import { todayLocal } from "@/server/dates";
import { db } from "@/server/db";
import { enqueue, kickOutbox } from "@/server/email/outbox";
import { env } from "@/server/env";
import { clientIp } from "@/server/http";
import { saveAnswers } from "@/server/ops/checklists";
import { saveSignature } from "@/server/ops/signatures";
import { skippedByPerson, addReturnVisit, transitionVisit } from "@/server/ops/visits";
import { startedBy, runStops, visitScope } from "@/server/runner";
import { OPEN_VISIT, TransitionError } from "@/server/status/visit";

export async function GET(req: Request) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const u = new URL(req.url);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(u.searchParams.get("date") ?? "") ? u.searchParams.get("date")! : todayLocal();
  const who = u.searchParams.get("who") === "all" && user.role === "OWNER" ? "all" : user.id;
  return Response.json({ date, stops: await runStops(user.businessId, date, who), at: new Date().toISOString() }, { headers: { "Cache-Control": "no-store" } });
}

const Action = z.object({
  // RETURN isn't a state: it adds a return visit after this (completed) storm stop. Crew choose billable or not, never a price.
  // CHECKLIST and SIGN aren't states either: the stop's checklist answers and the client's signature, taken on the phone
  // (with or without signal) and sent ahead of that stop's Done.
  visitId: z.string().min(1), to: z.enum(["EN_ROUTE", "IN_PROGRESS", "COMPLETED", "SKIPPED", "RETURN", "SIZE", "CHECKLIST", "SIGN"]), billable: z.boolean().nullish(),
  depthCm: z.number().int().min(0).max(200).nullish(), iceMeltApplied: z.boolean().nullish(), iceMeltBags: z.number().min(0).max(999).nullish(), carsCleared: z.number().int().min(0).max(MAX_CARS_DONE).nullish(),
  skipReason: z.enum(["ALREADY_CLEARED", "BLOCKED_BY_CAR", "NO_ACCESS", "BELOW_TRIGGER", "CLIENT_CANCELLED", "WEATHER", "OTHER"]).nullish(),
  skipNote: z.string().max(500).nullish(), lat: z.number().nullish(), lng: z.number().nullish(),
  size: z.enum(["STANDARD", "LARGE", "OVERSIZED"]).nullish(), // with SIZE: the driveway's, as the crew see it
  agoMs: z.number().nullish(), // tapped this long before it was sent
  passed: z.boolean().nullish(), // with EN_ROUTE: the phone has a later step for this stop waiting, so the client isn't told "on my way"
  answers: z.record(z.string().max(40), z.union([z.string().max(1000), z.boolean(), z.number(), z.null()])).nullish(), // with CHECKLIST, by item id
  name: z.string().max(200).nullish(), signature: z.string().max(450_000).nullish(), // with SIGN: who signed, and the drawn PNG as a data URL
});
const ORDER: VisitState[] = ["SCHEDULED", "EN_ROUTE", "IN_PROGRESS", "COMPLETED"];

export async function POST(req: Request) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const a = Action.safeParse(await req.json().catch(() => null));
  if (!a.success) return Response.json({ error: "Bad action" }, { status: 400 });
  const v = await db.visit.findFirst({ where: { id: a.data.visitId, businessId: user.businessId, ...visitScope(user) } });
  if (!v) return Response.json({ error: "Visit not found" }, { status: 404 });
  if (a.data.to === "SIZE") {
    if (!a.data.size) return Response.json({ error: "Pick a size" }, { status: 400 });
    const res = await crewSize(user, v.id, a.data.size);
    // Waiting on the client: off the route until they answer, and to be started from the beginning when it's back.
    const held = res.held && !!(await db.job.findUniqueOrThrow({ where: { id: v.jobId } })).sizeHoldAt; // this stop's own job, not another at the address
    if (held && (v.state === "EN_ROUTE" || v.state === "IN_PROGRESS")) await transitionVisit(user, v.id, "SCHEDULED");
    return Response.json({ ok: true, ...res, held });
  }
  if (a.data.to === "RETURN") {
    try {
      await addReturnVisit(user, v.id, !!a.data.billable, visitScope(user)); // a replay finds the open return visit and adds nothing
    } catch (e) {
      if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
      throw e;
    }
    return Response.json({ ok: true, added: true });
  }
  // Reopened after this was tapped (the answer to the first send may have been lost): what the office did since stands.
  const tapped = new Date(Date.now() - Math.max(0, a.data.agoMs ?? 0));
  if (a.data.to === "CHECKLIST" || a.data.to === "SIGN") {
    // Same rules as the stop page's forms: only while the visit is open, and Done still checks both for itself.
    try {
      if (!OPEN_VISIT.includes(v.state)) throw new TransitionError("it was already finished");
      if (a.data.to === "CHECKLIST") await saveAnswers(user, v.id, a.data.answers ?? {});
      // Sent again (the answer to the first was lost): the signature we have stands. One at a time for a visit, so the
      // same one sent twice at once is still stored once.
      // ponytail: the lock's transaction holds one connection while saveSignature writes on another; the save is quick.
      else await db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`sign:${v.id}`}))`;
        if (await db.signature.count({ where: { businessId: user.businessId, visitId: v.id, kind: "VISIT" } })) return;
        await saveSignature({
          businessId: user.businessId, kind: "VISIT", visitId: v.id, clientId: (await db.job.findUniqueOrThrow({ where: { id: v.jobId }, select: { clientId: true } })).clientId,
          dataUrl: a.data.signature ?? "", signerName: a.data.name ?? "", ip: clientIp(req), userAgent: req.headers.get("user-agent"), inPerson: true, actorUserId: user.id,
          signedAt: new Date(Math.max(tapped.getTime(), Date.now() - 86_400_000)),
        });
      }, { timeout: 20_000 });
    } catch (e) {
      if (e instanceof TransitionError) return Response.json({ error: e.message.replace(/\.$/, "") }, { status: 409 });
      throw e;
    }
    return Response.json({ ok: true });
  }
  const to = a.data.to;
  let undo: { state: "SKIPPED"; skipReason: "BELOW_TRIGGER"; skippedAt: Date } | { state: "CANCELLED" } | null = null;
  if (a.data.agoMs != null && (await db.activityEvent.count({ where: { entityType: "Visit", entityId: v.id, type: "visit.scheduled", at: { gt: tapped } } }))) return Response.json({ error: "the office reopened it after that" }, { status: 409 });
  // Done at a stop taken off since: never thrown away without a word. One skipped only because a depth was lowered was
  // cleared all the same, so it is done; so is one taken off because its plan was paused after the tap (the plan stays
  // paused). One whose job was closed after the tap stays refused (a closed job takes no work), and the owner is told.
  if (to === "COMPLETED" && (v.state === "SKIPPED" || v.state === "CANCELLED")) {
    const byDepth = v.state === "SKIPPED" && v.skipReason === "BELOW_TRIGGER" && !(await skippedByPerson(db, [v.id])).size;
    const since = new Date(Math.max(tapped.getTime(), Date.now() - 86_400_000)); // as a Done's own time: a day back at most
    const off = v.state !== "CANCELLED" ? null : (await db.activityEvent.findMany({ where: { entityType: "Job", entityId: v.jobId, type: { in: ["plan.paused", "job.closed"] }, at: { gt: since } }, orderBy: { at: "desc" }, select: { type: true, data: true } }))
      .find((e) => (e.data as { cancelled?: string[] } | null)?.cancelled?.includes(v.id));
    if (!byDepth && off?.type !== "plan.paused") {
      if (off) {
        const at = await db.property.findUniqueOrThrow({ where: { id: v.propertyId }, select: { formatted: true } });
        for (const owner of env.ownerEmails) await enqueue(db, {
          businessId: user.businessId, template: "owner.notice", to: owner, priority: 2, dedupeKey: `visit:${v.id}:done-before-close:${owner}`,
          props: { title: `${at.formatted.split(",")[0]} was done before its job was closed`, body: "The crew’s phone had no signal, so its Done reached us after the job was closed, and it wasn’t saved. Nothing was billed for it. If the work should be billed, reopen the job and mark the visit done.", path: `/visits/${v.id}` },
        });
        kickOutbox();
      }
      return Response.json({ error: v.state === "SKIPPED" ? "it was skipped" : "it was cancelled" }, { status: 409 });
    }
    await db.visit.updateMany({ where: { id: v.id, state: v.state }, data: { state: "SCHEDULED", skippedAt: null, skipReason: null } });
    undo = byDepth ? { state: "SKIPPED", skipReason: "BELOW_TRIGGER", skippedAt: v.skippedAt ?? new Date() } : { state: "CANCELLED" };
    v.state = "SCHEDULED";
  }
  // Replays and out-of-order sends: already there (or past it) means nothing to do.
  if (v.state === to || v.state === "SKIPPED" || v.state === "CANCELLED" || (ORDER.indexOf(v.state) >= ORDER.indexOf(to) && to !== "SKIPPED")) {
    // Someone else got there first: said, not swallowed.
    const by = v.state === "COMPLETED" && v.completedById && v.completedById !== user.id ? await db.user.findUnique({ where: { id: v.completedById }, select: { name: true, email: true } }) : null;
    const there = v.state === "IN_PROGRESS" ? (await startedBy(user.businessId, [v])).get(v.id) : null;
    const on = there && there !== user.id ? await db.user.findUnique({ where: { id: there }, select: { name: true, email: true } }) : null;
    return Response.json({ ok: true, state: v.state, noop: true, ...(on ? { on: on.name || on.email.split("@")[0] } : {}), ...(by ? { by: by.name || by.email.split("@")[0] } : {}) });
  }
  try {
    await transitionVisit(user, v.id, to, {
      depthCm: a.data.depthCm ?? undefined, iceMeltApplied: a.data.iceMeltApplied ?? undefined, iceMeltBags: a.data.iceMeltBags ?? undefined, carsCleared: a.data.carsCleared ?? undefined,
      skipReason: (a.data.skipReason ?? undefined) as SkipReason | undefined, skipNote: a.data.skipNote ?? undefined, lat: a.data.lat ?? null, lng: a.data.lng ?? null, agoMs: a.data.agoMs, passed: a.data.passed,
    });
  } catch (e) {
    if (undo) await db.visit.updateMany({ where: { id: v.id, state: "SCHEDULED" }, data: undo }); // not done after all: as it was
    if (e instanceof TransitionError) {
      const now = await db.visit.findUnique({ where: { id: v.id }, select: { state: true } });
      if (now?.state === to) return Response.json({ ok: true, state: to, noop: true }); // the same tap sent twice at once: the other got there
      return Response.json({ error: e.message }, { status: 409 });
    }
    throw e;
  }
  return Response.json({ ok: true, state: to });
}
