"use server";
// Team members: who can sign in, as owner or crew, and everything on their own page.
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireOwner } from "@/server/auth";
import { db } from "@/server/db";
import { newCalendarKey } from "@/server/ical";
import { setPersonRings } from "@/server/ops/call-settings";
import { saveTeamMember, updateTeamMember } from "@/server/ops/team";
import { personName } from "@/server/schedule";
import { OPEN_VISIT, TransitionError } from "@/server/status/visit";
import { refused, type Refusal } from "@/server/refused";

type Result = Refusal | void;
const str = (f: FormData, k: string) => String(f.get(k) ?? "");
const page = (id: string, tab: string) => `/settings/team/${encodeURIComponent(id)}?tab=${tab}&saved=1`;
async function save(to: (id: string) => string, fn: () => Promise<string>): Promise<Result> {
  let id = "";
  const no = await refused(async () => { id = await fn(); });
  if (no) return no;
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
  return save((id) => page(id, "access"), async () => {
    const id = str(f, "id"), active = f.get("active") === "on";
    const who = active || f.get("confirmed") ? null : await db.user.findFirst({ where: { id, businessId: user.businessId, active: true } });
    const ahead = who && id !== user.id ? await db.visit.count({ where: { businessId: user.businessId, state: { in: OPEN_VISIT }, assignees: { some: { userId: id } } } }) : 0;
    if (ahead) throw new TransitionError(`${personName(who!)} still has work booked, so nothing changed`, "active", `${personName(who!)} has ${ahead} visit${ahead === 1 ? "" : "s"} still to do. Anything only theirs will show as unassigned on the Team view until you give it to someone else. Turn off their access?`);
    return updateTeamMember(user, id, { role: f.get("role"), active });
  });
}

export async function personRings(f: FormData): Promise<Result> {
  const user = await requireOwner();
  return save((id) => page(id, "phone"), async () => { await setPersonRings(user, str(f, "id"), f.get("rings") === "on"); return str(f, "id"); });
}

/** A lost phone, or someone who left: every device signs in again. Not your own (that is the Sign out button). */
export async function signOutEverywhere(f: FormData) {
  const user = await requireOwner();
  const id = str(f, "id");
  if (id !== user.id && await db.user.count({ where: { id, businessId: user.businessId } })) await db.$transaction([
    db.session.deleteMany({ where: { userId: id } }), db.pushSubscription.deleteMany({ where: { userId: id } }), db.appPushToken.deleteMany({ where: { userId: id } }), // notifications stop on that device too
  ]);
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
