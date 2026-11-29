// Storm mode: how the route is going and roughly when we'll reach a caller, while a storm is being worked.
import { db } from "../db";
import { routeEtas, routeVisits } from "../routing";
import { clock } from "../routing/eta";
import { getSettings } from "../settings";

/** Added to the real number of stops ahead (travel buffer, owner's call), so it's always said as "up to". */
export const STOP_BUFFER = 5;
const HOUR = 3_600_000, OPEN = new Set(["SCHEDULED", "EN_ROUTE", "IN_PROGRESS"]);

type Mine = { where: string; state: string; ahead: number; window: { from: Date; to: Date } | null };
/** What a caller is told. Pure, unit-tested. */
export function stormWords(o: { total: number; done: number; mine: Mine[] }) {
  const pct = Math.round((o.done / Math.max(1, o.total)) * 10) * 10;
  const progress = `We're out clearing snow right now, and this round is ${o.done ? `about ${Math.min(90, Math.max(10, pct))} percent done` : "just getting started"}.`;
  const lines = o.mine.map((m) => {
    const at = o.mine.length > 1 ? `For ${m.where}, ` : "";
    const cap = (s: string) => (at ? at + s : s[0].toUpperCase() + s.slice(1));
    if (m.state === "IN_PROGRESS") return cap("the crew is there now.");
    if (m.state === "EN_ROUTE") return cap("the crew is on the way to you now.");
    if (m.state === "COMPLETED") return cap("you've already been cleared this round.");
    if (!OPEN.has(m.state)) return cap("we weren't able to clear it this round, so ask me to have someone call you back.");
    return cap(`there are up to ${m.ahead + STOP_BUFFER} stops ahead of you${m.window ? `, so expect us roughly between ${clock(m.window.from)} and ${clock(m.window.to)}` : ""}.`);
  });
  return [progress, ...lines].join(" ");
}

/** The storm being worked, in words, for this client (or just the progress for anyone else). Null when there isn't one. */
export async function stormStatus(businessId: string, clientId: string | null, now = new Date(), place = (formatted: string) => formatted.split(",")[0]): Promise<string | null> {
  const ev = await db.snowEvent.findFirst({ where: { businessId, status: "ACTIVE" }, orderBy: { activatedAt: "desc" } });
  if (!ev) return null;
  const { visits } = await routeVisits(businessId, { state: { not: "CANCELLED" }, snowEventId: ev.id });
  const round = visits.filter((v) => OPEN.has(v.state) || v.pushNumber === ev.pushCount);
  // Nothing left, or a storm somebody forgot to finish: not in storm mode.
  const moved = Math.max(ev.activatedAt?.getTime() ?? 0, ...visits.map((v) => Math.max(v.enRouteAt?.getTime() ?? 0, v.completedAt?.getTime() ?? 0)));
  if (!round.some((v) => OPEN.has(v.state)) || now.getTime() - moved > 24 * HOUR) return null;

  const own = clientId ? round.filter((v) => v.job.client.id === clientId) : [];
  const serviceMin = (await getSettings(db, businessId)).serviceMinutes;
  const mine: Mine[] = [];
  for (const v of own) {
    const chain = round.filter((x) => (x.assignees[0]?.userId ?? "") === (v.assignees[0]?.userId ?? "")); // one person's route, in order
    const todo = chain.slice(0, chain.indexOf(v) + 1).filter((x) => OPEN.has(x.state));
    let window: Mine["window"] = null;
    // A time only once the crew has set off, and only from real road times (never the straight-line guess).
    // ponytail: driven from the route's start point, not where the crew is right now; the buffer covers it.
    if (v.state === "SCHEDULED" && chain.some((x) => x.state !== "SCHEDULED")) {
      const r = await routeEtas(businessId, todo, now);
      const eta = r.road ? r.stops.get(v.id)?.eta : undefined, q = HOUR / 4;
      if (eta) {
        const from = Math.floor(eta.getTime() / q) * q;
        window = { from: new Date(from), to: new Date(from + Math.max(HOUR, Math.ceil((STOP_BUFFER * serviceMin * 60_000) / q) * q)) };
      }
    }
    mine.push({ where: place(v.property.formatted), state: v.state, ahead: todo.filter((x) => x.id !== v.id).length, window });
  }
  return stormWords({ total: round.length, done: round.filter((v) => !OPEN.has(v.state)).length, mine });
}
