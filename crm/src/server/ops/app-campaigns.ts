// The phone app's campaign screens (owners): write a draft (email or text, an audience the web offers), see who can get
// it, send it now or at a time, cancel one that hasn't all gone out. Every write goes through ops/campaigns.ts
// (createCampaign, saveCampaignDraft, sendCampaign, cancelCampaign), so consent (CASL), unsubscribe links, SMS opt-in,
// quiet hours and the daily email pacing are the web's. An email's body here is the web's plain "text" block.
import { z } from "zod";
import { db } from "@/server/db";
import { renderMessage } from "@/server/email/outbox";
import { env } from "@/server/env";
import { smsEnabled } from "@/server/sms";
import { TransitionError } from "@/server/status/visit";
import { Audience, audienceClients, Block, CAMPAIGN_EMAILS_PER_DAY, createCampaign, saveCampaignDraft, sendCampaign } from "./campaigns";

type Actor = { id: string; businessId: string };
type Channel = "EMAIL" | "SMS";

/** The audience filters, as the web's "Who gets it" (lists capped so a body can't be huge). */
export const AppAudience = Audience.extend({
  tags: z.array(z.string().max(60)).max(100).default([]), communities: z.array(z.string().max(40)).max(400).default([]), service: z.string().max(100).default(""),
  lastVisitBefore: z.union([z.iso.date(), z.literal("")]).default(""), lastVisitAfter: z.union([z.iso.date(), z.literal("")]).default(""),
});

/** What the app writes: an email's `blocks` (or, from an older app, `body` as one text block); a text message's `body`. */
export const CampaignFields = z.object({
  name: z.string().max(120).optional(), subject: z.string().max(200).optional(), body: z.string().max(4000).optional(), blocks: z.array(Block).max(30).optional(), audience: AppAudience.optional(),
});
export type CampaignFields = z.infer<typeof CampaignFields>;

/** An email's body as the app edits it: only when every block is plain text (else null: headings, buttons are edited on the web). Pure. */
export const bodyOf = (blocks: Block[]) => (blocks.every((b) => b.type === "text") ? blocks.map((b) => b.text).join("\n\n") : null);
const blocksFor = (body: string): Block[] => (body.trim() ? [{ type: "text", text: body.trim(), url: "" }] : []);

/** Who can get it now (consent checked per channel), and over how many days the emails go out. */
export async function audienceCount(businessId: string, audience: Audience, channel: Channel) {
  const n = (await audienceClients(businessId, audience, channel)).length;
  return { count: n, days: channel === "EMAIL" ? Math.max(1, Math.ceil(n / CAMPAIGN_EMAILS_PER_DAY)) : 1 };
}

/** The new-campaign screen's choices: the tags and communities the web lists, and what sending needs. */
export async function campaignSetup(businessId: string) {
  const [tagRows, communities, biz] = await Promise.all([
    db.client.findMany({ where: { businessId }, select: { tags: true } }),
    db.serviceCommunity.findMany({ where: { businessId, active: true }, include: { community: true } }),
    db.business.findUniqueOrThrow({ where: { id: businessId }, select: { mailingAddress: true } }),
  ]);
  return {
    tags: [...new Set(tagRows.flatMap((t) => t.tags))].sort(),
    communities: communities.map((x) => ({ code: x.communityCode, name: x.community.name })).sort((a, b) => a.name.localeCompare(b.name)),
    texting: smsEnabled(), mailingAddress: !!biz.mailingAddress, emailsPerDay: CAMPAIGN_EMAILS_PER_DAY,
  };
}

/** One campaign as the app's editor reads it: its fields, whether the body is editable here, and who can get it. */
export async function appCampaignDraft(businessId: string, id: string) {
  const c = await db.campaign.findFirst({ where: { id, businessId, automation: null } });
  if (!c) return null;
  const blocks = (Array.isArray(c.blocks) ? c.blocks : []) as Block[];
  const audience = Audience.parse(c.audience);
  const body = c.channel === "EMAIL" ? bodyOf(blocks) : c.smsBody ?? "";
  return {
    id: c.id, name: c.name, channel: c.channel, status: c.status, subject: c.subject, blocks: c.channel === "EMAIL" ? blocks : [], body: body ?? "", bodyEditable: c.status === "DRAFT" && body !== null,
    audience, ...(c.status === "DRAFT" ? await audienceCount(businessId, audience, c.channel) : { count: null, days: null }),
  };
}

function contentOf(channel: Channel, f: CampaignFields) {
  return {
    name: f.name, audience: f.audience,
    ...(channel === "EMAIL" ? { subject: f.subject, ...(f.blocks ? { blocks: f.blocks } : f.body !== undefined ? { blocks: blocksFor(f.body) } : {}) } : { smsBody: f.body }),
  };
}

/** A new draft from the app. A text needs texting set up, as sending does. */
export async function appCreateCampaign(user: Actor, channel: Channel, f: CampaignFields) {
  if (channel === "SMS" && !smsEnabled()) throw new TransitionError("Texting isn't set up");
  const c = await createCampaign(user, { name: f.name, channel, blocks: channel === "EMAIL" ? f.blocks ?? blocksFor(f.body ?? "") : [] });
  await saveCampaignDraft(user, c.id, contentOf(channel, f));
  return c.id;
}

/** Save a draft from the app. An email whose content has headings or buttons keeps it: its body is edited on the web. */
export async function appSaveCampaign(user: Actor, id: string, f: CampaignFields) {
  const c = await db.campaign.findFirst({ where: { id, businessId: user.businessId, automation: null } });
  if (!c) throw new TransitionError("That campaign is gone");
  if (c.channel === "EMAIL" && !f.blocks && f.body !== undefined && bodyOf((Array.isArray(c.blocks) ? c.blocks : []) as Block[]) === null) {
    throw new TransitionError("This email has headings or buttons: edit its content on the web");
  }
  await saveCampaignDraft(user, id, contentOf(c.channel, f));
}

/** An email campaign as a client would get it (as "send a test" does), without sending anything. */
export async function appPreviewCampaign(user: Actor & { email: string }, id: string) {
  const c = await db.campaign.findFirst({ where: { id, businessId: user.businessId, channel: "EMAIL" } });
  if (!c) throw new TransitionError("That campaign is gone");
  const m = await renderMessage({ template: "campaign.email", props: { campaignId: c.id, recipientId: "test", clientId: "" }, businessId: user.businessId, to: user.email });
  return { html: m.html, subject: c.subject };
}

/**
 * Send now (no `at`) or schedule. `expected` is the count the owner confirmed: if the audience has changed since, nothing
 * is sent and the new count comes back in the message. A time already past is refused, never quietly sent now.
 */
export async function appSendCampaign(user: Actor, id: string, opts: { at?: Date | null; expected?: number }) {
  const c = await db.campaign.findFirst({ where: { id, businessId: user.businessId, automation: null } });
  if (!c) throw new TransitionError("That campaign is gone");
  if (c.status !== "DRAFT") throw new TransitionError("This campaign was already sent or scheduled");
  if (opts.at && opts.at.getTime() <= Date.now()) throw new TransitionError("Pick a time in the future, or send it now");
  if (opts.expected !== undefined) {
    const { count } = await audienceCount(user.businessId, Audience.parse(c.audience), c.channel);
    if (count !== opts.expected) throw new TransitionError(`Who can get it changed: ${count} ${count === 1 ? "client" : "clients"} now. Check and send again.`);
  }
  return sendCampaign(user, id, { at: opts.at ?? null });
}

/** A test copy to the owners' inboxes (emails only, as on the web). */
export async function appTestCampaign(user: Actor, id: string) {
  const c = await db.campaign.findFirst({ where: { id, businessId: user.businessId, automation: null }, select: { channel: true } });
  if (!c) throw new TransitionError("That campaign is gone");
  if (c.channel !== "EMAIL") throw new TransitionError("Tests are for emails");
  return sendCampaign(user, id, { testTo: env.ownerEmails });
}
