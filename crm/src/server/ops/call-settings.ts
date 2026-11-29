// Who rings, and what the assistant may do: the owner's choices on Settings › Calls and Settings › Phone assistant.
import type { Db } from "../db";
import { db } from "../db";
import { localParts } from "../availability";
import { clientName } from "../queries";
import { AI_CAN, getSettings, type Settings } from "../settings";
import { smsFrom, toE164 } from "../sms";
import { TransitionError } from "../status/visit";
import { patchSettings } from "./settings";

export type Phone = { name: string; to: string };
export const MAX_PHONES = 8;

/** Are people's own phones rung at this hour? A range can run past midnight (22 to 6). Pure, unit-tested. */
export function inHours(s: Pick<Settings, "callFromHour" | "callToHour">, at = new Date()) {
  const h = localParts(at).min / 60;
  return s.callFromHour < s.callToHour ? h >= s.callFromHour && h < s.callToHour : h >= s.callFromHour || h < s.callToHour;
}

/** The phones that ring for a call to the office now (not the browsers): the chosen team members' and the other numbers. */
export async function officePhones(businessId: string, at = new Date(), tx: Db = db): Promise<Phone[]> {
  const s = await getSettings(tx, businessId);
  if (!inHours(s, at)) return [];
  const team = s.callUserIds.length ? await tx.user.findMany({ where: { businessId, id: { in: s.callUserIds }, active: true }, orderBy: { createdAt: "asc" } }) : [];
  const all: Phone[] = [...team.flatMap((u) => { const to = toE164(u.phone); return to ? [{ name: u.name || u.email.split("@")[0], to }] : []; }), ...s.callNumbers.map((n) => ({ name: n.name, to: n.number }))];
  return all.filter((p, i) => p.to !== smsFrom() && all.findIndex((q) => q.to === p.to) === i).slice(0, MAX_PHONES);
}

type Owner = { id: string; businessId: string };
/** Settings › Calls. Numbers are typed any way people type them; a row with neither name nor number is dropped. */
export async function saveCallRouting(user: Owner, d: {
  browsers: boolean; userIds: string[]; numbers: { name: string; number: string }[]; ringSeconds: string; fromHour: string; toHour: string; noAnswer: string; message: string; office: string;
}) {
  const team = new Set((await db.user.findMany({ where: { businessId: user.businessId, active: true }, select: { id: true } })).map((u) => u.id));
  const numbers = d.numbers.map((n) => ({ name: n.name.trim(), number: n.number.trim() })).filter((n) => n.name || n.number).map((n) => ({ name: n.name, number: toE164(n.number) ?? n.number }));
  if (numbers.some((n) => n.number === smsFrom())) throw new TransitionError("That’s the number people call. Pick another phone.");
  if (d.fromHour === d.toHour) throw new TransitionError("The hours have to start and end at different times");
  if (d.userIds.filter((id) => team.has(id)).length + numbers.length > MAX_PHONES) throw new TransitionError(`Up to ${MAX_PHONES} phones ring at once. Turn some off`);
  return patchSettings(user, {
    callBrowsers: d.browsers ? "on" : "off", callUserIds: d.userIds.filter((id) => team.has(id)), callNumbers: numbers, callRingSeconds: d.ringSeconds,
    callFromHour: d.fromHour, callToHour: d.toHour, callNoAnswer: d.noAnswer, callMessage: d.message, callOffice: d.office,
  });
}

/** Settings › Phone assistant: whether it answers, how it opens, anything extra to know, and what it may do. */
export const saveAssistant = (user: Owner, d: { on: boolean; known: string; fresh: string; snow: boolean; extra: string; can: string[] }) =>
  patchSettings(user, { aiAnswers: d.on ? "on" : "off", aiGreetKnown: d.known, aiGreetNew: d.fresh, aiSnow: d.snow ? "on" : "off", aiExtra: d.extra, aiOff: AI_CAN.filter((c) => !d.can.includes(c)) });

/** What each tool needs the assistant to be allowed to do. Looking things up is always allowed. */
export const TOOL_NEEDS: Record<string, (typeof AI_CAN)[number]> = { book: "book", add_on: "book", open_times: "book", move_visit: "move", reschedule_times: "move", redo_times: "redo", book_redo: "redo", text_link: "link", photo_link: "photos", change_plan: "change", cancel_visit: "change" };
export const notAllowed = (s: Pick<Settings, "aiOff">, tool: string) =>
  TOOL_NEEDS[tool] && s.aiOff.includes(TOOL_NEEDS[tool]) ? { error: "You can't do that on calls or texts right now. Offer request_callback instead." } : null;
export const callerName = (c: Parameters<typeof clientName>[0] | null) => (c ? clientName(c) : "a new caller");

/** One person's own phone, from their page: rings for business calls or not. */
export async function setPersonRings(user: Owner, userId: string, on: boolean) {
  const u = await db.user.findFirst({ where: { id: userId, businessId: user.businessId, active: true }, select: { phone: true } });
  if (!u) throw new TransitionError("They aren't active");
  if (on && !toE164(u.phone)) throw new TransitionError("Add a Canadian or US phone number first");
  const reach = new Set((await db.user.findMany({ where: { businessId: user.businessId, active: true, phone: { not: null } }, select: { id: true } })).map((x) => x.id));
  return patchSettings(user, (now) => { // worked out under the settings lock: two people switched at once both stay
    const ids = now.callUserIds.filter((x) => x !== userId);
    if (on && ids.filter((x) => reach.has(x)).length + now.callNumbers.length >= MAX_PHONES) throw new TransitionError(`Up to ${MAX_PHONES} phones ring at once. Turn one off first`);
    return { callUserIds: on ? [...ids, userId] : ids };
  });
}
