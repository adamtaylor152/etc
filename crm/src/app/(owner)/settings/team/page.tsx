// Settings › People: everyone who can sign in, and how they are doing right now. Each person has a page of their own.
import { requireOwner } from "@/server/auth";
import Link from "next/link";
import { ChevronRight, Phone, Plus } from "lucide-react";
import { prettyPhone } from "@/components/phone";
import { SettingsBody } from "@/components/settings/page";
import { Badge, btn } from "@/components/ui";
import { businessId, db } from "@/server/db";
import { addDays, dateOnly, prettyDate, todayLocal, toDbDate } from "@/server/dates";
import { hm } from "@/server/ops/costing";
import { personName } from "@/server/schedule";
import { toE164 } from "@/server/sms";
import { getSettings } from "@/server/settings";
import { weekMinutes } from "@/server/ops/team";

export const metadata = { title: "People" };

export default async function People({ searchParams }: PageProps<"/settings/team">) {
  await requireOwner();
  const sp = await searchParams;
  const bid = await businessId(), today = todayLocal();
  const [users, on, off, week, settings] = await Promise.all([
    db.user.findMany({ where: { businessId: bid }, orderBy: [{ active: "desc" }, { role: "asc" }, { createdAt: "asc" }] }),
    db.timeEntry.findMany({ where: { businessId: bid, endedAt: null }, select: { userId: true } }),
    db.timeOff.findMany({ where: { businessId: bid, startDate: { lte: toDbDate(today) }, endDate: { gte: toDbDate(today) } } }),
    weekMinutes(bid),
    getSettings(db, bid),
  ]);
  const closed = off.some((o) => !o.userId);
  return (
    <SettingsBody title="People" sub="Everyone here signs in with an email link and can be given visits and tasks. Open someone to change their profile, hours, phone or access." sp={sp}
      actions={<Link href="/settings/team/new" className={btn("primary")}><Plus className="-ml-1 size-4" aria-hidden />Add someone</Link>}>
      <ul className="divide-y divide-line-soft overflow-hidden rounded-xl border border-line bg-white shadow-card">
        {users.map((u) => {
          const clocked = on.some((e) => e.userId === u.id), away = closed || off.find((o) => o.userId === u.id);
          return (
            <li key={u.id}>
              <Link href={`/settings/team/${u.id}`} className="group flex min-h-16 items-center gap-3 px-4 py-3 hover:bg-tint">
                <span className={`grid size-10 shrink-0 place-items-center rounded-full text-sm font-semibold text-white ${u.active ? "" : "opacity-50"}`} style={{ background: u.color }} aria-hidden>{personName(u).slice(0, 1).toUpperCase()}</span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="font-semibold">{personName(u)}</span>
                    <Badge tone={u.role === "OWNER" ? "blue" : "gray"}>{u.role === "OWNER" ? "Owner" : "Crew"}</Badge>
                    {!u.active ? <Badge tone="amber">Not active</Badge> : clocked ? <Badge tone="green">On the clock</Badge> : away ? <Badge tone="amber">{away === true ? "Closed today" : `Back ${prettyDate(addDays(dateOnly(away.endDate)!, 1))}`}</Badge> : null}
                  </span>
                  <span className="mt-0.5 block text-sm text-ink-soft [overflow-wrap:anywhere]">{u.email}{u.phone && <span className="whitespace-nowrap tabular-nums max-sm:block sm:before:content-['_·_']">{prettyPhone(u.phone)}</span>}</span>
                </span>
                {u.active && toE164(u.phone) && settings.callUserIds.includes(u.id) && <span title="Their phone rings for business calls" className="hidden shrink-0 text-ink-soft sm:block"><Phone className="size-4" aria-hidden /><span className="sr-only">Their phone rings for business calls</span></span>}
                <span className="hidden w-20 shrink-0 text-right text-sm tabular-nums sm:block"><span className="block font-semibold">{hm(week.get(u.id) ?? 0)}</span><span className="block text-xs text-ink-soft">this week</span></span>
                <ChevronRight className="size-4 shrink-0 text-ink-faint" aria-hidden />
              </Link>
            </li>
          );
        })}
      </ul>
    </SettingsBody>
  );
}
