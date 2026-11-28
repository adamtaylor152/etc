// The phone app's new campaign (owners). GET: the audience choices (tags, communities) and what sending needs. POST
// "count": who could get an audience on a channel (consent checked), before anything is saved. POST "create": a draft
// (nothing is sent). Writes go through ops/campaigns.ts, so consent, unsubscribe and quiet hours are the web's.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { appCampaignDraft, appCreateCampaign, AppAudience, audienceCount, CampaignFields, campaignSetup } from "@/server/ops/app-campaigns";
import { TransitionError } from "@/server/status/visit";

export async function GET() {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  return Response.json(await campaignSetup(user.businessId), { headers: { "Cache-Control": "no-store" } });
}

const Channel = z.enum(["EMAIL", "SMS"]);
const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("count"), channel: Channel, audience: AppAudience }),
  CampaignFields.extend({ action: z.literal("create"), channel: Channel }),
]);

export async function POST(req: Request) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Bad request" }, { status: 400 });
  const a = b.data;
  if (a.action === "count") return Response.json(await audienceCount(user.businessId, a.audience, a.channel));
  try {
    const id = await appCreateCampaign(user, a.channel, a);
    return Response.json(await appCampaignDraft(user.businessId, id));
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
}
