"use server";
// Team members: who can sign in, as owner or crew, their schedule colour, and their hourly cost (job profit).
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireOwner } from "@/server/auth";
import { db } from "@/server/db";
import { newCalendarKey } from "@/server/ical";
import { saveTeamMember } from "@/server/ops/team";
import { TransitionError } from "@/server/status/visit";

/** New calendar feed link for one person: the old link stops working (a lost phone, someone who left). */
export async function calendarReset(f: FormData) {
  const user = await requireOwner();
  await db.user.updateMany({ where: { id: String(f.get("userId") ?? ""), businessId: user.businessId }, data: { calendarKey: newCalendarKey() } });
  revalidatePath("/settings/team");
  redirect("/settings/team?saved=1#hours");
}

export async function teamSave(f: FormData) {
  const user = await requireOwner();
  const id = String(f.get("id") ?? "");
  const pin = (prefix: string) => ({ formatted: f.get(`${prefix}formatted`), lat: f.get(`${prefix}lat`), lng: f.get(`${prefix}lng`) });
  try {
    await saveTeamMember(user, id || null, {
      name: f.get("name"), email: f.get("email"), phone: f.get("phone") || undefined, color: f.get("color") || undefined, cost: f.get("cost") || 0, role: f.get("role") || undefined,
      active: f.get("active") === "on", start: pin("start"), end: pin("end"),
    });
  } catch (e) {
    if (e instanceof TransitionError) redirect(`/settings/team?error=${encodeURIComponent(e.message)}`);
    throw e;
  }
  revalidatePath("/", "layout");
  redirect("/settings/team?saved=1");
}
