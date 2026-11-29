// The schedule: visits, tasks, events and assessments on one calendar.
import { requireOwner } from "@/server/auth";
import { ScheduleCalendar } from "@/components/calendar";
import { ScheduleTabs } from "@/components/schedule-tabs";
import Link from "next/link";
import { addDays, dateOnly, toDbDate, todayLocal } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { calendarItems, KIND_COLOR, personName, team } from "@/server/schedule";

export const metadata = { title: "Schedule" };

export default async function Schedule({ searchParams }: PageProps<"/schedule">) {
  await requireOwner();
  const { person } = await searchParams; // one person, from their page
  const bid = await businessId();
  const [{ items, unscheduled }, active, offs, one] = await Promise.all([
    calendarItems(bid, undefined, undefined, typeof person === "string" ? person : undefined), team(bid),
    db.timeOff.findMany({ where: { businessId: bid, endDate: { gte: toDbDate(addDays(todayLocal(), -62)) } } }),
    typeof person === "string" ? db.user.findFirst({ where: { id: person, businessId: bid } }) : null,
  ]);
  const who = one && { id: one.id, name: personName(one), color: one.color };
  const people = who && !active.some((p) => p.id === who.id) ? [...active, who] : active; // someone who has left, from their page
  const off = offs.filter((o) => !o.userId || people.some((p) => p.id === o.userId)).map((o) => ({ id: o.id, userId: o.userId, from: dateOnly(o.startDate)!, to: addDays(dateOnly(o.endDate)!, 1), title: o.userId ? `${people.find((p) => p.id === o.userId)?.name ?? "Someone"} off` : "Closed" }));
  return (
    <>
      <ScheduleTabs active="/schedule" />
      {who && <p className="mb-4 text-sm text-ink-soft">Showing <Link href={`/settings/team/${who.id}`} className="font-semibold text-blue hover:text-blue-deep">{who.name}</Link>. <Link href="/schedule" className="font-semibold text-blue hover:text-blue-deep">Show everyone</Link></p>}
      <ScheduleCalendar key={who?.id ?? "all"} items={items} unscheduled={unscheduled} team={people} colors={KIND_COLOR} initialDate={todayLocal()} initialPerson={who?.id ?? ""} off={off} />
    </>
  );
}
