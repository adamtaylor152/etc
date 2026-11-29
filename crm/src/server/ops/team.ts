// Team writes, shared by the web's Settings → Team (settings/team/actions.ts, availability-actions.ts) and the phone
// app (/api/app/owner/catalog/team): add or edit a person (who can sign in, as owner or crew) and their working hours.
// The guards keep the caller's own owner access, so a business can never be left without an active owner.
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { addDays, localDayStart, todayLocal } from "../dates";
import { db } from "../db";
import { personName } from "../schedule";
import { TransitionError } from "../status/visit";

type Owner = { id: string; businessId: string };

export const TEAM_COLORS = ["#1d6fd8", "#0f766e", "#b45309", "#7c3aed", "#be123c", "#15803d", "#0e7490", "#4b5563"];

const Person = z.object({
  name: z.string().trim().min(1, "Add a name").max(80), email: z.email("That email doesn't look right").trim().toLowerCase(),
  phone: z.string().trim().max(30).optional(), color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#1d6fd8"),
  cost: z.coerce.number().min(0).max(500).default(0), active: z.boolean(), role: z.enum(["OWNER", "CREW"]).default("CREW"),
});

type Place = { address: string | null; lat: number | null; lng: number | null };
/** A route start / end as the web's AddressField sends it (the pin only when picked from the suggestions). */
export type PlaceInput = { formatted: unknown; lat: unknown; lng: unknown };

/** A pick from the suggestions carries a pin; unchanged text keeps the old one; retyped text loses it. Left out (undefined): unchanged. */
function place(input: PlaceInput | undefined, old?: Place): Place {
  if (!input) return old ?? { address: null, lat: null, lng: null };
  const address = String(input.formatted ?? "").trim().slice(0, 300) || null;
  const pin = z.object({ lat: z.coerce.number().min(-90).max(90), lng: z.coerce.number().min(-180).max(180) }).safeParse({ lat: input.lat || undefined, lng: input.lng || undefined });
  if (address && pin.success) return { address, ...pin.data };
  return address && old?.address === address ? old : { address, lat: null, lng: null };
}

/**
 * Add (no id) or edit someone; returns their id. Fields are as the web's form sends them (phone, colour, role left
 * out take the defaults). A new person is always active. Refused (TransitionError): a bad field, turning off your
 * own access or your own owner role, an email someone else on the team uses.
 */
export async function saveTeamMember(user: Owner, id: string | null, input: {
  name: unknown; email: unknown; phone?: unknown; color?: unknown; cost?: unknown; role?: unknown; active: boolean; start?: PlaceInput; end?: PlaceInput;
}) {
  const r = Person.safeParse({ ...input, active: id ? input.active : true });
  if (!r.success) throw new TransitionError(r.error.issues[0].message);
  const p = r.data;
  if (id === user.id && !p.active) throw new TransitionError("You can't turn off your own access");
  if (id === user.id && p.role !== "OWNER") throw new TransitionError("You can't remove your own owner access");
  const old = id ? await db.user.findFirst({ where: { id, businessId: user.businessId } }) : null;
  const start = place(input.start, old ? { address: old.startAddress, lat: old.startLat, lng: old.startLng } : undefined);
  const end = place(input.end, old ? { address: old.endAddress, lat: old.endLat, lng: old.endLng } : undefined);
  const data = {
    role: p.role, name: p.name, email: p.email, phone: p.phone || null, color: p.color, hourlyCostCents: Math.round(p.cost * 100), active: p.active,
    startAddress: start.address, startLat: start.lat, startLng: start.lng, endAddress: end.address, endLat: end.lat, endLng: end.lng,
  };
  const clash = await db.user.findFirst({ where: { businessId: user.businessId, email: p.email, NOT: id ? { id } : undefined } });
  if (clash) throw new TransitionError("Someone on the team already uses that email");
  if (!id && !input.color) { // a new person with no colour picked gets one nobody has, so the calendar tells people apart
    const used = new Set((await db.user.findMany({ where: { businessId: user.businessId }, select: { color: true } })).map((u) => u.color));
    data.color = TEAM_COLORS.find((c) => !used.has(c)) ?? data.color;
  }
  if (id) {
    await db.user.updateMany({ where: { id, businessId: user.businessId }, data });
    return id;
  }
  return (await db.user.create({ data: { ...data, businessId: user.businessId } })).id;
}

const hm = /^\d{2}:\d{2}$/;

/** Working hours, Sunday (0) to Saturday (6). A day that is off, or whose times are missing or the wrong way round, is dropped. */
export async function saveWorkHours(user: Owner, userId: string, days: { on: boolean; start: string; end: string }[]) {
  const hours: Record<string, [string, string]> = {};
  for (let d = 0; d < 7; d++) {
    const x = days[d];
    if (x?.on && hm.test(x.start) && hm.test(x.end) && x.start < x.end) hours[String(d)] = [x.start, x.end];
  }
  await db.user.updateMany({ where: { id: userId, businessId: user.businessId }, data: { workHours: hours as Prisma.InputJsonValue } });
  return hours;
}

/** Change part of a person's record (one tab of their page): what is left out keeps its value. */
export async function updateTeamMember(user: Owner, id: string, part: Partial<Parameters<typeof saveTeamMember>[2]>) {
  const u = await db.user.findFirst({ where: { id, businessId: user.businessId } });
  if (!u) throw new TransitionError("That person is gone");
  return saveTeamMember(user, id, { name: personName(u), email: u.email, phone: u.phone ?? "", color: u.color, cost: u.hourlyCostCents / 100, role: u.role, active: u.active, ...part });
}

/** The Monday of a day's week. */
export const weekStart = (day: string) => addDays(day, -((new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7));
/** Minutes each person has logged since Monday (Calgary), a running clock included. */
export async function weekMinutes(businessId: string, userId?: string, now = new Date()) {
  const rows = await db.timeEntry.findMany({ where: { businessId, userId, startedAt: { gte: localDayStart(weekStart(todayLocal(now))) } }, select: { userId: true, minutes: true, startedAt: true } });
  const by = new Map<string, number>();
  for (const r of rows) by.set(r.userId, (by.get(r.userId) ?? 0) + (r.minutes ?? Math.max(0, Math.round((now.getTime() - r.startedAt.getTime()) / 60_000))));
  return by;
}
