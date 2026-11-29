// One call the phone assistant took: its summary and what was said.
import Link from "next/link";
import { notFound } from "next/navigation";
import { DetailHeader } from "@/components/detail-header";
import { prettyPhone } from "@/components/phone";
import { Card } from "@/components/ui";
import { requireOwner } from "@/server/auth";
import { prettyDateTime } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { OUTCOMES, type Line } from "@/server/ops/call-summary";
import { clientName } from "@/server/queries";

export const metadata = { title: "Call" };

export default async function Call({ params }: PageProps<"/calls/[id]">) {
  await requireOwner();
  const { id } = await params;
  const call = await db.callLog.findFirst({ where: { id, businessId: await businessId() }, include: { client: true } });
  if (!call) notFound();
  const lines = (call.transcript ?? []) as Line[];
  return (
    <>
      <DetailHeader back={{ href: call.clientId ? `/clients/${call.clientId}?tab=activity` : "/activity", label: "Back" }} title={call.client ? `Call with ${clientName(call.client)}` : `Call from ${prettyPhone(call.from) || "an unknown number"}`} sub={`${prettyDateTime(call.startedAt)} · the phone assistant took it`} />
      <div className="max-w-2xl space-y-4">
        <Card>
          <h2 className="font-semibold">Summary</h2>
          {call.needsFollowUp && <p className="mt-2 text-sm font-semibold text-red-700">Needs follow-up</p>}
          {call.outcome && call.outcome in OUTCOMES && <p className="mt-2 text-sm text-ink-soft">How it ended: {OUTCOMES[call.outcome as keyof typeof OUTCOMES]}</p>}
          <p className="mt-2 whitespace-pre-line text-sm">{call.summary ?? "There’s no summary for this call."}</p>
          <p className="mt-2 text-xs text-ink-soft">Written by AI. The transcript below is what was said.</p>
          {!call.client && call.from && <Link className="mt-1 inline-flex min-h-11 items-center text-sm underline" href={`/messages/n${call.from.replace("+", "")}`}>Text {prettyPhone(call.from)}</Link>}
        </Card>
        <Card>
          <h2 className="font-semibold">Transcript</h2>
          {lines.length ? (
            <dl className="mt-3 space-y-3 text-sm">
              {lines.map((l, i) => <div key={i}><dt className="text-xs font-semibold text-ink-soft">{l.role === "caller" ? "Caller" : "Assistant"}</dt><dd className="whitespace-pre-line">{l.text}</dd></div>)}
            </dl>
          ) : <p className="mt-2 text-sm text-ink-soft">Not here yet. It usually arrives within a few minutes of the call.</p>}
        </Card>
      </div>
    </>
  );
}
