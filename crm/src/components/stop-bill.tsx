"use client";
// What a stop bills, and payment taken at the door: owners only (crew never get `bill`). Night colours, as the route runner.
import { useState } from "react";
import type { StopBill } from "@/server/runner";

export const money = (c: number) => `$${(c / 100).toFixed(2).replace(/\.00$/, "")}`;
const total = (b: StopBill) => b.lines.reduce((n, l) => n + l.cents, 0);
/** Left to pay on a done stop: its invoice's balance, else (charges not invoiced yet, or not refreshed since Done) what it charges. */
export const owing = (b: StopBill) => (b.invoice ? (b.invoice.autoPay ? 0 : b.invoice.owingCents) : b.expected || b.note === "Not invoiced yet." ? total(b) : 0);

export function BillLines({ bill }: { bill: StopBill }) {
  if (!bill.lines.length && !bill.note) return null;
  return (
    <div className="mt-3 rounded-xl border border-white/15 bg-white/[0.04] p-3 text-sm">
      <p className="text-xs font-semibold uppercase tracking-wide text-white/60">{bill.expected ? "Bills when done" : "Billed"}</p>
      {bill.lines.length > 0 && (
        <ul className="mt-1 space-y-0.5">
          {bill.lines.map((l, i) => <li key={i} className="flex justify-between gap-3"><span>{l.name}</span><span className="tabular-nums">{money(l.cents)}</span></li>)}
          <li className="flex justify-between gap-3 border-t border-white/15 pt-1 font-semibold"><span>Total</span><span className="tabular-nums">{money(total(bill))}</span></li>
        </ul>
      )}
      {bill.note && <p className="mt-1 text-white/70">{bill.note}</p>}
      {bill.invoice && <p className="mt-1 text-white/70">Invoice #{bill.invoice.number}: {bill.invoice.autoPay ? "their card is charged automatically" : bill.invoice.owingCents ? `${money(bill.invoice.owingCents)} owing` : "paid"}</p>}
    </div>
  );
}

/** Cash or an e-Transfer sent on the spot, plus a tip. Online only: a payment is never queued and sent twice. */
export function TakePayment({ visitId, bill, online, done }: { visitId: string; bill: StopBill; online: boolean; done: () => void }) {
  const [amount, setAmount] = useState((owing(bill) / 100).toFixed(2));
  const [tip, setTip] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const field = "mt-1 min-h-12 w-full rounded-xl border border-white/25 bg-white px-3 text-base text-night tabular-nums focus-visible:outline-sky";
  async function pay(method: "CASH" | "ETRANSFER") {
    const cents = (s: string) => Math.round((Number(s.replace(/[^\d.]/g, "")) || 0) * 100);
    setBusy(true); setErr("");
    const r = await fetch("/api/run/pay", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ visitId, method, amountCents: cents(amount), tipCents: cents(tip) }) })
      .then(async (x) => (x.ok ? null : ((await x.json().catch(() => null))?.error ?? "That didn't go through. Try again."))).catch(() => "No signal: try again when you have it.");
    setBusy(false);
    if (r) setErr(r); else done();
  }
  return (
    <div className="mt-2 space-y-2">
      <div className="grid grid-cols-2 gap-2">
        <label className="block text-sm font-medium text-white/80">Amount ($)<input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} className={field} /></label>
        <label className="block text-sm font-medium text-white/80">Tip ($)<input inputMode="decimal" value={tip} onChange={(e) => setTip(e.target.value)} placeholder="0" className={field} /></label>
      </div>
      {err && <p role="alert" className="rounded-xl bg-amber-300 p-3 text-base font-medium text-amber-950">{err}</p>}
      <div className="grid grid-cols-2 gap-2">
        {(["CASH", "ETRANSFER"] as const).map((m) => (
          <button key={m} type="button" disabled={busy || !online} onClick={() => pay(m)} className="min-h-14 rounded-xl bg-emerald-400 text-base font-semibold text-night hover:bg-emerald-300 disabled:opacity-60 focus-visible:outline-white">{m === "CASH" ? "Paid cash" : "Paid e-Transfer"}</button>
        ))}
      </div>
      {!online && <p className="text-sm text-amber-300">Needs signal: payments aren&rsquo;t saved on the phone.</p>}
    </div>
  );
}
