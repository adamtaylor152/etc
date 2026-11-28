// The phone app's admin screens (owners): Settings (business details, the automation switches, what else is set up)
// and Marketing's campaigns, read-only. Read models only; writes go through ops/settings.ts, as on the web.
import { dateOnly } from "../dates";
import { db } from "../db";
import { parseSettings, automationGroups, SETTING_DAYS, SETTING_LABELS, settingDescription, type Settings, type ToggleKey } from "../settings";
import { smsEnabled } from "../sms";
import { stripeEnabled, tapEnabled } from "../stripe";
import { Audience, audienceClients, Block, campaignQueued } from "./campaigns";

// ---------- settings ----------

/** The numbers that ride beside a switch on the web (edited there), as a line of words. */
function switchDetail(k: ToggleKey, s: Settings, cards: boolean) {
  if (k in SETTING_DAYS) {
    const n = s[SETTING_DAYS[k as keyof typeof SETTING_DAYS]];
    return k === "lateFee" ? `Added ${n} days past due: $${(s.lateFeeCents / 100).toFixed(2)} plus ${s.lateFeeBps / 100}% of what is owing` : `Sent ${n} days after the quote is sent`;
  }
  if (k === "autoPay") return cards ? `Charged ${s.autoPayGraceDays} day${s.autoPayGraceDays === 1 ? "" : "s"} after the invoice email` : "Nothing is charged until card payments are set up.";
  return null;
}

export async function settingsView(businessId: string) {
  const [biz, seasons] = await Promise.all([
    db.business.findUniqueOrThrow({ where: { id: businessId } }),
    db.season.findMany({ where: { businessId }, orderBy: { startsOn: "desc" } }),
  ]);
  const s = parseSettings(biz.settings);
  const cards = stripeEnabled(), texting = smsEnabled();
  return {
    business: {
      name: biz.name, phone: biz.phone, helpEmail: biz.helpEmail, etransferEmail: biz.etransferEmail, website: biz.website,
      googleReviewUrl: biz.googleReviewUrl, mailingAddress: biz.mailingAddress,
    },
    automations: automationGroups().map((g) => ({
      title: g.title,
      switches: g.keys.map((k) => ({ key: k, label: SETTING_LABELS[k][0], description: settingDescription(SETTING_LABELS[k][1], { texting, cards }), on: s[k], detail: switchDetail(k, s, cards) })),
    })),
    tax: { taxRegistered: biz.taxRegistered, taxNumber: biz.taxNumber, taxRatePct: biz.taxRateBps / 100, pricesIncludeTax: biz.pricesIncludeTax, terms: biz.defaultPaymentTerms },
    seasons: seasons.map((x) => ({ id: x.id, name: x.name, startsOn: dateOnly(x.startsOn)!, endsOn: dateOnly(x.endsOn)!, defaultTriggerCm: x.defaultTriggerCm })),
    setUp: { cardPayments: cards, texting, tapToPay: tapEnabled() },
  };
}

// ---------- marketing ----------

/** Campaigns sent by hand (not the win-back / renewal automations), newest first, with the web list's numbers. */
export async function campaignList(businessId: string) {
  const list = await db.campaign.findMany({
    where: { businessId, automation: null }, orderBy: { createdAt: "desc" },
    include: { recipients: { select: { openedAt: true, clickedAt: true } } },
  });
  return {
    campaigns: list.map((c) => ({
      id: c.id, name: c.name, channel: c.channel, status: c.status, preview: c.subject ?? c.smsBody ?? null,
      createdAt: c.createdAt, sentAt: c.sentAt, scheduledFor: c.scheduledFor,
      recipients: c.recipients.length, opened: c.recipients.filter((r) => r.openedAt).length, clicked: c.recipients.filter((r) => r.clickedAt).length,
    })),
  };
}

/** One campaign as the web shows it: content, and once it's no longer a draft its numbers; a draft, who could get it. */
export async function campaignDetail(businessId: string, id: string) {
  const c = await db.campaign.findFirst({ where: { id, businessId, automation: null }, include: { recipients: { select: { status: true, openedAt: true, clickedAt: true } } } });
  if (!c) return null;
  const draft = c.status === "DRAFT";
  const [queued, audience] = await Promise.all([
    draft ? 0 : campaignQueued(businessId, c.id), // still waiting in the outbox
    draft ? audienceClients(businessId, Audience.parse(c.audience), c.channel) : Promise.resolve([]),
  ]);
  const blocks = Block.array().safeParse(c.blocks);
  const r = c.recipients;
  return {
    id: c.id, name: c.name, channel: c.channel, status: c.status, subject: c.subject, smsBody: c.smsBody,
    blocks: c.channel === "EMAIL" && blocks.success ? blocks.data : [],
    createdAt: c.createdAt, sentAt: c.sentAt, scheduledFor: c.scheduledFor,
    stats: draft ? null : { recipients: r.length, sent: r.filter((x) => x.status === "SENT").length, failed: r.filter((x) => x.status === "FAILED").length, opened: r.filter((x) => x.openedAt).length, clicked: r.filter((x) => x.clickedAt).length, queued },
    canReceive: draft ? audience.length : null,
  };
}
