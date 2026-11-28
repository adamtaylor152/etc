// Custom field definitions, shared by Settings › Custom fields (settings/fields/actions.ts) and the phone app. A field's
// type and what it applies to are set once, on create, so stored values always match their field. Fields are archived,
// never deleted: values stay on the clients and properties.
import type { z } from "zod";
import { FieldDefInput } from "../custom-fields";
import { db } from "../db";
import { TransitionError } from "../status/visit";

type Owner = { businessId: string };

function parse(raw: unknown): z.output<typeof FieldDefInput> {
  const r = FieldDefInput.safeParse(raw);
  if (!r.success) throw new TransitionError(r.error.issues[0].message);
  return r.data;
}

export async function createField(user: Owner, raw: unknown) {
  const d = parse(raw);
  const last = await db.customField.aggregate({ where: { businessId: user.businessId, appliesTo: d.appliesTo }, _max: { sortOrder: true } });
  await db.customField.create({ data: { ...d, businessId: user.businessId, sortOrder: (last._max.sortOrder ?? -1) + 1 } });
}

export async function updateField(user: Owner, id: string, raw: { name: string; options?: string; showCrew: boolean }) {
  const old = await db.customField.findFirst({ where: { id, businessId: user.businessId } });
  if (!old) throw new TransitionError("That field isn't there any more");
  const d = parse({ name: raw.name, appliesTo: old.appliesTo, type: old.type, options: raw.options, showCrew: raw.showCrew });
  await db.customField.update({ where: { id: old.id }, data: { name: d.name, options: d.options, showCrew: d.showCrew } });
}

export async function archiveField(user: Owner, id: string, archive: boolean) {
  await db.customField.updateMany({ where: { id, businessId: user.businessId }, data: { archivedAt: archive ? new Date() : null } });
}

/** New order: ids top to bottom. */
export async function orderFields(user: Owner, ids: string[]) {
  await db.$transaction(ids.map((id, i) => db.customField.updateMany({ where: { id, businessId: user.businessId }, data: { sortOrder: i } })));
}
