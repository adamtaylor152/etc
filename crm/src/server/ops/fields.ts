// Custom field definitions, shared by Settings › Custom fields (settings/fields/actions.ts) and the phone app. A field's
// type and what it applies to are set once, on create, so stored values always match their field. Fields are archived,
// never deleted: values stay on the clients and properties.
import { FieldDefInput } from "../custom-fields";
import { db } from "../db";
import { parsed } from "../refused";
import { TransitionError } from "../status/visit";

type Owner = { businessId: string };

/** Two fields with one name can't be told apart on a form. Archived ones count: they come back with theirs. */
async function checkName(user: Owner, name: string, appliesTo: "CLIENT" | "PROPERTY") {
  const other = await db.customField.findFirst({ where: { businessId: user.businessId, appliesTo, name: { equals: name.replace(/[%_\\]/g, "\\$&"), mode: "insensitive" } } });
  if (other) throw new TransitionError(`There's already a ${appliesTo === "CLIENT" ? "client" : "property"} field called “${other.name}”${other.archivedAt ? ". It's archived: restore that one instead" : ""}`, "name");
}

export async function createField(user: Owner, raw: unknown) {
  const d = parsed(FieldDefInput, raw);
  await checkName(user, d.name, d.appliesTo);
  const last = await db.customField.aggregate({ where: { businessId: user.businessId, appliesTo: d.appliesTo }, _max: { sortOrder: true } });
  await db.customField.create({ data: { ...d, businessId: user.businessId, sortOrder: (last._max.sortOrder ?? -1) + 1 } });
}

export async function updateField(user: Owner, id: string, raw: { name: string; options?: string; showCrew: boolean }) {
  const old = await db.customField.findFirst({ where: { id, businessId: user.businessId } });
  if (!old) throw new TransitionError("That field isn't there any more");
  const d = parsed(FieldDefInput, { name: raw.name, appliesTo: old.appliesTo, type: old.type, options: raw.options, showCrew: raw.showCrew });
  if (d.name.toLowerCase() !== old.name.toLowerCase()) await checkName(user, d.name, old.appliesTo);
  await db.customField.update({ where: { id: old.id }, data: { name: d.name, options: d.options, showCrew: d.showCrew } });
}

export async function archiveField(user: Owner, id: string, archive: boolean) {
  await db.customField.updateMany({ where: { id, businessId: user.businessId }, data: { archivedAt: archive ? new Date() : null } });
}

/** New order: ids top to bottom. */
export async function orderFields(user: Owner, ids: string[]) {
  await db.$transaction(ids.map((id, i) => db.customField.updateMany({ where: { id, businessId: user.businessId }, data: { sortOrder: i } })));
}
