// Snow at an address since it was last cleared, for the crew's "check the depth" reminder. An estimate to prompt a
// measurement, never a charge: a visit's deep-snow price goes only by the depth entered for that visit. Pure, unit-tested.
import { DAY, snowBetween, type SnowHour } from "./days";

/** A storm that was started: when, when it ended (null: still going), its depth (measured, else forecast), its hourly log. */
export type StormSnow = { activatedAt: Date; endedAt: Date | null; cm: number | null; log: SnowHour[] };
/** Storms that ended longer ago than this aren't counted: that snow has been driven on, melted or cleared by someone else. */
export const SINCE_DAYS = 3;

/**
 * What is summed, over the storms that ended (or are still going) within the last SINCE_DAYS days and after the last
 * clearing: a storm the address hasn't been cleared in counts its whole depth; one it was cleared during counts only
 * what its hourly log says fell after that clearing. `periods`: the 24-hour periods of those storms with no service.
 */
export function snowSinceCleared(storms: StormSnow[], clearedAt: Date | null, now: Date): { cm: number; periods: number } {
  let cm = 0, periods = 0;
  for (const s of storms) {
    const end = Math.min(s.endedAt?.getTime() ?? Infinity, now.getTime()), from = s.activatedAt.getTime(), cleared = clearedAt?.getTime() ?? 0;
    if (!s.cm || from > end || end < now.getTime() - SINCE_DAYS * DAY || cleared >= end) continue;
    if (cleared < from) { cm += s.cm; periods += Math.max(1, Math.ceil((end - from) / DAY)); }
    else { cm += snowBetween(s.log, cleared, end); periods += Math.floor((end - cleared) / DAY); }
  }
  return { cm: Math.round(cm), periods };
}

/**
 * Whether a stop gets the reminder: clearly more than one ordinary snowfall. Either the snow spans more than one 24-hour
 * period with no service; or the stop isn't on a storm that's going (so it has no storm depth to be priced by) and the
 * snow is past the first deep-snow depth. A stop on today's storm alone is priced by that storm's depth, as it always was.
 */
export function depthCheck(since: { cm: number; periods: number }, o: { firstTierCm: number | null; inStormNow: boolean }) {
  return since.cm >= 1 && (since.periods >= 2 || (!o.inStormNow && o.firstTierCm != null && since.cm > o.firstTierCm));
}
