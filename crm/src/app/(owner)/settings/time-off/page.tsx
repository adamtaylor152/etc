// Settings › Time off & closed days: everyone's, and days nobody works.
import { requireOwner } from "@/server/auth";
import { SettingsBody } from "@/components/settings/page";
import { TimeOffForm, TimeOffTable } from "@/components/settings/time-off";
import { Card } from "@/components/ui";
import { todayLocal, toDbDate } from "@/server/dates";
import { businessId, db } from "@/server/db";

export const metadata = { title: "Time off & closed days" };

export default async function TimeOffSettings({ searchParams }: PageProps<"/settings/time-off">) {
  await requireOwner();
  const sp = await searchParams;
  const bid = await businessId();
  const [users, offs] = await Promise.all([
    db.user.findMany({ where: { businessId: bid }, orderBy: { createdAt: "asc" } }),
    db.timeOff.findMany({ where: { businessId: bid, endDate: { gte: toDbDate(todayLocal()) } }, orderBy: { startDate: "asc" } }),
  ]);
  return (
    <SettingsBody title="Time off & closed days" sub="Who is away and days nobody works. It shows on the schedule and in Find a time." sp={sp}>
      <Card>
        <TimeOffTable offs={offs} users={users} back="/settings/time-off" />
        <TimeOffForm users={users} back="/settings/time-off" />
      </Card>
    </SettingsBody>
  );
}
