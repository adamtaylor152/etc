// One campaign for the phone app (owners). GET: a draft's fields for the editor and who can get it. POST: save the draft,
// send a test to the owners (email), send it now or schedule it (with the count the owner confirmed), or cancel what
// hasn't gone out yet. Each goes through ops/campaigns.ts (sendCampaign, cancelCampaign), as the web's campaign page does.
import { z } from "zod";
import { currentOwner } from "@/server/auth";
import { campaignDetail } from "@/server/ops/app-admin";
import { appCampaignDraft, appPreviewCampaign, appSaveCampaign, appSendCampaign, appTestCampaign, CampaignFields } from "@/server/ops/app-campaigns";
import { cancelCampaign } from "@/server/ops/campaigns";
import { TransitionError } from "@/server/status/visit";

export async function GET(_req: Request, ctx: RouteContext<"/api/app/owner/campaigns/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const d = await appCampaignDraft(user.businessId, (await ctx.params).id);
  if (!d) return Response.json({ error: "Campaign not found" }, { status: 404 });
  return Response.json(d, { headers: { "Cache-Control": "no-store" } });
}

const Body = z.discriminatedUnion("action", [
  CampaignFields.extend({ action: z.literal("save") }),
  z.object({ action: z.literal("test") }),
  z.object({ action: z.literal("preview") }),
  z.object({ action: z.literal("send"), at: z.iso.datetime({ offset: true }).nullish(), expected: z.number().int().min(0).optional() }),
  z.object({ action: z.literal("cancel") }),
]);

export async function POST(req: Request, ctx: RouteContext<"/api/app/owner/campaigns/[id]">) {
  const user = await currentOwner();
  if (!user) return Response.json({ error: "Sign in again" }, { status: 401 });
  const b = Body.safeParse(await req.json().catch(() => null));
  if (!b.success) return Response.json({ error: "Bad request" }, { status: 400 });
  const id = (await ctx.params).id;
  const a = b.data;
  let result: { queued?: number; days?: number; cancelled?: number } = {};
  try {
    if (a.action === "save") await appSaveCampaign(user, id, a);
    else if (a.action === "preview") return Response.json(await appPreviewCampaign(user, id));
    else if (a.action === "test") result = await appTestCampaign(user, id);
    else if (a.action === "send") result = await appSendCampaign(user, id, { at: a.at ? new Date(a.at) : null, expected: a.expected });
    else result = { cancelled: await cancelCampaign(user, id) };
  } catch (e) {
    if (e instanceof TransitionError) return Response.json({ error: e.message }, { status: 409 });
    throw e;
  }
  const d = await campaignDetail(user.businessId, id);
  if (!d) return Response.json({ error: "Campaign not found" }, { status: 404 });
  return Response.json({ ...d, ...result });
}
