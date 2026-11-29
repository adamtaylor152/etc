// Owner-defined fields on clients and properties. Definitions are CustomField rows; values are JSON on the row itself
// ({fieldId: value}), so a client or property reads its values with no join, archiving a field keeps its values, and
// the CSV export is one extra lookup. ponytail: no searching or filtering lists by a custom value (JSON on the row
// makes that a per-field JSON path query); a values table is the upgrade if that is ever needed.
import { z } from "zod";
import type { CustomFieldTarget, CustomFieldType } from "@/generated/prisma/client";
import { db } from "./db";
import { TransitionError } from "./status/visit";

export type FieldDef = { id: string; name: string; type: CustomFieldType; options: string[]; showCrew: boolean; archivedAt?: Date | null };
export type FieldValue = string | number | boolean;
export type FieldValues = Record<string, FieldValue>;

export const FIELD_TYPES: { type: CustomFieldType; label: string }[] = [
  { type: "TEXT", label: "Text" }, { type: "NUMBER", label: "Number" }, { type: "YESNO", label: "Yes or no" }, { type: "CHOICE", label: "One choice from a list" },
];
export const typeLabel = (t: CustomFieldType) => FIELD_TYPES.find((x) => x.type === t)?.label ?? t;

/** A field definition from the settings form. Options: one per line, CHOICE only. */
export const FieldDefInput = z.object({
  name: z.string().trim().min(1, "Give the field a name").max(60, "Keep the name under 60 characters"),
  appliesTo: z.enum(["CLIENT", "PROPERTY"]),
  type: z.enum(["TEXT", "NUMBER", "YESNO", "CHOICE"]),
  options: z.string().max(3000).default("").transform((s) => [...new Set(s.split("\n").map((o) => o.trim().slice(0, 60)).filter(Boolean))]),
  showCrew: z.boolean().default(false),
}).refine((d) => d.type !== "CHOICE" || d.options.length >= 2, { message: "A choice list needs at least two choices, one per line", path: ["options"] })
  .refine((d) => d.options.length <= 30, { message: "Up to 30 choices", path: ["options"] })
  .transform((d) => ({ ...d, options: d.type === "CHOICE" ? d.options : [] }));

/** The stored value for one field from what the form sent ("" = cleared). Throws a plain-words error. Pure, unit-tested. */
export function parseFieldValue(def: FieldDef, raw: unknown): FieldValue | undefined {
  const s = typeof raw === "string" ? raw.trim() : raw;
  if (s === "" || s == null) return undefined;
  switch (def.type) {
    case "TEXT":
      if (typeof s !== "string") throw new TransitionError(`${def.name}: enter text`, `cf_${def.id}`);
      if (s.length > 500) throw new TransitionError(`${def.name}: keep it under 500 characters`, `cf_${def.id}`);
      return s;
    case "NUMBER": {
      const n = typeof s === "number" ? s : typeof s === "string" && /^-?\d+(\.\d+)?$/.test(s.replaceAll(",", "")) ? Number(s.replaceAll(",", "")) : NaN;
      if (!Number.isFinite(n) || Math.abs(n) > 1e9) throw new TransitionError(`${def.name}: enter a number`, `cf_${def.id}`);
      return n;
    }
    case "YESNO":
      if (s === true || s === "yes") return true;
      if (s === false || s === "no") return false;
      throw new TransitionError(`${def.name}: choose yes or no`, `cf_${def.id}`);
    case "CHOICE":
      if (typeof s !== "string" || !def.options.includes(s)) throw new TransitionError(`${def.name}: choose one of the listed choices`, `cf_${def.id}`);
      return s;
  }
}

/**
 * The row's new values: every active field from the form (validated by type), plus archived fields' values kept as
 * they were. Values for fields that no longer exist are dropped. `defs` must include the archived ones. Pure, unit-tested.
 */
export function cleanFieldValues(defs: FieldDef[], raw: Record<string, unknown>, existing: unknown): FieldValues {
  const old = asValues(existing), out: FieldValues = {};
  for (const d of defs) {
    // A choice since taken off the list stays while it is left as it was.
    const v = d.archivedAt || (d.type === "CHOICE" && old[d.id] !== undefined && raw[d.id] === old[d.id]) ? old[d.id] : parseFieldValue(d, raw[d.id]);
    if (v !== undefined) out[d.id] = v;
  }
  return out;
}

export const asValues = (v: unknown): FieldValues => (v && typeof v === "object" && !Array.isArray(v) ? (v as FieldValues) : {});

/** A value as it reads on screen and in the CSV. Pure, unit-tested. */
export function showValue(def: FieldDef, v: FieldValue | undefined): string {
  if (v === undefined) return "";
  if (def.type === "YESNO") return v ? "Yes" : "No";
  if (def.type === "NUMBER" && typeof v === "number") return v.toLocaleString("en-CA", { maximumFractionDigits: 4 });
  return String(v);
}

/** What the form inputs start with: "yes"/"no" for yes-or-no, the plain number, the text. */
export const formValue = (def: FieldDef, v: FieldValue | undefined) => (v === undefined ? "" : def.type === "YESNO" ? (v ? "yes" : "no") : String(v));

/** Active fields with their current values, for CustomFieldInputs. */
export const formFields = (defs: FieldDef[], values: unknown) => {
  const vals = asValues(values);
  return defs.filter((d) => !d.archivedAt).map((d) => ({ id: d.id, name: d.name, type: d.type, options: d.options, value: formValue(d, vals[d.id]) }));
};

/** [name, value] for the filled-in active fields, in order. `crewOnly` keeps only the ones marked "Show to crew". */
export const filledFields = (defs: FieldDef[], values: unknown, crewOnly = false) => {
  const vals = asValues(values);
  return defs.filter((d) => !d.archivedAt && (!crewOnly || d.showCrew) && vals[d.id] !== undefined).map((d) => [d.name, showValue(d, vals[d.id])] as [string, string]);
};

/** The form posts each field as `cf_<id>`. */
export const fieldInputs = (f: FormData) => Object.fromEntries([...f.entries()].filter(([k]) => k.startsWith("cf_")).map(([k, v]) => [k.slice(3), String(v)]));

/** Every field for a target (archived too, for keeping their values), in the owner's order. */
export const fieldDefs = (businessId: string, appliesTo?: CustomFieldTarget) =>
  db.customField.findMany({ where: { businessId, ...(appliesTo ? { appliesTo } : {}) }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] });
export const activeFieldDefs = (businessId: string, appliesTo?: CustomFieldTarget, crewOnly = false) =>
  db.customField.findMany({ where: { businessId, archivedAt: null, ...(appliesTo ? { appliesTo } : {}), ...(crewOnly ? { showCrew: true } : {}) }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] });
