// What an edit changed, in words, for the history on quotes, invoices and jobs. Pure, unit-tested.
import { cad } from "./money";

export type Change = { field: string; from: string; to: string };

const words = (v: unknown) => (v == null || v === "" ? "none" : v === true ? "yes" : v === false ? "no" : String(v));
const clip = (s: string) => (s.length > 120 ? `${s.slice(0, 119)}…` : s);

/** One field: nothing if it reads the same. `to` undefined = the edit didn't touch it. */
export function change(field: string, from: unknown, to: unknown): Change[] {
  return to === undefined || words(from) === words(to) ? [] : [{ field, from: clip(words(from)), to: clip(words(to)) }];
}

type Line = { name: string; quantity: unknown; unitPriceCents: number; description?: string | null; isOptional?: boolean; isSelected?: boolean; optionKey?: string | null; photoId?: string | null; serviceDate?: Date | null };
const price = (l: Line) => `${Number(l.quantity)} × ${cad(l.unitPriceCents)}`;
const key = (l: Line) => JSON.stringify([l.name, Number(l.quantity), l.unitPriceCents, l.description || "", !!l.isOptional, l.isOptional ? !!l.isSelected : true, l.optionKey ?? "", l.photoId ?? "", l.serviceDate?.toISOString().slice(0, 10) ?? ""]);

/** Line items: identical ones drop out, the rest are paired by name; what's left was added or removed. */
export function lineChanges(before: Line[], after: Line[]): Change[] {
  const take = (list: Line[], same: (l: Line) => boolean) => { const i = list.findIndex(same); return i < 0 ? null : list.splice(i, 1)[0]; };
  const old = [...before];
  const rest = after.filter((l) => !take(old, (o) => key(o) === key(l)));
  const out: Change[] = [];
  for (const l of rest) {
    const was = take(old, (o) => o.name === l.name);
    out.push(!was ? { field: "Added", from: "", to: `${clip(l.name)} (${price(l)})` }
      : price(was) !== price(l) ? { field: clip(l.name), from: price(was), to: price(l) } : { field: clip(l.name), from: "", to: "details changed" });
  }
  return [...out, ...old.map((o) => ({ field: "Removed", from: "", to: `${clip(o.name)} (${price(o)})` }))];
}

/** The stored changes of an event (data.changes) as lines of text. Anything malformed is skipped. */
export function changeLines(raw: unknown): string[] {
  return (Array.isArray(raw) ? raw : []).flatMap((c: Partial<Change> | null) => (c && typeof c.field === "string" && typeof c.to === "string" ? [`${c.field}: ${c.from ? `${c.from} → ` : ""}${c.to}`] : []));
}
