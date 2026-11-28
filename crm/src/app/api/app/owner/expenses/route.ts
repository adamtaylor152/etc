// The phone app's expenses (owners): GET a month, newest first (?month=YYYY-MM, this month by default; ?category=);
// GET ?form=1 for what the add form picks from (categories, open jobs). POST multipart/form-data adds one through
// ops/costing.ts addExpense, with an optional receipt photo or PDF saved the way the web's form saves it (saveAny).
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { cappedFormData, ONE_FILE_BODY } from "@/server/http";
import { MediaError } from "@/server/media";
import { expenseForm, expenseMonth } from "@/server/ops/app-team";
import { addExpense } from "@/server/ops/costing";
import { TransitionError } from "@/server/status/visit";

export async function GET(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const sp = new URL(req.url).searchParams;
  const body = sp.get("form") === "1" ? await expenseForm(user.businessId) : await expenseMonth(user.businessId, { month: sp.get("month"), category: sp.get("category") });
  return Response.json(body, { headers: { "Cache-Control": "no-store" } });
}

const cents = z.coerce.number().int().min(0).max(100_000_000);
const Fields = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a date"), category: z.string().trim().max(40), description: z.string().trim().max(300),
  amountCents: cents, gstCents: cents.optional(), vendor: z.string().trim().max(80).optional(), jobId: z.string().trim().max(64).optional(),
});

export async function POST(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const form = await cappedFormData(req, ONE_FILE_BODY);
  if (!form) return Response.json({ error: "That receipt is too big (25 MB max)" }, { status: 413 });
  const text = (k: string) => { const v = form.get(k); return typeof v === "string" && v !== "" ? v : undefined; };
  const f = Fields.safeParse({ date: text("date"), category: text("category") ?? "Other", description: text("description") ?? "", amountCents: text("amountCents"), gstCents: text("gstCents"), vendor: text("vendor"), jobId: text("jobId") });
  if (!f.success) return Response.json({ error: f.error.issues[0]?.message ?? "Check the details" }, { status: 400 });
  const file = form.get("receipt");
  const receipt = file instanceof File && file.size > 0 ? { bytes: Buffer.from(await file.arrayBuffer()), contentType: file.type, filename: file.name } : undefined;
  try {
    const e = await addExpense(user, { ...f.data, receipt });
    return Response.json({ id: e.id }, { status: 201 });
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    if (e instanceof MediaError) return Response.json({ error: e.message }, { status: 415 });
    throw e;
  }
}
