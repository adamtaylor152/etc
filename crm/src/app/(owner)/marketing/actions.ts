"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireOwner } from "@/server/auth";
import { patchSettings } from "@/server/ops/settings";
import { TransitionError } from "@/server/status/visit";

export async function saveMarketingSettings(f: FormData) {
  const user = await requireOwner();
  const on = (k: string) => f.get(k) === "on", n = (k: string) => String(f.get(k) ?? "").trim() || undefined; // blank number = keep the default
  const patch = {
    reviewRequests: on("reviewRequests"), reviewDelayHours: Number(f.get("reviewDelayHours") || 24),
    referralRewardCents: Math.round(Number(f.get("referralReward") || 0) * 100), referralDiscountCents: Math.round(Number(f.get("referralDiscount") || 0) * 100),
    reviewTrigger: f.get("reviewTrigger") === "every" ? "every" : "first", reviewCapMonths: n("reviewCapMonths"), reviewRatedMonths: n("reviewRatedMonths"),
    reviewFollowUp: on("reviewFollowUp"), reviewFollowUpDays: n("reviewFollowUpDays"),
    missedCallText: on("missedCallText"), missedCallFromHour: n("missedCallFromHour"), missedCallToHour: n("missedCallToHour"),
    skipNotice: on("skipNotice"), skipNoticeReasons: f.getAll("skipNoticeReasons").map(String),
  };
  let bad = Number(patch.missedCallFromHour ?? 8) >= Number(patch.missedCallToHour ?? 20) ? "Missed-call texts: the start hour has to be before the end hour" : "";
  if (!bad) {
    try { await patchSettings(user, patch); } catch (e) { if (!(e instanceof TransitionError)) throw e; bad = "Check the numbers: one of them is out of range"; }
  }
  if (bad) redirect(`/marketing?error=${encodeURIComponent(bad)}`);
  revalidatePath("/marketing");
  redirect("/marketing?saved=1");
}
