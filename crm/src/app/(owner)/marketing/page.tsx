// Marketing dashboard: review requests (ratings, Google clicks, private feedback), referrals and credits, leads by source.
import { requireOwner } from "@/server/auth";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { Flash } from "@/components/flash";
import { Badge, ButtonLink, Card, Empty, Notice, PageHeader, Stat, btn, figure } from "@/components/ui";
import { addDays, localDayStart, prettyDate, todayLocal } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { cad } from "@/server/money";
import { clientName } from "@/server/queries";
import { AUTOMATION_KEYS, AUTOMATIONS } from "@/server/ops/automations";

export const metadata = { title: "Marketing" };

export default async function Marketing({ searchParams }: PageProps<"/marketing">) {
  await requireOwner();
  const sp = await searchParams;
  const bid = await businessId();
  const since = localDayStart(addDays(todayLocal(), -90));
  const [autos, reviews, referrals, credits, leads] = await Promise.all([
    db.campaign.findMany({ where: { businessId: bid, automation: { not: null } }, include: { _count: { select: { recipients: true } } } }),
    db.reviewRequest.findMany({ where: { businessId: bid, sentAt: { gte: since } }, orderBy: { sentAt: "desc" } }),
    db.referral.findMany({ where: { businessId: bid }, orderBy: { createdAt: "desc" }, take: 50 }),
    db.clientCredit.aggregate({ where: { businessId: bid }, _sum: { amountCents: true } }),
    db.client.groupBy({ by: ["leadSource"], where: { businessId: bid, createdAt: { gte: since } }, _count: true }),
  ]);
  const rated = reviews.filter((r) => r.rating);
  const avg = rated.length ? (rated.reduce((n, r) => n + r.rating!, 0) / rated.length).toFixed(1) : "—";
  const ids = [...new Set([...referrals.flatMap((r) => [r.referrerId, r.refereeId]), ...reviews.map((r) => r.clientId)])];
  const names = new Map((ids.length ? await db.client.findMany({ where: { id: { in: ids } } }) : []).map((c) => [c.id, clientName(c)]));
  const sentOn = (d: Date) => prettyDate(d.toLocaleDateString("en-CA", { timeZone: "America/Edmonton" }));
  return (
    <>
      <PageHeader title="Marketing" sub="Reviews, referrals and where new clients come from. Last 90 days." actions={<ButtonLink href="/marketing/campaigns">Campaigns</ButtonLink>} />
      <Flash error={sp.error} />
      {/* Nothing yet: the way to start, not four zeros. */}
      {!reviews.length && !referrals.length && !credits._sum.amountCents ? (
        <Notice>No reviews or referrals yet. <Link href="/settings/reviews" className="underline underline-offset-2">Set up review requests and referral credits</Link>.</Notice>
      ) : (
        <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Review requests sent" value={reviews.length.toLocaleString("en-CA")} sub={`${rated.length.toLocaleString("en-CA")} rated · average ${avg}${rated.length ? " out of 5" : ""}`} />
          <Stat label="Went to Google" value={reviews.filter((r) => r.googleClickedAt).length.toLocaleString("en-CA")} sub="clicked “Leave a Google review”" />
          <Stat label="Referrals" value={referrals.length.toLocaleString("en-CA")} sub={`${referrals.filter((r) => r.status !== "PENDING").length.toLocaleString("en-CA")} qualified`} />
          <Stat label="Credits issued" value={cad(credits._sum.amountCents ?? 0)} sub="all time" />
        </div>
      )}
      <div className="grid gap-5 lg:grid-cols-2 [&>*]:min-w-0">
        <Card title="Recent ratings & feedback">
          {reviews.length > 0 ? (
            <ul className="divide-y divide-line-soft text-sm">
              {reviews.slice(0, 15).map((r) => (
                <li key={r.id} className="py-2.5">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                    <Link href={`/clients/${r.clientId}`} className="font-semibold text-blue hover:underline">{names.get(r.clientId)}</Link>
                    {r.rating
                      ? <span className="whitespace-nowrap"><span aria-hidden className={r.rating >= 4 ? "text-amber-600" : "text-red-700"}>{"★".repeat(r.rating)}<span className="text-line">{"★".repeat(5 - r.rating)}</span></span> <span className="font-semibold tabular-nums">{r.rating} out of 5</span></span>
                      : <span className="text-ink-soft">No answer yet</span>}
                  </div>
                  <p className="text-xs tabular-nums text-ink-soft">Asked {sentOn(r.sentAt)} by {r.channel === "SMS" ? "text" : "email"}</p>
                  {r.feedback && <p className="mt-1.5 max-w-[70ch] rounded-lg bg-tint px-3 py-2 text-ink-soft">“{r.feedback}”</p>}
                </li>
              ))}
            </ul>
          ) : <Empty action={<Link href="/settings/reviews" className={btn("secondary")}>Review request settings</Link>}>No review requests in the last 90 days. Turn them on and clients are asked after a visit.</Empty>}
        </Card>

        <Card title="Referrals">
          {referrals.length > 0 ? (
            <ul className="divide-y divide-line-soft text-sm">
              {referrals.slice(0, 15).map((r) => (
                <li key={r.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2.5">
                  <span className="min-w-0"><Link href={`/clients/${r.referrerId}`} className="font-semibold text-blue hover:underline max-sm:flex max-sm:min-h-11 max-sm:items-center">{names.get(r.referrerId)}</Link> <span className="max-sm:flex max-sm:min-h-11 max-sm:items-center max-sm:gap-1">referred {names.get(r.refereeId) ? <Link href={`/clients/${r.refereeId}`} className="font-medium text-blue hover:underline max-sm:flex max-sm:min-h-11 max-sm:items-center">{names.get(r.refereeId)}</Link> : "someone"}</span></span>
                  <Badge tone={r.status === "REWARDED" ? "green" : r.status === "QUALIFIED" ? "blue" : "gray"}>{r.status === "PENDING" ? "Booked" : r.status === "QUALIFIED" ? "Credit issued" : "Credit used"}</Badge>
                </li>
              ))}
            </ul>
          ) : <Empty>No referrals yet. Each client’s share link is in their client hub and on their client page.</Empty>}
        </Card>

        <Card title="Automated emails">
          <ul className="divide-y divide-line-soft">
            {AUTOMATION_KEYS.map((k) => {
              const a = autos.find((x) => x.automation === k);
              return (
                <li key={k}>
                  <Link href={`/marketing/automations/${k.toLowerCase()}`} className="group -mx-2 flex min-h-14 items-center gap-3 rounded-lg px-2 py-2.5 hover:bg-tint">
                    <span className="min-w-0 flex-1"><span className="block font-semibold group-hover:text-blue-deep">{AUTOMATIONS[k].name}</span><span className="block text-sm text-ink-soft">{AUTOMATIONS[k].blurb}</span></span>
                    <span className="flex shrink-0 flex-col items-end gap-1"><Badge tone={a?.automationOn ? "green" : "gray"}>{a?.automationOn ? "On" : "Off"}</Badge>{a?._count.recipients ? <span className="text-xs tabular-nums text-ink-soft">{figure(a._count.recipients)} reached</span> : null}</span>
                    <ChevronRight className="size-4 shrink-0 text-ink-faint" aria-hidden />
                  </Link>
                </li>
              );
            })}
          </ul>
          <p className="mt-2 max-w-[70ch] text-xs text-ink-soft">Open one to see who would get it, edit the wording and switch it on. Unanswered quotes are nudged by quote follow-ups (Settings).</p>
        </Card>

        <Card title="New clients by source">
          {leads.length > 0 ? (
            <ul className="divide-y divide-line-soft text-sm">
              {leads.sort((a, b) => b._count - a._count).map((l) => <li key={l.leadSource ?? "none"} className="flex justify-between gap-3 py-2"><span className={l.leadSource ? "" : "text-ink-soft"}>{l.leadSource ?? "Not set"}</span><span className="font-semibold tabular-nums">{l._count.toLocaleString("en-CA")}</span></li>)}
            </ul>
          ) : <Empty>No new clients in the last 90 days.</Empty>}
        </Card>

        <Card id="settings" className="lg:col-span-2"><p className="text-sm text-ink-soft">When clients are asked for a review, and what a referral is worth, are in <Link href="/settings/reviews" className="font-semibold text-blue hover:text-blue-deep">Settings, Reviews &amp; referrals</Link>.</p></Card>
      </div>
    </>
  );
}
