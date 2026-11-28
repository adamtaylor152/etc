// The phone app's catalog screens (owners): Settings → Price book, Team and Checklists, shaped as the web's pages show
// them. Read models only; writes go through ops/services.ts, ops/team.ts and ops/checklists.ts, as on the web.
import type { Service, User } from "@/generated/prisma/client";
import { db } from "../db";
import { personName } from "../schedule";
import { ITEM_TYPES, seedStarters, type ChecklistItem } from "./checklists";
import { CATEGORIES, SNOW_KEYS, UNITS } from "./price-book";

// ---------- price book ----------

const service = (sv: Service) => ({
  id: sv.id, key: sv.key, name: sv.name, description: sv.description, category: sv.category,
  categoryLabel: CATEGORIES[sv.category as keyof typeof CATEGORIES] ?? sv.category,
  pricingMode: sv.pricingMode, unitPriceCents: sv.unitPriceCents, unit: sv.unit, unitLabel: UNITS[sv.unit as keyof typeof UNITS] ?? sv.unit,
  unitCostCents: sv.unitCostCents, defaultDurationMin: sv.defaultDurationMin, isAddon: sv.isAddon, taxExempt: sv.taxExempt,
  bookable: sv.bookable, bookingLabel: sv.bookingLabel, checklistTemplateId: sv.checklistTemplateId, active: sv.active,
  snowPriced: SNOW_KEYS.includes(sv.key), // online snow bookings are priced from this service's unit price
});

const options = <T extends Record<string, string>>(o: T) => Object.entries(o).map(([value, label]) => ({ value, label }));
const activeChecklists = (businessId: string) =>
  db.checklistTemplate.findMany({ where: { businessId, active: true }, orderBy: { createdAt: "asc" }, select: { id: true, name: true } });

/** Whether a checklist a service is set to is this business's (saveService refuses any other), for a 400 instead of a 500. */
export async function checklistOk(businessId: string, id: string) {
  return !!(await db.checklistTemplate.findFirst({ where: { id, businessId }, select: { id: true } }));
}

/** Every service in the pickers' order (archived ones last), with what the edit form picks from. */
export async function serviceList(businessId: string) {
  const [services, checklists] = await Promise.all([
    db.service.findMany({ where: { businessId }, orderBy: [{ active: "desc" }, { sortOrder: "asc" }, { name: "asc" }] }),
    activeChecklists(businessId),
  ]);
  return { services: services.map(service), checklists, categories: options(CATEGORIES), units: options(UNITS) };
}

export async function serviceDetail(businessId: string, id: string) {
  const [sv, checklists] = await Promise.all([db.service.findFirst({ where: { id, businessId } }), activeChecklists(businessId)]);
  return sv ? { service: service(sv), checklists, categories: options(CATEGORIES), units: options(UNITS) } : null;
}

// ---------- team ----------

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** The web's eight schedule colours. */
export const TEAM_COLORS = ["#1d6fd8", "#0f766e", "#b45309", "#7c3aed", "#be123c", "#15803d", "#0e7490", "#4b5563"];

const person = (u: User, me: string) => {
  const h = (u.workHours ?? {}) as Record<string, [string, string]>;
  return {
    id: u.id, name: personName(u), email: u.email, phone: u.phone, role: u.role, active: u.active, color: u.color,
    hourlyCostCents: u.hourlyCostCents, startAddress: u.startAddress, endAddress: u.endAddress, isMe: u.id === me,
    hours: DAYS.map((day, d) => ({ day, on: !!h[String(d)], start: h[String(d)]?.[0] ?? "08:00", end: h[String(d)]?.[1] ?? "17:00" })),
  };
};

/** Everyone who can sign in, oldest first, as the web's Team page lists them. */
export async function teamList(businessId: string, meId: string) {
  const users = await db.user.findMany({ where: { businessId }, orderBy: { createdAt: "asc" } });
  return { people: users.map((u) => person(u, meId)), colors: TEAM_COLORS, nextColor: TEAM_COLORS[users.length % TEAM_COLORS.length] };
}

export async function teamMember(businessId: string, meId: string, id: string) {
  const u = await db.user.findFirst({ where: { id, businessId } });
  return u ? { person: person(u, meId), colors: TEAM_COLORS } : null;
}

// ---------- checklists ----------

const activeServices = (businessId: string) => db.service.findMany({ where: { businessId, active: true }, orderBy: { sortOrder: "asc" }, select: { id: true, name: true, checklistTemplateId: true } });

/** Every template, oldest first, with the services that add it to new jobs. The first look seeds the two starters, as the web does. */
export async function checklistList(businessId: string) {
  await seedStarters(businessId);
  const [templates, services] = await Promise.all([db.checklistTemplate.findMany({ where: { businessId }, orderBy: { createdAt: "asc" } }), activeServices(businessId)]);
  return {
    templates: templates.map((t) => ({ id: t.id, name: t.name, active: t.active, items: t.items as ChecklistItem[], serviceIds: services.filter((s) => s.checklistTemplateId === t.id).map((s) => s.id) })),
    services: services.map(({ id, name }) => ({ id, name })), itemTypes: options(ITEM_TYPES),
  };
}

export async function checklistDetail(businessId: string, id: string) {
  const [t, services] = await Promise.all([db.checklistTemplate.findFirst({ where: { id, businessId } }), activeServices(businessId)]);
  if (!t) return null;
  return {
    template: { id: t.id, name: t.name, active: t.active, items: t.items as ChecklistItem[], serviceIds: services.filter((s) => s.checklistTemplateId === t.id).map((s) => s.id) },
    services: services.map(({ id, name }) => ({ id, name })), itemTypes: options(ITEM_TYPES),
  };
}
