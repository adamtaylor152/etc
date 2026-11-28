"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireOwner } from "@/server/auth";
import { toDbDate } from "@/server/dates";
import { db } from "@/server/db";
import { saveWorkHours } from "@/server/ops/team";

const str = (f: FormData, k: string) => String(f.get(k) ?? "");

export async function hoursSave(f: FormData) {
  const user = await requireOwner();
  const id = str(f, "userId");
  await saveWorkHours(user, id, Array.from({ length: 7 }, (_, d) => ({ on: f.get(`on${d}`) === "on", start: str(f, `s${d}`), end: str(f, `e${d}`) })));
  revalidatePath("/settings/team");
  redirect("/settings/team?saved=1#hours");
}

export async function timeOffAdd(f: FormData) {
  const user = await requireOwner();
  const start = str(f, "start"), end = str(f, "end") || start, who = str(f, "userId") || null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || end < start) redirect(`/settings/team?error=${encodeURIComponent("Pick the first and last day off")}#timeoff`);
  if (who) await db.user.findFirstOrThrow({ where: { id: who, businessId: user.businessId } });
  await db.timeOff.create({ data: { businessId: user.businessId, userId: who, startDate: toDbDate(start), endDate: toDbDate(end), reason: str(f, "reason").slice(0, 80) || null } });
  revalidatePath("/settings/team");
  revalidatePath("/schedule");
  redirect("/settings/team?saved=1#timeoff");
}

export async function timeOffDelete(f: FormData) {
  const user = await requireOwner();
  await db.timeOff.deleteMany({ where: { id: str(f, "id"), businessId: user.businessId } });
  revalidatePath("/settings/team");
  redirect("/settings/team#timeoff");
}
