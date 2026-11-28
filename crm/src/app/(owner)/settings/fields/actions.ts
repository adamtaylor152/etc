"use server";
// Settings › Custom fields. A field's type and what it applies to are set once, on create, so stored values always
// match their field. Fields are archived, never deleted: values stay on the clients and properties.
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireOwner } from "@/server/auth";
import { FieldDefInput } from "@/server/custom-fields";
import { db } from "@/server/db";

const s = (f: FormData, k: string) => String(f.get(k) ?? "");
const PATH = "/settings/fields";
const parse = (raw: unknown, open?: string) => {
  const r = FieldDefInput.safeParse(raw);
  if (!r.success) redirect(`${PATH}?error=${encodeURIComponent(r.error.issues[0].message)}${open ? `&open=${open}` : ""}`);
  return r.data;
};
const done = (saved = "1") => { revalidatePath("/", "layout"); redirect(`${PATH}?saved=${saved}`); };

export async function fieldCreate(f: FormData) {
  const user = await requireOwner();
  const d = parse({ name: s(f, "name"), appliesTo: s(f, "appliesTo"), type: s(f, "type"), options: s(f, "options"), showCrew: f.get("showCrew") === "on" });
  const last = await db.customField.aggregate({ where: { businessId: user.businessId, appliesTo: d.appliesTo }, _max: { sortOrder: true } });
  await db.customField.create({ data: { ...d, businessId: user.businessId, sortOrder: (last._max.sortOrder ?? -1) + 1 } });
  done();
}

export async function fieldUpdate(f: FormData) {
  const user = await requireOwner();
  const old = await db.customField.findFirstOrThrow({ where: { id: s(f, "id"), businessId: user.businessId } });
  const d = parse({ name: s(f, "name"), appliesTo: old.appliesTo, type: old.type, options: s(f, "options"), showCrew: f.get("showCrew") === "on" }, old.id);
  await db.customField.update({ where: { id: old.id }, data: { name: d.name, options: d.options, showCrew: d.showCrew } });
  done();
}

/** Archive ("1") or bring back ("0"). */
export async function fieldArchive(f: FormData) {
  const user = await requireOwner();
  await db.customField.updateMany({ where: { id: s(f, "id"), businessId: user.businessId }, data: { archivedAt: s(f, "archive") === "1" ? new Date() : null } });
  done(s(f, "archive") === "1" ? "archived" : "1");
}

/** New order from the reorder list: ids top to bottom. */
export async function fieldOrder(f: FormData) {
  const user = await requireOwner();
  const ids = z.array(z.string().min(1).max(40)).max(200).parse(s(f, "ids").split(",").filter(Boolean));
  await db.$transaction(ids.map((id, i) => db.customField.updateMany({ where: { id, businessId: user.businessId }, data: { sortOrder: i } })));
  done();
}
