// "Profit" on the client page: each of the client's properties over the last 12 months, compact, with the way to the
// full report. Owners only (the page it sits on is). Shows nothing until a property has work or money in the period.
import Link from "next/link";
import { addDays, todayLocal } from "@/server/dates";
import { cad } from "@/server/money";
import { propertyProfit } from "@/server/ops/profit";
import { Card } from "./ui";

export async function PropertyProfitCard({ businessId, propertyIds, className }: { businessId: string; propertyIds: string[]; className?: string }) {
  const today = todayLocal();
  const rows = propertyIds.length ? await propertyProfit(businessId, { from: addDays(today, -364), to: today }, { propertyIds }) : [];
  if (!rows.length) return null;
  return (
    <Card title="Profit" className={className} actions={<Link href="/reports/property-profit?range=12m" className="inline-flex min-h-9 items-center text-sm font-semibold text-blue hover:text-blue-deep max-sm:min-h-11">All properties</Link>}>
      <ul className="-my-1 divide-y divide-line-soft text-sm">
        {rows.map((p) => (
          <li key={p.property.id} className="py-2.5">
            <div className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 truncate font-semibold">{p.property.formatted.split(",")[0]}</span>
              <span className={`shrink-0 font-display font-semibold tabular-nums ${p.profitCents < 0 ? "text-red-700" : p.estimated ? "text-navy" : "text-emerald-700"}`}>{p.estimated && <span className="mr-1 font-sans text-xs font-medium text-ink-soft">about</span>}{cad(p.profitCents)}{p.marginPct != null && !p.uncosted.length && <span className="ml-1.5 font-sans text-xs font-medium text-ink-soft">{p.marginPct}%</span>}</span>
            </div>
            <p className="mt-0.5 text-xs tabular-nums text-ink-soft">{cad(p.revenueCents)} in · {cad(p.labourCents)} labour{p.expenseCents > 0 && ` · ${cad(p.expenseCents)} expenses`} · {p.visits} visit{p.visits === 1 ? "" : "s"}{p.avgMinutes != null && `, ${p.avgMinutes} min on average`}</p>
            {p.estimated && <p className="mt-0.5 text-xs text-ink-soft">Estimated: {p.estimated}.</p>}
            {p.uncosted.length > 0 && <p className="mt-1 text-sm font-medium text-amber-900">Labour not costed: no hourly cost is set for {p.uncosted.map((u, i) => <span key={u.id}>{i > 0 && " or "}<Link href={`/settings/team/${u.id}?tab=profile`} className="font-semibold text-blue hover:text-blue-deep">{u.name}</Link></span>)}, so their time counts as $0.</p>}
          </li>
        ))}
      </ul>
      <p className="mt-3 border-t border-line-soft pt-3 text-xs text-ink-soft">Last 12 months: what the visits charged, less the time on them and the jobs’ expenses.</p>
    </Card>
  );
}
