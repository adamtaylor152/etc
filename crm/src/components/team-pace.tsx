// The owner's view of each person's pace on a live route: one line a person. (The crew see only their own, on /run.)
import { prettyTime } from "@/server/dates";
import { ON_PACE_WITHIN, PACE_NEEDS } from "@/server/ops/route-pace";
import type { TeamPaceRow } from "@/server/ops/team-pace";

/** `storm`: the rows cover one storm's stops, not the whole day's, so the time is that person's last storm stop. */
export function TeamPace({ rows, storm = false }: { rows: TeamPaceRow[]; storm?: boolean }) {
  const last = storm ? "last storm stop" : "last stop";
  return (
    <>
      <ul className="space-y-1.5 text-sm tabular-nums">
        {rows.map((r) => (
          <li key={r.id} className="flex items-baseline gap-2">
            <span className="size-2.5 shrink-0 translate-y-px rounded-full" style={{ background: r.color }} aria-hidden />
            <span className="min-w-0"><span className="font-semibold">{r.name}</span>{" · "}
              {r.aheadMin == null ? <span className="text-ink-soft">no pace yet</span>
                : r.aheadMin > ON_PACE_WITHIN ? <span className="font-semibold text-emerald-700">{r.aheadMin} min ahead</span>
                : r.aheadMin < -ON_PACE_WITHIN ? <span className="font-semibold text-amber-900">{-r.aheadMin} min behind</span>
                : "on pace"}
              {r.finishAt != null && <> · {last} around {prettyTime(new Date(r.finishAt))}</>}
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-2 max-w-[70ch] text-xs text-ink-soft">Minutes on site against what each stop usually takes (or your goal for it), over the stops each person finished today; shown after {PACE_NEEDS} timed stops. {storm ? "Last storm stop: this storm’s stops left at that pace, plus the driving. Other work the same day isn’t counted, so the Route page for the day can show a later time." : "Last stop: the stops left at that pace, plus the driving."}</p>
    </>
  );
}
