import { getSettings } from "@/server/settings";
import { requireOwner } from "@/server/auth";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DetailHeader } from "@/components/detail-header";
import { TaskForm } from "@/components/task-form";
import { Check } from "lucide-react";
import { Badge, Button } from "@/components/ui";
import { dateOnly } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { clientName } from "@/server/queries";
import { team } from "@/server/schedule";
import { taskDone } from "../../schedule-actions";

export const metadata = { title: "Task" };
const hm = (d: Date | null) => (d ? d.toLocaleTimeString("en-CA", { timeZone: "America/Edmonton", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) : "");

export default async function TaskPage({ params, searchParams }: PageProps<"/tasks/[id]">) {
  await requireOwner();
  const { id } = await params;
  const sp = await searchParams;
  const bid = await businessId();
  const t = await db.task.findFirst({ where: { id, businessId: bid }, include: { assignees: true } });
  if (!t) notFound();
  const [client, people] = await Promise.all([t.clientId ? db.client.findFirst({ where: { id: t.clientId, businessId: bid } }) : null, team(bid)]);
  const asked = /^Assessment: request #(\d+)$/.exec(t.title);
  const request = asked ? await db.request.findFirst({ where: { businessId: bid, number: Number(asked[1]) }, select: { id: true, number: true } }) : null;
  const back = typeof sp.back === "string" ? sp.back : "/tasks";
  return (
    <>
      <DetailHeader back={{ href: back, label: "Back" }} kind={t.kind === "EVENT" ? "Event" : "Task"} status={t.completedAt ? <Badge tone="green">Done</Badge> : t.seriesId ? <Badge>Repeats</Badge> : undefined} title={t.title}
        actions={<form action={taskDone}><input type="hidden" name="id" value={t.id} /><input type="hidden" name="done" value={t.completedAt ? "0" : "1"} /><Button variant="secondary">{!t.completedAt && <Check className="size-4" strokeWidth={1.75} aria-hidden />}{t.completedAt ? "Mark not done" : "Mark done"}</Button></form>} />
      {request && <p className="mb-4 text-sm"><Link href={`/requests/${request.id}`} className="font-semibold text-blue hover:text-blue-deep">Open request #{request.number}</Link></p>}
      <TaskForm windows={(await getSettings(db, bid)).arrivalWindows} back={back} team={people} client={client && { id: client.id, name: clientName(client) }}
        d={{ id: t.id, kind: t.kind, title: t.title, instructions: t.instructions ?? "", clientId: t.clientId ?? "", jobId: t.jobId ?? "", date: dateOnly(t.date) ?? "",
          startTime: t.allDay ? "" : hm(t.startAt), endTime: t.allDay ? "" : hm(t.endAt), allDay: t.allDay, repeat: t.repeat ?? "", assigneeIds: t.assignees.map((a) => a.userId), series: !!t.seriesId }} />
    </>
  );
}
