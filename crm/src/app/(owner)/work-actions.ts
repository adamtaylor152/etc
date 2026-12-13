"use server";
// Jobs, visits, plans and storms. Each action re-checks the session, validates input, and sends the user
// back where they came from (with ?error= on a rule violation).
import { MAX_CARS, MAX_CARS_DONE } from "@/server/billing/charges";
import { fromLocalInput } from "@/server/dates";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import type { SkipReason, VisitState } from "@/generated/prisma/client";
import { requireOwner } from "@/server/auth";
import { sendJobMessage } from "@/server/ops/job-messages";
import { JOB_MESSAGES } from "@/server/email/sms-templates";
import { bookRedo } from "@/server/ops/redo";
import { addReplacedExtras, addReturnVisit, addVisit, deleteVisit, scheduleVisit, setIceMeltBags, setVisitDepth, transitionVisit } from "@/server/ops/visits";
import { createSnowPlan, renewalCandidates, renewalSeason, setJobClosed, setPlanPaused, updatePlan, type PlanBilling } from "@/server/ops/jobs";
import { db } from "@/server/db";
import { enqueue, kickOutbox } from "@/server/email/outbox";
import { env } from "@/server/env";
import { addPush, cancelStorm, finishStorm, setSnowEnded, setStormDepth, startNewStorm, startStorm } from "@/server/ops/storms";
import { TransitionError } from "@/server/status/visit";
import { tiersFromRows } from "@/server/snow/tiers";
import { parsedField, refused, type Refusal } from "@/server/refused";
import { safePath } from "@/server/safe-path";

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const back = (f: FormData) => { const p = str(f, "back"); return safePath(p, "/"); };
const date = z.union([z.literal(""), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)]).transform((s) => s || null);
const cm = z.coerce.number().int().min(0).max(300);
const bags = z.coerce.number().min(0).max(999).transform((b) => Math.round(b * 100) / 100);

async function run(f: FormData, fn: () => Promise<unknown>, done?: string | (() => string | undefined)) {
  try {
    await fn();
  } catch (e) {
    if (e instanceof TransitionError || e instanceof z.ZodError) {
      const msg = e instanceof z.ZodError ? "Check the form and try again" : e.message;
      const to = back(f);
      redirect(`${to}${to.includes("?") ? "&" : "?"}error=${encodeURIComponent(msg)}`);
    }
    throw e;
  }
  revalidatePath("/", "layout");
  const said = typeof done === "function" ? done() : done;
  redirect(said ? `${back(f)}${back(f).includes("?") ? "&" : "?"}done=${said}` : back(f));
}

// ---------- visits ----------
const STATES = ["SCHEDULED", "EN_ROUTE", "IN_PROGRESS", "COMPLETED", "SKIPPED", "CANCELLED"] as const;
const REASONS = ["ALREADY_CLEARED", "BLOCKED_BY_CAR", "NO_ACCESS", "BELOW_TRIGGER", "CLIENT_CANCELLED", "WEATHER", "OTHER"] as const;

/** Job › Client messages: one of the job's emails again, or a text with a link to it. */
export async function jobMessageSend(f: FormData) {
  const user = await requireOwner();
  const via = str(f, "via") === "SMS" ? "SMS" : "EMAIL";
  await run(f, () => sendJobMessage(user, { jobId: str(f, "jobId"), visitId: str(f, "visitId"), kind: z.enum(JOB_MESSAGES).parse(str(f, "kind")), via }), via === "SMS" ? "text" : "email");
}

export async function visitTransition(f: FormData) {
  const user = await requireOwner();
  await run(f, async () => {
    const to = z.enum(STATES).parse(str(f, "to")) as VisitState;
    const num = (k: string) => (str(f, k) === "" ? null : Number(str(f, k)));
    await transitionVisit(user, str(f, "id"), to, {
      skipReason: str(f, "skipReason") ? (z.enum(REASONS).parse(str(f, "skipReason")) as SkipReason) : undefined,
      skipNote: str(f, "skipNote").slice(0, 500),
      depthCm: str(f, "depthCm") ? cm.parse(str(f, "depthCm")) : undefined,
      iceMeltApplied: f.has("iceMeltShown") ? f.get("iceMeltApplied") === "on" : undefined,
      iceMeltBags: str(f, "iceMeltBags") ? bags.parse(str(f, "iceMeltBags")) : undefined,
      carsCleared: str(f, "carsCleared") ? z.coerce.number().int().min(0).max(MAX_CARS_DONE).parse(str(f, "carsCleared")) : undefined,
      lat: num("lat"), lng: num("lng"),
    });
  });
}

/** One more trip on the same storm (the plough came back): included, or billable at the return-visit price. */
export async function visitReturn(f: FormData) {
  const user = await requireOwner();
  await run(f, () => addReturnVisit(user, str(f, "id"), str(f, "billable") === "1"));
}

/** A free redo of a finished visit. Past the client's window it still goes through, once confirmed. */
export async function visitRedo(f: FormData) {
  const user = await requireOwner();
  await run(f, () => bookRedo({ businessId: user.businessId, visitId: str(f, "id"), reason: str(f, "reason"), date: str(f, "date") || null, by: "staff", userId: user.id, confirmLate: f.get("late") === "on" }));
}

/** How much ice melt went down on a finished visit; blank clears it. */
export async function visitIceMeltBags(f: FormData) {
  const user = await requireOwner();
  await run(f, () => setIceMeltBags(user, str(f, "id"), str(f, "bags") ? bags.parse(str(f, "bags")) : null));
}

/** What a one-time shovel this plan visit replaced had on it was done: on this visit's charge (no fields to keep). */
export async function visitAddBooked(f: FormData) {
  const user = await requireOwner();
  await run(f, () => addReplacedExtras(user, str(f, "id")), "booked");
}

/** The owner corrects the depth a done visit was priced on: re-prices that visit, while it isn't on an invoice. */
export async function visitDepth(f: FormData): Promise<Refusal | void> {
  const user = await requireOwner();
  const no = await refused(async () => setVisitDepth(user, str(f, "id"), parsedField(f, "depthCm", cm)));
  if (no) return no;
  revalidatePath("/", "layout");
  redirect(`${back(f)}?done=depth`);
}

export async function visitSchedule(f: FormData) {
  const user = await requireOwner();
  await run(f, () => scheduleVisit(user, str(f, "id"), date.parse(str(f, "date"))));
}

export async function visitAdd(f: FormData) {
  const user = await requireOwner();
  await run(f, () => addVisit(user, str(f, "jobId"), date.parse(str(f, "date"))));
}

export async function visitDelete(f: FormData) {
  const user = await requireOwner();
  await run(f, () => deleteVisit(user, str(f, "id")));
}

// ---------- jobs & plans ----------

// The plan forms are KeepForms: what can't be saved comes back as a message on its field.
const money = z.string().min(1, "Enter a price (0 for none)").pipe(z.coerce.number<string>("The price is from $0 to $100,000").min(0, "The price is from $0 to $100,000").max(100_000, "The price is from $0 to $100,000")).transform((d) => Math.round(d * 100));
const CM = "The trigger is a whole number of cm, from 0 to 300";
const planTerms = (f: FormData) => ({
  triggerCm: str(f, "triggerCm") ? parsedField(f, "triggerCm", z.coerce.number(CM).int(CM).min(0, CM).max(300, CM)) : null,
  pricePerPushCents: parsedField(f, "price", money), iceMelt: f.get("iceMelt") === "on", clearCars: f.has("clearCars") ? Number(str(f, "clearCars") || "0") : undefined, billing: planBilling(f), depthTiers: planTiers(f),
});

/** Billing fields of the plan forms. No "mode" field (the plan's billing is locked) = leave it alone. */
function planBilling(f: FormData): PlanBilling | undefined {
  if (!f.has("mode")) return undefined;
  const mode = parsedField(f, "mode", z.enum(["PER_PUSH", "PER_EVENT", "SEASONAL"], "Pick how it is billed"));
  if (mode !== "SEASONAL") return { mode };
  return {
    mode, seasonalPriceCents: str(f, "seasonPrice") ? parsedField(f, "seasonPrice", money) : null,
    instalments: str(f, "instalments") ? parsedField(f, "instalments", z.coerce.number().int().min(1).max(12)) : 1,
    firstDueOn: parsedField(f, "firstDueOn", date), addonsIncluded: f.get("addonsIncluded") === "on",
  };
}

/** Depth-tier rows of the plan forms; a form without them leaves the plan's tiers alone. */
const planTiers = (f: FormData) => (f.has("tiersShown") ? tiersFromRows(f.getAll("tierCm").map(String), f.getAll("tierAdd").map(String)) : undefined);

export async function planCreate(f: FormData): Promise<Refusal | void> {
  const user = await requireOwner();
  let id = "";
  const no = await refused(async () => {
    if (!str(f, "propertyId")) throw new TransitionError("Add a property for this client first");
    id = (await createSnowPlan(user, { clientId: str(f, "clientId"), propertyId: str(f, "propertyId"), ...planTerms(f) })).id;
  });
  if (no) return no;
  revalidatePath("/", "layout");
  redirect(`/jobs/${id}`);
}

export async function planUpdate(f: FormData): Promise<Refusal | void> {
  const user = await requireOwner();
  const no = await refused(async () => updatePlan(user, str(f, "id"), { ...planTerms(f), extraWalk: f.get("extraWalk") === "on", oneVisitPerStorm: f.get("oneVisitPerStorm") === "on" }));
  if (no) return no;
  revalidatePath("/", "layout");
  redirect(`${back(f)}${back(f).includes("?") ? "&" : "?"}saved=1`);
}

export async function planPause(f: FormData) {
  const user = await requireOwner();
  await run(f, () => setPlanPaused(user, str(f, "id"), str(f, "paused") === "1"));
}

export async function jobClose(f: FormData) {
  const user = await requireOwner();
  let drafts = 0; // a season plan reopened: the instalments it made as drafts, said back so they aren't left unsent
  await run(f, async () => { ({ drafts } = await setJobClosed(user, str(f, "id"), str(f, "closed") === "1", str(f, "reason").slice(0, 300))); }, () => (drafts ? `drafts-${drafts}` : undefined));
}

// ---------- storms ----------
export async function stormCreate(f: FormData) {
  const user = await requireOwner();
  const depth = cm.safeParse(str(f, "forecastCm") || "none");
  if (!depth.success) redirect(`/snow?error=${encodeURIComponent("Enter how much snow, from 0 to 300 cm")}`);
  let id: string;
  try {
    ({ ev: { id } } = await startNewStorm(user, { forecastCm: depth.data, notes: str(f, "notes").slice(0, 1000) }, depth.data, { another: f.get("another") === "on" }));
  } catch (e) {
    if (e instanceof TransitionError) redirect(`/snow?error=${encodeURIComponent(e.message)}`);
    throw e;
  }
  revalidatePath("/", "layout");
  redirect(`/snow/${id}`);
}

export async function stormStart(f: FormData) {
  const user = await requireOwner();
  await run(f, () => startStorm(user, str(f, "id"), cm.parse(str(f, "cm")), { another: f.get("another") === "on" }));
}

export async function stormDepth(f: FormData) {
  const user = await requireOwner();
  await run(f, () => {
    const d = cm.safeParse(str(f, "cm"));
    if (!d.success || !str(f, "cm")) throw new TransitionError("The depth is a whole number of centimetres, from 0 to 300");
    return setStormDepth(user, str(f, "id"), d.data);
  }, "depth");
}

export async function stormPush(f: FormData) {
  const user = await requireOwner();
  await run(f, () => addPush(user, str(f, "id"), { push: Number(str(f, "push")), visits: Number(str(f, "visits")) }), "push");
}

export async function stormFinish(f: FormData) {
  const user = await requireOwner();
  await run(f, () => finishStorm(user, str(f, "id")));
}

export async function stormSnowEnded(f: FormData) {
  const user = await requireOwner();
  const at = str(f, "at");
  await run(f, () => setSnowEnded(user, str(f, "id"), f.get("clear") ? null : at ? fromLocalInput(at) : new Date()));
}

export async function stormCancel(f: FormData) {
  const user = await requireOwner();
  await run(f, () => cancelStorm(user, str(f, "id")));
}

/** Calendar drag & drop (called directly from the client component). */
export async function calendarReschedule(visitId: string, date: string | null) {
  const user = await requireOwner();
  const d = date === null ? null : z.string().regex(/^\d{4}-\d{2}-\d{2}$/).parse(date);
  await scheduleVisit(user, visitId, d);
  revalidatePath("/schedule");
}

// Recurring jobs: see recurring-actions.ts.

export async function sendRenewals() {
  const user = await requireOwner();
  const season = await renewalSeason(user.businessId);
  if (!season) redirect("/snow?error=" + encodeURIComponent("Set up next season in Settings first"));
  const ids = await renewalCandidates(user.businessId, season.id);
  const due = await db.client.findMany({ where: { id: { in: ids }, marketingOptOut: false, emailBouncedAt: null, archivedAt: null, email: { not: "" } } });
  const key = (id: string) => `renewal:${season.id}:${id}`;
  // Once a season each: only the ones not asked yet are sent (and counted).
  const asked = new Set((await db.emailMessage.findMany({ where: { businessId: user.businessId, dedupeKey: { in: due.map((c) => key(c.id)) } }, select: { dedupeKey: true } })).map((m) => m.dedupeKey));
  const clients = due.filter((c) => !asked.has(key(c.id)));
  for (const c of clients) {
    await enqueue(db, {
      businessId: user.businessId, template: "plan.renewal", to: c.email, replyTo: env.helpEmail, priority: 7, props: { clientId: c.id, seasonId: season.id },
      dedupeKey: key(c.id), clientId: c.id,
    });
  }
  kickOutbox();
  redirect(`/snow?renewals=${clients.length}`);
}
