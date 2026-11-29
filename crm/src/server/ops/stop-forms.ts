// A stop's checklist and signature as the crew's phone keeps them, so both can be filled in with no signal and what's
// left before Done worked out again on the phone. Pure (no database): the route runner uses it too.
export type Answers = Record<string, string | boolean | number | null>;
export type FormItem = { id: string; label: string; type: "CHECKBOX" | "YESNO" | "TEXT" | "NUMBER" | "PHOTO"; required: boolean };
/** `photos`: the ids of the photo items that have theirs. */
export type StopChecklist = { name: string; items: FormItem[]; answers: Answers; photos: string[] };
type Forms = { checklist?: StopChecklist | null; sign?: string | null; needs?: string | null };

/** Labels of required items still unanswered. A PHOTO item counts as done once a photo with its tag is on the visit. Pure, unit-tested. */
export function missingRequired(items: FormItem[], answers: Answers, photoTags: string[]) {
  return items.filter((i) => i.required).filter((i) => {
    if (i.type === "PHOTO") return !photoTags.includes(`checklist:${i.id}`);
    const a = answers[i.id];
    if (i.type === "CHECKBOX") return a !== true;
    if (i.type === "YESNO") return a !== "yes" && a !== "no";
    return a === null || a === undefined || String(a).trim() === "";
  }).map((i) => i.label);
}
export const missingAt = (c: StopChecklist) => missingRequired(c.items, c.answers, c.photos.map((id) => `checklist:${id}`));

/** Only the answers touched on this phone are sent: its copy of the rest may be hours old, and must not overwrite what
 *  the office or another phone saved since. Pure, unit-tested. */
export const touchedAnswers = (answers: Answers, touched: Iterable<string>): Answers => { const ids = new Set(touched); return Object.fromEntries(Object.entries(answers).filter(([id]) => ids.has(id))); };

/**
 * The answers changed on a whole-form checklist page (the crew's stop page, the owner's visit page): each item's input
 * a_<id> against w_<id>, what the page showed when it was opened. The rest isn't sent, so a page left open doesn't undo
 * what a phone saved since. No w_<id> (an older page still open): sent as before. Pure, unit-tested.
 */
export function formAnswers(f: FormData): Answers {
  const out: Answers = {};
  for (const id of f.getAll("itemId").map(String)) {
    const type = String(f.get(`t_${id}`) ?? ""), v = f.get(`a_${id}`), was = f.get(`w_${id}`);
    if (was !== null && String(v ?? "") === String(was)) continue;
    out[id] = type === "CHECKBOX" ? v === "on" : type === "NUMBER" ? (v === "" || v === null ? null : Number(v)) : v === null ? null : String(v);
  }
  return out;
}

/** What Done waits for, in words. */
export const needsWords = (list: boolean, sign: boolean) => (list && sign ? "the checklist and the client’s signature" : list ? "the checklist" : sign ? "the client’s signature" : null);

/** The stop with something filled in on this phone (answers saved, the client signed, a checklist photo taken) on top of what the office has. */
export function filled<S extends Forms>(s: S, a: { to?: string; answers?: Answers; photos?: string[] }): S {
  const checklist = s.checklist && { ...s.checklist, answers: { ...s.checklist.answers, ...a.answers }, photos: [...new Set([...s.checklist.photos, ...(a.photos ?? [])])] };
  const sign = a.to === "SIGN" ? null : s.sign;
  return { ...s, checklist, sign, needs: needsWords(!!checklist && missingAt(checklist).length > 0, !!sign) };
}
/** The same for checklist photos still waiting on this phone. */
export const withPhotos = <S extends Forms & { visitId: string }>(stops: S[], waiting: { visitId: string; caption?: string }[]) =>
  stops.map((s) => { const photos = waiting.filter((p) => p.visitId === s.visitId && p.caption?.startsWith("checklist:")).map((p) => p.caption!.slice(10)); return photos.length && s.checklist ? filled(s, { photos }) : s; });
