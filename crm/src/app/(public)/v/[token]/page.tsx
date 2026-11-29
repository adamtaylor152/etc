/* eslint-disable @next/next/no-img-element -- private photos/signatures via signed URLs, not optimizable */
// Visit report for the client: before & after photos from one visit (linked from the "all done" email).
import type { Answers, ChecklistItem } from "@/server/ops/checklists";
import { Help, ExpiredLink, PageTitle, tap } from "@/components/public/kit";
import { Badge, Card, Dl } from "@/components/ui";
import { beforeAfter } from "@/server/before-after";
import { carsPlanned, parseOverrides } from "@/server/billing/charges";
import { dateOnly, prettyDate, prettyDateTime } from "@/server/dates";
import { db } from "@/server/db";
import { env } from "@/server/env";
import { signedMediaPath } from "@/server/media";
import { loadForRedo, OPEN_REDO, redoRefusal } from "@/server/ops/redo";
import { getSettings } from "@/server/settings";
import { peekToken } from "@/server/tokens";

export const metadata = { title: { absolute: "Your job report · etc." } };

export default async function VisitReport({ params }: PageProps<"/v/[token]">) {
  const { token } = await params;
  const t = await peekToken(db, token, ["VISIT_REPORT"]);
  if (!t.ok || !t.token.visitId) return <ExpiredLink />;
  const v = await db.visit.findUniqueOrThrow({
    where: { id: t.token.visitId },
    include: { property: true, job: { include: { lineItems: true } }, extras: true, attachments: { where: { deletedAt: null, sharedWithClient: true }, orderBy: { createdAt: "asc" } } },
  });
  const video = await beforeAfter(v, v.attachments.filter((a) => a.mediaType === "IMAGE" && (a.kind === "BEFORE" || a.kind === "AFTER")), { make: false });
  const again = await loadForRedo({ id: v.id });
  const booked = again?.redos.find((r) => OPEN_REDO.includes(r.state));
  const redo = booked ? `Your redo: ${booked.scheduledDate ? prettyDate(dateOnly(booked.scheduledDate)) : "we’ll be in touch with a time"}`
    : (await getSettings(db, v.businessId)).clientRedo && again && !redoRefusal(again, "client") ? "Not happy? Book a free redo" : null;
  const group = (k: string) => v.attachments.filter((a) => a.kind === k);
  const sig = await db.signature.findFirst({ where: { visitId: v.id, kind: "VISIT" }, orderBy: { signedAt: "desc" } });
  const vc = await db.visitChecklist.findUnique({ where: { visitId: v.id } });
  const shown = vc ? (vc.items as ChecklistItem[]).filter((i) => i.showClient && i.type !== "PHOTO") : [];
  const answer = (i: ChecklistItem) => { const a = (vc!.answers as Answers)[i.id]; return i.type === "CHECKBOX" ? (a === true ? "✓ Done" : "—") : i.type === "YESNO" ? (a === "yes" ? "Yes" : a === "no" ? "No" : "—") : a == null || a === "" ? "—" : String(a); };
  const asked = v.state === "COMPLETED" ? carsPlanned(v.job, { ...v, overrides: parseOverrides(v.lineOverrides) }, v.extras) : 0;
  const facts: [string, string | number | null][] = [
    ["Snow", v.depthCm ? `${v.depthCm} cm` : null],
    ["Ice melt", v.state === "COMPLETED" && v.iceMeltApplied ? "Yes" : null],
    ["Cars cleaned off", Math.min(asked, v.carsCleared ?? asked) || null],
  ];
  return (
    <>
      {/* What was done, where, when. */}
      <PageTitle eyebrow="Visit report" aside={v.state === "COMPLETED" ? <Badge tone="green">Done</Badge> : undefined}
        title={`${v.job.kind === "SNOW_PLAN" ? "Snow clearing" : v.job.title} at ${v.property.formatted.split(",")[0]}`}
        sub={<span className="tabular-nums">{v.completedAt ? `Finished ${prettyDateTime(v.completedAt)}` : v.scheduledDate ? prettyDate(dateOnly(v.scheduledDate)) : "Date to be confirmed"}</span>} />
      <div className="grid gap-5">
        {video && (
          <div id="video" className={`scroll-mt-4 overflow-hidden rounded-xl border border-line bg-navy shadow-card ${video.upright ? "mx-auto max-w-md" : ""}`}>
            {video.mp4
              ? <video src={video.mp4} poster={video.poster} controls playsInline muted autoPlay loop className="block w-full" aria-label="Before and after video" />
              : <img src={video.gif} alt="Before and after" className="block w-full" />}
          </div>
        )}
        {facts.some(([, value]) => value != null) && <Card><Dl rows={facts} /></Card>}
        {shown.length > 0 && <Card title="What we did"><Dl rows={shown.map((i) => [i.label, answer(i)] as [string, string])} /></Card>}
        {[["BEFORE", "Before"], ["AFTER", "After"], ["PROOF", "More photos"], ["OTHER", "More photos"]].map(([k, label]) => group(k).length > 0 && (
          <Card key={k} title={label}>
            <div className="grid gap-2 sm:grid-cols-2">
              {group(k).map((a, i) => (
                <a key={a.id} href={signedMediaPath(a.id, "lg", 30)} target="_blank" rel="noreferrer">
                  <img src={signedMediaPath(a.id, "md", 30)} alt={`${label} photo ${i + 1}`} className="w-full rounded-lg" />
                </a>
              ))}
            </div>
          </Card>
        ))}
        {v.attachments.length === 0 && <Card title="Photos"><p className="text-ink-soft">{v.state === "COMPLETED" ? "There are no photos from this visit." : "Photos show here once the job is done."}</p></Card>}
        {sig && <Card title="Signed off"><div className="flex items-center gap-3"><img src={signedMediaPath(sig.attachmentId, "sm", 30)} alt={`Signature of ${sig.signerName}`} className="h-14 w-36 shrink-0 rounded-lg border border-line bg-white object-contain" /><span>{sig.signerName}<span className="block text-sm text-ink-soft">{sig.statement}</span></span></div></Card>}
      </div>
      {redo && <p className="mt-5"><a href={`/redo/${encodeURIComponent(token)}`} className={tap()}>{redo}</a></p>}
      <Help phone={env.phone} email={env.helpEmail} />
    </>
  );
}
