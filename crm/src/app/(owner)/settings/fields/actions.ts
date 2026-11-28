"use server";
// Settings › Custom fields. A field's type and what it applies to are set once, on create, so stored values always
// match their field. Fields are archived, never deleted: values stay on the clients and properties.
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireOwner } from "@/server/auth";
import { db } from "@/server/db";
import { archiveField, createField, updateField } from "@/server/ops/fields";
import { TransitionError } from "@/server/status/visit";

const s = (f: FormData, k: string) => String(f.get(k) ?? "");
const PATH = "/settings/fields";
const guarded = async (fn: () => Promise<void>, open?: string) => {
  let error = "";
  try { await fn(); } catch (e) { if (!(e instanceof TransitionError)) throw e; error = e.message; }
  if (error) redirect(`${PATH}?error=${encodeURIComponent(error)}${open ? `&open=${open}` : ""}`);
};
const done = (saved = "1") => { revalidatePath("/", "layout"); redirect(`${PATH}?saved=${saved}`); };

export async function fieldCreate(f: FormData) {
  const user = await requireOwner();
  await guarded(() => createField(user, { name: s(f, "name"), appliesTo: s(f, "appliesTo"), type: s(f, "type"), options: s(f, "options"), showCrew: f.get("showCrew") === "on" }));
  done();
}

export async function fieldUpdate(f: FormData) {
  const user = await requireOwner();
  await guarded(() => updateField(user, s(f, "id"), { name: s(f, "name"), options: s(f, "options"), showCrew: f.get("showCrew") === "on" }), s(f, "id"));
  done();
}

/** Archive ("1") or bring back ("0"). */
export async function fieldArchive(f: FormData) {
  const user = await requireOwner();
  await archiveField(user, s(f, "id"), s(f, "archive") === "1");
  done(s(f, "archive") === "1" ? "archived" : "1");
}

/** New order from the reorder list: ids top to bottom. */
export async function fieldOrder(f: FormData) {
  const user = await requireOwner();
  const ids = z.array(z.string().min(1).max(40)).max(200).parse(s(f, "ids").split(",").filter(Boolean));
  await db.$transaction(ids.map((id, i) => db.customField.updateMany({ where: { id, businessId: user.businessId }, data: { sortOrder: i } })));
  done();
}
