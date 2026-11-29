// Client OKs (or cancels) a new snow price after we checked their driveway on the satellite view.
import { Cta, Done, Help, LinkProblem, PageTitle } from "@/components/public/kit";
import { Card } from "@/components/ui";
import { db } from "@/server/db";
import { env } from "@/server/env";
import { cad } from "@/server/money";
import { addOns, currentCharge, SIZES, type Pending } from "@/server/ops/drive-size";
import { iceMeltPrice } from "@/server/ops/visit-charges";
import { peekToken } from "@/server/tokens";
import { answer } from "./actions";

export const metadata = { title: { absolute: "Your snow price · etc." }, robots: { index: false } };

export default async function PriceChangePage({ params }: PageProps<"/p/[token]">) {
  const { token } = await params;
  const t = await peekToken(db, token, ["PRICE_CHANGE"]);
  if (!t.ok || !t.token.jobId) return <LinkProblem title="This link has expired">Give us a call or text and we’ll sort it out.</LinkProblem>;
  const job = await db.job.findUniqueOrThrow({ where: { id: t.token.jobId }, include: { client: true, property: true, lineItems: true } });
  const p = job.pendingPrice as unknown as Pending | null;
  const plan = job.kind === "SNOW_PLAN";
  const per = plan ? " per snowfall" : "";
  const help = <Help phone={env.phone} email={env.helpEmail} />;
  if (job.closedAt) return <><Done page tone="info" title="Cancelled">No charge. Thanks for letting us know, {job.client.firstName}.</Done>{help}</>;
  const was = currentCharge(job.lineItems), extra = addOns(job, await iceMeltPrice(db, job.businessId));
  if (!job.sizeHoldAt || !p) {
    return <><Done page title={<>You’re all set: <span className="tabular-nums">{cad(was.base + was.walk + extra.cents)}</span>{per}.</>}>{extra.words && `That includes ${extra.words}. `}We’ll be there {plan ? "after every snowfall" : "soon"}.</Done>{help}</>;
  }
  return (
    <>
      <PageTitle eyebrow={`Snow clearing · ${job.property.formatted.split(",")[0]}`} title="We checked your driveway"
        sub={<>It’s a {SIZES[p.size].label.toLowerCase()} driveway{p.extraWalk ? ", plus extra sidewalk" : ""}, so the price is a bit more than the standard one you booked.</>} />
      <div className="grid gap-5">
        <Card>
          <dl className="space-y-2">
            <div className="flex items-baseline justify-between gap-4 text-ink-soft"><dt>You booked</dt><dd className="tabular-nums line-through">{cad(was.base + was.walk + extra.cents)}{per}</dd></div>
            <div className="flex items-baseline justify-between gap-4 border-t border-line pt-3"><dt className="font-semibold">New price</dt><dd className="text-right"><span className="font-display text-[1.75rem] font-semibold leading-none tabular-nums">{cad(p.base + p.walk + extra.cents)}</span>{per && <span className="block text-sm text-ink-soft">{per.trim()}</span>}</dd></div>
          </dl>
          <p className="mt-3 text-sm text-ink-soft">{extra.words && `Both prices include ${extra.words}. `}Tax included. Pay after the job, as before.</p>
        </Card>
        <div className="space-y-2">
          <form action={answer}><input type="hidden" name="t" value={token} /><input type="hidden" name="yes" value="1" /><input type="hidden" name="shown" value={p.base + p.walk} /><Cta>Sounds good, keep me booked</Cta></form>
          <form action={answer}><input type="hidden" name="t" value={token} /><input type="hidden" name="yes" value="0" /><Cta variant="secondary">No thanks, cancel (no charge)</Cta></form>
        </div>
      </div>
      {help}
    </>
  );
}
