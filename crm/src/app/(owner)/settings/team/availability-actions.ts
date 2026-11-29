"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireOwner } from "@/server/auth";
import { toDbDate, todayLocal } from "@/server/dates";
import { db } from "@/server/db";
import { saveWorkHours } from "@/server/ops/team";
import { refused, type Refusal } from "@/server/refused";
import { safePath } from "@/server/safe-path";

const str = (f: FormData, k: string) => String(f.get(k) ?? "");
const back = (f: FormData) => { const p = safePath(str(f, "back"), "/settings/time-off"); return `${p}${p.includes("?") ? "&" : "?"}saved=1`; };

export async function hoursSave(f: FormData): Promise<Refusal | void> {
  const user = await requireOwner();
  const id = str(f, "userId");
  const no = await refused(() => saveWorkHours(user, id, Array.from({ length: 7 }, (_, d) => ({ on: f.get(`on${d}`) === "on", start: str(f, `s${d}`), end: str(f, `e${d}`) }))));
  if (no) return no;
  revalidatePath("/", "layout");
  redirect(`/settings/team/${encodeURIComponent(id)}?tab=hours&saved=1`);
}

export async function timeOffAdd(f: FormData): Promise<Refusal | void> {
  const user = await requireOwner();
  const start = str(f, "start"), end = str(f, "end") || start, who = str(f, "userId") || null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || end < start) return { error: "Pick the first and last day off, in that order", field: "end" };
  if (end < todayLocal()) return { error: "Those days have already passed", field: "start" };
  if (who) await db.user.findFirstOrThrow({ where: { id: who, businessId: user.businessId } });
  // The same days already there (a save whose answer was lost, sent again): one is enough.
  if (!(await db.timeOff.count({ where: { businessId: user.businessId, userId: who, startDate: toDbDate(start), endDate: toDbDate(end) } }))) await db.timeOff.create({ data: { businessId: user.businessId, userId: who, startDate: toDbDate(start), endDate: toDbDate(end), reason: str(f, "reason").slice(0, 80) || null } });
  revalidatePath("/", "layout");
  redirect(back(f));
}

export async function timeOffDelete(f: FormData) {
  const user = await requireOwner();
  await db.timeOff.deleteMany({ where: { id: str(f, "id"), businessId: user.businessId } });
  revalidatePath("/", "layout");
  redirect(back(f));
}
