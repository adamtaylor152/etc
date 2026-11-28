// The phone app's Settings (owners): GET the business details, the automation switches and what else is set up. POST
// saves the business details, the switches, tax and terms, or a snow season, through the same ops as the web's Settings page.
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { settingsView } from "@/server/ops/app-admin";
import { saveAutomations, saveBusinessDetails, saveSeason, saveTax, SeasonInput, TaxInput } from "@/server/ops/settings";
import { SETTING_LABELS, type ToggleKey } from "@/server/settings";
import { TransitionError } from "@/server/status/visit";

export async function GET() {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  return Response.json(await settingsView(user.businessId), { headers: { "Cache-Control": "no-store" } });
}

const text = z.string().max(500).nullable().optional();
const Body = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("business"),
    name: z.string().max(200).optional(), phone: text, helpEmail: text, etransferEmail: text, website: text, googleReviewUrl: text, mailingAddress: text,
  }),
  TaxInput.extend({ action: z.literal("tax") }),
  SeasonInput.extend({ action: z.literal("season") }),
  z.object({ action: z.literal("automations"), toggles: z.partialRecord(z.enum(Object.keys(SETTING_LABELS) as [ToggleKey, ...ToggleKey[]]), z.boolean()) }),
]);

export async function POST(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Bad request" }, { status: 400 });
  try {
    if (b.data.action === "business") {
      const { name, phone, helpEmail, etransferEmail, website, googleReviewUrl, mailingAddress } = b.data;
      await saveBusinessDetails(user, { name, phone, helpEmail, etransferEmail, website, googleReviewUrl, mailingAddress });
    } else if (b.data.action === "tax") {
      await saveTax(user, b.data);
    } else if (b.data.action === "season") {
      await saveSeason(user, b.data);
    } else {
      await saveAutomations(user, { toggles: b.data.toggles });
    }
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    // The only field the details form can get wrong is the name (1 to 80 characters), as on the web.
    if (e instanceof z.ZodError) return Response.json({ error: "Give the business a name, up to 80 characters" }, { status: 400 });
    throw e;
  }
  revalidatePath("/", "layout");
  return Response.json(await settingsView(user.businessId));
}
