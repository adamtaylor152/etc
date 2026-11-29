"use server";
// Recurring jobs (create, schedule, pause, invoice day) and one visit's own price. Each action re-checks the session and
// validates the form. A refusal comes back as a message on its field, with everything typed still there (KeepForm).
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireOwner } from "@/server/auth";
import type { RecurringBilling } from "@/server/billing/periods";
import { createRecurringJob, setRecurringInvoicing, setRecurringPause, updateRecurrence, type VisitDefaults } from "@/server/ops/jobs";
import { setVisitLines } from "@/server/ops/visits";
import type { Repeat } from "@/server/recurrence";
import { TransitionError } from "@/server/status/visit";
import { linesFrom } from "@/server/line-rows";
import { parsedField, refused, type Refusal } from "@/server/refused";
import { safePath } from "@/server/safe-path";

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Check the dates");
const int = (min: number, max: number) => { const m = `A whole number from ${min} to ${max}`; return z.coerce.number(m).int(m).min(min, m).max(max, m); };
const anInt = (f: FormData, k: string, min: number, max: number) => parsedField(f, k, int(min, max));

/** The fields of <RepeatFields>. As needed = no rule. */
function repeatFrom(f: FormData): Repeat | null {
  const freq = parsedField(f, "freq", z.enum(["WEEKLY", "MONTHLY", "AS_NEEDED"], "Pick how it repeats"));
  if (freq === "AS_NEEDED") return null;
  const monthly = freq === "MONTHLY", nth = monthly && str(f, "monthMode") === "NTH", end = str(f, "endMode");
  return {
    freq, interval: str(f, "interval") ? anInt(f, "interval", 1, 52) : 1,
    byDay: z.array(int(0, 6)).parse(nth ? [str(f, "nthDay")] : monthly ? [] : f.getAll("byDay").map(String)),
    monthDay: monthly && !nth ? z.union([z.literal(-1), int(1, 28)]).parse(Number(str(f, "monthDay"))) : null,
    nth: nth ? z.union([z.literal(-1), int(1, 4)]).parse(Number(str(f, "nth"))) : null,
    startsOn: parsedField(f, "startsOn", day), endsOn: end === "ON" ? parsedField(f, "endsOn", day) : null,
    count: end === "AFTER" ? anInt(f, "count", 1, 500) : null,
  };
}
const defaultsFrom = (f: FormData): VisitDefaults => ({ startTime: str(f, "startTime") || null, endTime: str(f, "endTime") || null, assigneeIds: f.getAll("userId").map(String) });
const invoicingFrom = (f: FormData) => {
  const when = parsedField(f, "invoiceWhen", z.enum(["AFTER_EACH_VISIT", "MONTHLY"], "Pick when it is invoiced"));
  return { when, invoiceDay: when === "MONTHLY" && str(f, "invoiceDay") ? anInt(f, "invoiceDay", 1, 28) : null };
};

async function run(to: () => string, fn: () => Promise<unknown>): Promise<Refusal | void> {
  const no = await refused(fn);
  if (no) return no;
  revalidatePath("/", "layout");
  redirect(to());
}
const back = (f: FormData) => { const p = str(f, "back"); return safePath(p, "/"); };
const saved = (f: FormData) => `${back(f)}${back(f).includes("?") ? "&" : "?"}saved=1`;

export async function recurringCreate(f: FormData) {
  const user = await requireOwner();
  let id = "";
  return run(() => `/jobs/${id}`, async () => {
    if (!str(f, "propertyId")) throw new TransitionError("Add a property for this client first");
    const title = parsedField(f, "title", z.string().min(1, "Give the job a title").max(120, "Keep the title to 120 characters"));
    const billing: RecurringBilling = { method: parsedField(f, "billing", z.enum(["PER_VISIT", "FIXED_PRICE"], "Pick how it is billed")), ...invoicingFrom(f) };
    id = (await createRecurringJob(user, {
      clientId: str(f, "clientId"), propertyId: str(f, "propertyId"), title,
      instructions: str(f, "instructions").slice(0, 2000), lines: linesFrom(f), repeat: repeatFrom(f), defaults: defaultsFrom(f), billing,
      checklistTemplateId: str(f, "checklistTemplateId") === "none" ? null : str(f, "checklistTemplateId") || undefined,
    })).id;
  });
}

/** The schedule card on the job: the rule plus the time and people every visit gets. */
export async function recurringUpdate(f: FormData) {
  const user = await requireOwner();
  return run(() => saved(f), async () => updateRecurrence(user, str(f, "id"), repeatFrom(f), defaultsFrom(f)));
}

/** Pause between two days; resume=1 clears it. */
export async function recurringPause(f: FormData) {
  const user = await requireOwner();
  return run(() => saved(f), async () => (str(f, "resume") === "1" ? setRecurringPause(user, str(f, "id"), null, null)
    : setRecurringPause(user, str(f, "id"), parsedField(f, "from", day), parsedField(f, "until", day))));
}

export async function recurringInvoicing(f: FormData) {
  const user = await requireOwner();
  return run(() => saved(f), async () => { const i = invoicingFrom(f); return setRecurringInvoicing(user, str(f, "id"), i.when, i.invoiceDay); });
}

/** This visit only: its own line items; clear=1 goes back to the job's. */
export async function visitLinesSet(f: FormData) {
  const user = await requireOwner();
  return run(() => saved(f), async () => {
    const lines = str(f, "clear") === "1" ? null : linesFrom(f);
    if (lines && !lines.length) throw new TransitionError("Add at least one line item", "lineName:0");
    return setVisitLines(user, str(f, "id"), lines);
  });
}
