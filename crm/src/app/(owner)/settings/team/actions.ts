"use server";
// Team members: who can sign in, as owner or crew, and everything on their own page.
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireOwner } from "@/server/auth";
import { db } from "@/server/db";
import { newCalendarKey } from "@/server/ical";
import { setPersonRings } from "@/server/ops/call-settings";
import { saveTeamMember, updateTeamMember } from "@/server/ops/team";
import { TransitionError } from "@/server/status/visit";

type Result = { error: string } | void;
const str = (f: FormData, k: string) => String(f.get(k) ?? "");
const page = (id: string, tab: string) => `/settings/team/${encodeURIComponent(id)}?tab=${tab}&saved=1`;
async function save(to: (id: string) => string, fn: () => Promise<string>): Promise<Result> {
  let id = "";
  try { id = await fn(); } catch (e) {
    if (e instanceof TransitionError) return { error: e.message };
    throw e;
  }
  revalidatePath("/", "layout");
  redirect(to(id));
}

export async function personAdd(f: FormData): Promise<Result> {
  const user = await requireOwner();
  return save((id) => page(id, "hours"), () => saveTeamMember(user, null, { name: f.get("name"), email: f.get("email"), phone: f.get("phone") || undefined, color: f.get("color") || undefined, role: f.get("role") || undefined, active: true }));
}

export async function personProfile(f: FormData): Promise<Result> {
  const user = await requireOwner();
  const pin = (prefix: string) => ({ formatted: f.get(`${prefix}formatted`), lat: f.get(`${prefix}lat`), lng: f.get(`${prefix}lng`) });
  return save((id) => page(id, "profile"), () => updateTeamMember(user, str(f, "id"), { name: f.get("name"), email: f.get("email"), phone: str(f, "phone"), color: f.get("color") || undefined, cost: f.get("cost") || 0, start: pin("start"), end: pin("end") }));
}

export async function personAccess(f: FormData): Promise<Result> {
  const user = await requireOwner();
  return save((id) => page(id, "access"), () => updateTeamMember(user, str(f, "id"), { role: f.get("role"), active: f.get("active") === "on" }));
}

export async function personRings(f: FormData): Promise<Result> {
  const user = await requireOwner();
  return save((id) => page(id, "phone"), async () => { await setPersonRings(user, str(f, "id"), f.get("rings") === "on"); return str(f, "id"); });
}

/** A lost phone, or someone who left: every device signs in again. Not your own (that is the Sign out button). */
export async function signOutEverywhere(f: FormData) {
  const user = await requireOwner();
  const id = str(f, "id");
  if (id !== user.id) await db.session.deleteMany({ where: { userId: id, businessId: user.businessId } });
  redirect(page(id, "access"));
}

/** New calendar feed link for one person: the old link stops working (a lost phone, someone who left). */
export async function calendarReset(f: FormData) {
  const user = await requireOwner();
  const id = str(f, "userId");
  await db.user.updateMany({ where: { id, businessId: user.businessId }, data: { calendarKey: newCalendarKey() } });
  revalidatePath("/settings/team");
  redirect(page(id, "access"));
}
