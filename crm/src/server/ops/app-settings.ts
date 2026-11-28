// The phone app's further Settings screens (owners): the numbers beside the switches, the schedule, routes, custom
// fields and message wording. A read model; writes go through ops/settings.ts, ops/fields.ts, ops/wording.ts and routes.ts.
import { fieldDefs, FIELD_TYPES } from "../custom-fields";
import { db } from "../db";
import { samples } from "../email/samples";
import { templates } from "../email/templates";
import { allowedVars, EMAIL_META, GROUPS, SMS_META, VAR_HELP, type EmailKey, type SmsKey } from "../email/wording";
import { parseSettings } from "../settings";

const vars = (k: string) => allowedVars(k).map((name) => ({ name, help: VAR_HELP[name] ?? "" }));

export async function moreSettings(businessId: string) {
  const [biz, fields, communities, overrides] = await Promise.all([
    db.business.findUniqueOrThrow({ where: { id: businessId }, select: { settings: true } }),
    fieldDefs(businessId),
    db.serviceCommunity.findMany({ where: { businessId, active: true }, include: { community: true }, orderBy: [{ sortOrder: "asc" }, { communityCode: "asc" }] }),
    db.emailTemplateOverride.findMany({ where: { businessId, enabled: true } }),
  ]);
  const s = parseSettings(biz.settings), own = new Map(overrides.map((o) => [o.template, o])), sample = samples();
  return {
    numbers: { quoteFollowUpDays: s.quoteFollowUpDays, quoteFollowUp2Days: s.quoteFollowUp2Days, lateFeeDays: s.lateFeeDays, lateFeeCents: s.lateFeeCents, lateFeeBps: s.lateFeeBps, autoPayGraceDays: s.autoPayGraceDays },
    schedule: { reminderDaysBefore: s.reminderDaysBefore, reminderHour: s.reminderHour, windows: s.arrivalWindows },
    route: { serviceMinutes: s.serviceMinutes, communities: communities.map((x) => ({ code: x.communityCode, name: x.community.name })) },
    fieldTypes: FIELD_TYPES,
    fields: fields.map((f) => ({ id: f.id, name: f.name, appliesTo: f.appliesTo, type: f.type, options: f.options, showCrew: f.showCrew, archived: !!f.archivedAt })),
    quickReplies: s.quickReplies,
    messages: GROUPS.flatMap((group) => [
      ...(Object.keys(EMAIL_META) as EmailKey[]).filter((k) => EMAIL_META[k].group === group).map((k) => {
        const o = own.get(k);
        return {
          key: k, kind: "EMAIL" as const, group, label: EMAIL_META[k].label, trigger: EMAIL_META[k].trigger, changed: !!o, vars: vars(k), closing: "closing" in EMAIL_META[k],
          standard: (templates[k].subject as (p: object) => string)(sample[k].props), subject: o?.subject ?? "", intro: o?.intro ?? "", closingText: o?.closing ?? "", body: "",
        };
      }),
      ...(Object.keys(SMS_META) as SmsKey[]).filter((k) => SMS_META[k].group === group).map((k) => {
        const o = own.get(k);
        return {
          key: k, kind: "TEXT" as const, group, label: SMS_META[k].label, trigger: SMS_META[k].trigger, changed: !!o, vars: vars(k), closing: false,
          standard: SMS_META[k].text as string, subject: "", intro: "", closingText: "", body: o?.body ?? "",
        };
      }),
    ]),
  };
}
