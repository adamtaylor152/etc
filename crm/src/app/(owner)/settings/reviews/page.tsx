// Settings › Reviews & referrals.
import { requireOwner } from "@/server/auth";
import Link from "next/link";
import type { ReactNode } from "react";
import { KeepForm } from "@/components/keep-form";
import { InlineField, inlineCls, Keep, numCls, SwitchRow } from "@/components/settings/fields";
import { SettingsBody } from "@/components/settings/page";
import { Button, Card, FormActions } from "@/components/ui";
import { business } from "@/server/db";
import { parseSettings } from "@/server/settings";
import { saveReviews } from "../actions";

export const metadata = { title: "Reviews & referrals" };
const H3 = ({ children }: { children: ReactNode }) => <h3 className="mb-1 font-display text-[0.95rem] font-semibold">{children}</h3>;

export default async function ReviewSettings({ searchParams }: PageProps<"/settings/reviews">) {
  await requireOwner();
  const sp = await searchParams;
  const biz = await business();
  const s = parseSettings(biz.settings);
  return (
    <SettingsBody title="Reviews & referrals" sub={<>When clients are asked how it went, and what bringing a neighbour is worth. Results are on <Link href="/marketing" className="font-semibold text-blue hover:text-blue-deep">Marketing</Link>.</>} sp={sp}>
      <Card>
        <KeepForm action={saveReviews} className="scroll-mt-24">
                <H3>Review requests</H3>
                <SwitchRow name="reviewRequests" defaultChecked={s.reviewRequests} label="Send review requests" description="By text if they get texts, otherwise email.">
                  {!biz.googleReviewUrl && <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 font-medium text-amber-950">Add your Google review link in <Link href="/settings/business" className="underline">Settings</Link> first.</p>}
                  <InlineField><Keep>Send <input name="reviewDelayHours" type="number" min={1} max={240} defaultValue={s.reviewDelayHours} className={numCls} /> hours</Keep> <Keep>after a visit is done</Keep></InlineField>
                  <InlineField>Ask after the <select name="reviewTrigger" defaultValue={s.reviewTrigger} aria-label="Ask after which job" className={inlineCls}><option value="first">first job of a season</option><option value="every">end of every job</option></select></InlineField>
                  <InlineField>Every job: at most <Keep>once per <input name="reviewCapMonths" type="number" min={1} max={36} defaultValue={s.reviewCapMonths} aria-label="Months between asks" className={numCls} /> months</Keep></InlineField>
                  <p className="max-w-[70ch] text-xs text-ink-soft">The months only count for “every job”. First job of a season asks once per 6 months.</p>
                  <InlineField>Never ask a client who rated us <Keep>in the last <input name="reviewRatedMonths" type="number" min={1} max={60} defaultValue={s.reviewRatedMonths} className={numCls} /> months</Keep></InlineField>
                </SwitchRow>
                <SwitchRow name="reviewFollowUp" defaultChecked={s.reviewFollowUp} label="Remind once" description="One reminder if they haven’t rated.">
                  <InlineField><Keep>Remind after <input name="reviewFollowUpDays" type="number" min={1} max={30} defaultValue={s.reviewFollowUpDays} className={numCls} /> days</Keep></InlineField>
                </SwitchRow>
                <div className="mt-5 space-y-2">
                  <H3>Referrals</H3>
                  <InlineField><Keep>Referrer gets $<input name="referralReward" type="number" min={0} step="1" defaultValue={s.referralRewardCents / 100} className={`${numCls} ml-1`} /> credit</Keep> <Keep>when the new client’s first invoice is paid</Keep></InlineField>
                  <InlineField><Keep>New client gets $<input name="referralDiscount" type="number" min={0} step="1" defaultValue={s.referralDiscountCents / 100} className={`${numCls} ml-1`} /> off</Keep> <Keep>their first invoice</Keep></InlineField>
                </div>
          <FormActions><Button>Save</Button></FormActions>
        </KeepForm>
      </Card>
    </SettingsBody>
  );
}
