// How to pay an invoice balance: Interac e-Transfer with the ETC- reference first (what most clients use), then card
// (Stripe Checkout, when it is switched on), then cash; the optional tip comes last.
// One block for the invoice page and for the quote page, where the deposit is due right after approving. It draws no
// card of its own: the page puts it inside one.
import { chooseTip, payByCard } from "@/app/(public)/i/[token]/actions";
import { cad, money } from "@/server/money";
import { MAX_TIP_CENTS, tipOptions } from "@/server/billing/adjustments";
import { stripeEnabled } from "@/server/stripe";
import { CopyField } from "./public/copy-field";
import { Cta, cta, Tap, TickRow } from "./public/kit";
import { inputCls } from "./ui";

const chip = (on: boolean) => `flex min-h-[60px] w-full flex-col items-center justify-center rounded-lg border px-2 text-center font-semibold leading-tight ${on ? "border-blue bg-blue text-white" : "border-line bg-white hover:border-ink-faint/60"}`;
const h3 = "font-display text-[1.05rem] font-semibold";

/** Pick a tip: big buttons (each its own submit, so it works without JavaScript), plus any amount. */
function TipPicker({ token, totalCents, tip }: { token: string; totalCents: number; tip: number }) {
  const options = tipOptions(totalCents), custom = tip > 0 && !options.some((o) => o.cents === tip);
  return (
    <section id="tip" aria-labelledby="pay-tip" className="scroll-mt-4">
      <h3 id="pay-tip" className={h3}>Add a tip? <span className="font-normal text-ink-soft">Optional</span></h3>
      <p className="mt-1 text-ink-soft">Happy with the job? Tips are split between the crew who did it.</p>
      <form action={chooseTip} className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <input type="hidden" name="t" value={token} />
        <button name="tip" value="" aria-pressed={!tip} className={chip(!tip)}>No tip</button>
        {options.map((o) => (
          <button key={o.pct} name="tip" value={o.pct} aria-pressed={tip === o.cents} className={chip(tip === o.cents)}>
            <span className="text-lg tabular-nums">{money(o.cents)}</span><span className="text-sm font-normal opacity-80">{o.pct}%</span>
          </button>
        ))}
      </form>
      <form action={chooseTip} className="mt-2 flex items-center justify-between gap-3">
        <input type="hidden" name="t" value={token} /><input type="hidden" name="tip" value="custom" />
        <label htmlFor="tip-custom" className="font-semibold">Other amount</label>
        <span className="flex items-center gap-1.5">$<input id="tip-custom" key={tip} name="tipCustom" type="number" step="0.01" min="0.01" max={MAX_TIP_CENTS / 100} required inputMode="decimal" defaultValue={custom ? (tip / 100).toFixed(2) : undefined} className={`${inputCls} min-h-11 w-24 text-right tabular-nums`} /><Tap>Set</Tap></span>
      </form>
    </section>
  );
}

/** `token` is the invoice's link token; `quoteToken` (deposits) sends the client back to their quote after paying. */
/** `offerSave`: saved cards are switched on and this client has none yet, so offer to keep this one (their own tick boxes). */
export function InvoicePay({ token, quoteToken, balanceCents, allowPartial, etransfer, etransferRef, offerSave, tipOn, tip = 0, tipSaved = true }: {
  /** Tips are switched on: the invoice total the percentages are worked out from. `tip`: the one picked so far. */
  tipOn?: number; tip?: number; /** false = from a button in an email, not saved on the invoice yet */ tipSaved?: boolean; offerSave?: boolean; token: string; quoteToken?: string; balanceCents: number; allowPartial: boolean; etransfer: string | null; etransferRef: string | null;
}) {
  return (
    <div className="no-print divide-y divide-line-soft [&>*]:py-5 [&>*:first-child]:pt-0 [&>*:last-child]:pb-0">
      {etransfer && (
        <section aria-labelledby="pay-etransfer">
          <h3 id="pay-etransfer" className={h3}>Interac e-Transfer</h3>
          <p className="mt-1 text-ink-soft">Send <b className="font-semibold text-navy tabular-nums">{cad(balanceCents + (tipSaved ? tip : 0))}</b> from your bank’s app or website{tip > 0 && tipSaved && <> ({cad(balanceCents)} plus your {cad(tip)} tip)</>}.</p>
          {tip > 0 && !tipSaved && (
            <form action={chooseTip} className="mt-3"><input type="hidden" name="t" value={token} /><input type="hidden" name="tip" value="custom" /><input type="hidden" name="tipCustom" value={(tip / 100).toFixed(2)} />
              <button className={cta("secondary")}>Add my {cad(tip)} tip to the e-Transfer</button>
            </form>
          )}
          <div className="mt-3 space-y-3">
            <CopyField label="Send to" value={etransfer} />
            {etransferRef && <CopyField label="Message" value={etransferRef} hint="Put this in the message so we can match it." />}
          </div>
        </section>
      )}
      {stripeEnabled() && (
        <form action={payByCard} aria-labelledby="pay-card" className="space-y-4"><input type="hidden" name="t" value={token} />{quoteToken && <input type="hidden" name="q" value={quoteToken} />}
          <h3 id="pay-card" className={h3}>Card</h3>
          {allowPartial && (
            <label className="flex items-center justify-between gap-3 font-semibold">Amount to pay
              <span className="flex items-center gap-1.5">$<input name="amount" type="number" step="0.01" min="0.50" max={balanceCents / 100} defaultValue={(balanceCents / 100).toFixed(2)} inputMode="decimal" className={`${inputCls} min-h-[52px] w-32 text-right text-lg! tabular-nums`} /></span>
            </label>
          )}
          {tip > 0 && <input type="hidden" name="tipCents" value={tip} />}
          {offerSave && (
            <div className="space-y-2">
              <TickRow name="save">Save this card for future invoices</TickRow>
              <TickRow name="autopay">Charge this card automatically for my future invoices. We’ll email each invoice first, with the date the card will be charged; you can turn this off any time on your etc. page.</TickRow>
            </div>
          )}
          <Cta>{allowPartial ? `Pay by card${tip ? ` (plus ${cad(tip)} tip)` : ""}` : `Pay ${cad(balanceCents + tip)} by card`}</Cta>
          <p className="text-center text-sm text-ink-soft">You’ll type your card on Stripe’s secure page.</p>
        </form>
      )}
      <p className="text-ink-soft">{etransfer || stripeEnabled() ? "Or pay" : "Pay"} the crew in cash.</p>
      {/* After how to pay: a tip is an extra, and picking one comes back to the top of this card with the new amount. */}
      {tipOn != null && <TipPicker token={token} totalCents={tipOn} tip={tip} />}
    </div>
  );
}
