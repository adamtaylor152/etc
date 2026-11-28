// The phone app's further Settings screens (owners). GET: everything they show. POST: one save, through the same ops as
// the web's Settings pages; the answer is the fresh view, plus the wording fill-ins that would send as nothing.
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { moreSettings } from "@/server/ops/app-settings";
import { archiveField, createField, updateField } from "@/server/ops/fields";
import { saveCommunityOrder } from "@/server/ops/routes";
import { patchSettings, saveAutomations, saveQuickReplies, saveSchedule } from "@/server/ops/settings";
import { resetWording, saveWording, sendWordingTest } from "@/server/ops/wording";
import { TransitionError } from "@/server/status/visit";

export async function GET() {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  return Response.json(await moreSettings(user.businessId), { headers: { "Cache-Control": "no-store" } });
}

const id = z.string().min(1).max(40), text = z.string().max(5000).optional(), key = z.string().min(1).max(60);
const days = z.number().int().min(1).max(60);
const wording = { key, subject: text, intro: text, closing: text, body: text };
const Body = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("numbers"), quoteFollowUpDays: days, quoteFollowUp2Days: days, lateFeeDays: days,
    lateFeeCents: z.number().int().min(0).max(100_000), lateFeeBps: z.number().int().min(0).max(2500), autoPayGraceDays: z.number().int().min(0).max(14),
  }),
  z.object({
    action: z.literal("schedule"), reminderDaysBefore: z.number(), reminderHour: z.number(),
    windows: z.array(z.object({ key: z.string().max(20).optional(), label: z.string().max(40), from: z.string().max(5), to: z.string().max(5) })).max(6),
  }),
  z.object({ action: z.literal("stopTime"), serviceMinutes: z.number() }),
  z.object({ action: z.literal("communityOrder"), codes: z.array(z.string().min(1).max(10)).max(500) }),
  z.object({ action: z.literal("fieldCreate"), name: z.string().max(200), appliesTo: z.string(), type: z.string(), options: text, showCrew: z.boolean() }),
  z.object({ action: z.literal("fieldUpdate"), id, name: z.string().max(200), options: text, showCrew: z.boolean() }),
  z.object({ action: z.literal("fieldArchive"), id, archive: z.boolean() }),
  z.object({ action: z.literal("replies"), replies: z.array(z.string().max(300)).max(8) }),
  z.object({ action: z.literal("wording"), ...wording }),
  z.object({ action: z.literal("wordingTest"), ...wording }),
  z.object({ action: z.literal("wordingReset"), key }),
]);

export async function POST(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const p = Body.safeParse(await req.json().catch(() => null));
  if (!p.success) return Response.json({ error: "Check the numbers and try again" }, { status: 400 });
  const b = p.data;
  let unknown: string[] = [];
  try {
    switch (b.action) {
      case "numbers":
        await saveAutomations(user, {
          toggles: {}, days: { quoteFollowUpDays: String(b.quoteFollowUpDays), quoteFollowUp2Days: String(b.quoteFollowUp2Days), lateFeeDays: String(b.lateFeeDays) },
          lateFee: { lateFeeCents: b.lateFeeCents, lateFeeBps: b.lateFeeBps }, autoPayGraceDays: b.autoPayGraceDays,
        });
        break;
      case "schedule": await saveSchedule(user, b); break;
      case "stopTime": await patchSettings(user, { serviceMinutes: b.serviceMinutes }); break;
      case "communityOrder": await saveCommunityOrder(user, b.codes); break;
      case "fieldCreate": await createField(user, b); break;
      case "fieldUpdate": await updateField(user, b.id, b); break;
      case "fieldArchive": await archiveField(user, b.id, b.archive); break;
      case "replies": await saveQuickReplies(user, b.replies); break;
      case "wording": unknown = await saveWording(user, b.key, b); break;
      case "wordingTest": await sendWordingTest(user, b.key, b); break;
      case "wordingReset": await resetWording(user, b.key); break;
    }
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
  revalidatePath("/", "layout");
  return Response.json({ ...(await moreSettings(user.businessId)), unknown });
}
