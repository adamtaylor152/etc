// What a refused save comes back as: a message for the form (KeepForm), the field it is about, or a question to answer
// before it goes ahead. Plain objects, so a server action can return them.
import type { z } from "zod";
import { TransitionError } from "./status/visit";

/** `field`: the form control it is about ("a:3" = the fourth one called "a"). `confirm`: asked on screen; a yes sends the form again with `confirmed`. */
export type Refusal = { error: string; field?: string; confirm?: string };

/** Runs a save. Null = done; a refusal (TransitionError) comes back, anything else is a real error. */
export async function refused(fn: () => Promise<unknown>): Promise<Refusal | null> {
  try { await fn(); return null; } catch (e) {
    if (e instanceof TransitionError) return { error: e.message, field: e.field, confirm: e.confirm };
    throw e;
  }
}

/** Parse what a form sent; the first thing wrong is refused on its field. `fields`: form names that differ from the schema's. */
export function parsed<S extends z.ZodType>(schema: S, value: unknown, fields: Record<string, string> = {}): z.infer<S> {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  const { message, path } = r.error.issues[0], key = String(path[0] ?? "");
  throw new TransitionError(message, fields[key] ?? (key || undefined));
}

/** One box of a form, trimmed and parsed; refused on that box. */
export const parsedField = <S extends z.ZodType>(f: FormData, name: string, schema: S) => parsed(schema, String(f.get(name) ?? "").trim(), { "": name });

/** A time range someone typed: refused when it ends before it starts. Dates, or "HH:MM" strings; either may be missing. */
export function checkTimes<T extends Date | string>(start: T | null | undefined, end: T | null | undefined, field = "endTime") {
  if (start && end && end < start) throw new TransitionError("The end time is before the start time", field);
}
