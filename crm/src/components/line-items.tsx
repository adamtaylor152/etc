"use client";
// Line items with a price-book picker: pick a service to fill the name, description + price, or type your own. Live totals.
// Posts lineName[] / lineDesc[] / lineQty[] / linePrice[] (dollars); with `dated`, also lineId[] (existing rows) / lineDate[].
import { useState } from "react";
import { BookOpen, Plus, Trash2 } from "lucide-react";
import { FieldError } from "./keep-form";
import { inputCls } from "./ui";

export type Service = { id: string; name: string; description?: string | null; unitPriceCents: number | null };
type Row = { name: string; desc: string; qty: string; price: string; id?: string; date?: string; note?: string };
const blank: Row = { name: "", desc: "", qty: "1", price: "" };
// The quote editor (quote-lines.tsx) is laid out from the same pieces; only what a line can carry differs.
export const lineSub = "w-full min-h-9 rounded-lg border border-line bg-white px-3 py-1.5 text-base hover:border-ink-faint/60 focus:border-blue focus:ring-2 focus:ring-blue/20 sm:text-[13px]";
export const lineMini = "mb-0.5 block text-xs font-medium text-ink-soft @xl:hidden"; // field captions while a line is stacked, when the column header row is hidden
const fmt = (c: number) => (c / 100).toLocaleString("en-CA", { style: "currency", currency: "CAD" });
// Stacked: name and details across the top, then quantity, price, line total and remove on one row. One row per line once
// the editor itself is wide enough (36rem), so it also fits a narrow card on a desk. The editor's root is the `@container`.
export const lineGrid = "grid grid-cols-[4.5rem_minmax(0,6.5rem)_minmax(0,1fr)_2.75rem] gap-2 @xl:grid-cols-[minmax(0,1fr)_4.5rem_6.5rem_6.5rem_2.25rem] @xl:items-start";
export const lineCents = (qty: string, price: string) => Math.round((Number(qty) || 0) * (Number(price) || 0) * 100);

export const LineColumns = () => <div className={`hidden border-b border-line pb-1.5 text-xs font-medium text-ink-soft ${lineGrid} @xl:grid`}><span>Product or service</span><span>Qty</span><span>Unit price</span><span className="text-right">Total</span><span /></div>;

export function PriceBookPick({ services, onPick }: { services: Service[]; onPick: (s: Service) => void }) {
  return (
    <span className="relative grid size-10 shrink-0 place-items-center rounded-lg border border-line bg-tint text-ink-soft hover:border-ink-faint/60 hover:text-navy has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-blue max-sm:size-11" title="Pick from the price book">
      <BookOpen className="size-4" aria-hidden />
      <select aria-label="Pick from price book" value="" onChange={(e) => { const s = services.find((x) => x.id === e.target.value); if (s) onPick(s); }} className="absolute inset-0 size-full cursor-pointer opacity-0">
        <option value="">Price book</option>{services.map((s) => <option key={s.id} value={s.id}>{s.name}{s.unitPriceCents != null ? ` · ${fmt(s.unitPriceCents)}` : ""}</option>)}
      </select>
    </span>
  );
}

export function LineTotal({ cents }: { cents: number }) {
  return <span className="self-end text-right text-sm font-semibold tabular-nums pb-2.5 @xl:mt-2.5 @xl:self-start @xl:pb-0"><span className={lineMini}>Total</span>{fmt(cents)}</span>;
}

export function RemoveLine({ onClick }: { onClick: () => void }) {
  return <button type="button" onClick={onClick} aria-label="Remove line" className="grid size-9 max-sm:size-11 place-items-center self-end rounded-lg text-ink-soft hover:bg-red-50 hover:text-red-700 @xl:mt-0.5 @xl:self-start"><Trash2 className="size-4" aria-hidden /></button>;
}

export function AddLine({ onClick }: { onClick: () => void }) {
  return <button type="button" onClick={onClick} className="inline-flex min-h-9 items-center gap-1 rounded-md text-sm font-semibold text-blue hover:text-blue-deep"><Plus className="size-4" aria-hidden />Add line item</button>;
}

export function LineItems({ services, initial = [], label = "Line items", dated = false }: { services: Service[]; initial?: Partial<Row>[]; label?: string; dated?: boolean }) {
  const [rows, setRows] = useState<Row[]>(initial.length ? initial.map((r) => ({ ...blank, ...r })) : [{ ...blank }]);
  const set = (i: number, patch: Partial<Row>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const total = rows.reduce((n, r) => n + lineCents(r.qty, r.price), 0);
  return (
    <div className="@container">
      <div className="mb-2 flex items-baseline justify-between gap-2"><span className="text-sm font-semibold">{label}</span><span className="text-xs text-ink-soft">Prices include tax</span></div>
      <LineColumns />
      <div className="divide-y divide-line-soft">
        {rows.map((r, i) => (
          <div key={i} className={`${lineGrid} py-3`}>
            <div className="col-span-4 space-y-1.5 @xl:col-span-1">
              <div className="flex gap-1.5">
                <PriceBookPick services={services} onPick={(s) => set(i, { name: s.name, desc: s.description ?? r.desc, price: s.unitPriceCents != null ? String(s.unitPriceCents / 100) : r.price })} />
                <input name="lineName" value={r.name} onChange={(e) => set(i, { name: e.target.value })} placeholder="Item name" aria-label="Item name" className={inputCls} />
              </div>
              <input name="lineDesc" value={r.desc} onChange={(e) => set(i, { desc: e.target.value })} placeholder="Description (optional)" aria-label="Description" className={lineSub} />
              {dated && <><input type="hidden" name="lineId" value={r.id ?? ""} /><label className="flex items-center gap-2 text-xs font-medium text-ink-soft"><span className="shrink-0">Service date</span><input name="lineDate" type="date" value={r.date ?? ""} onChange={(e) => set(i, { date: e.target.value })} className={`${lineSub} text-navy @xl:w-44!`} /></label></>}
              {r.note && <p className="text-xs text-ink-soft">{r.note}</p>}
            </div>
            <label className="block"><span className={lineMini}>Qty</span><input name="lineQty" type="number" step="0.25" min="0" value={r.qty} onChange={(e) => set(i, { qty: e.target.value })} aria-label="Quantity" className={`${inputCls} tabular-nums`} /></label>
            <label className="block"><span className={lineMini}>Unit price</span><input name="linePrice" type="number" step="0.01" min="0" value={r.price} onChange={(e) => set(i, { price: e.target.value })} placeholder="$" aria-label="Unit price" className={`${inputCls} tabular-nums`} /></label>
            <LineTotal cents={lineCents(r.qty, r.price)} />
            <RemoveLine onClick={() => setRows(rows.length > 1 ? rows.filter((_, j) => j !== i) : [{ ...blank }])} />
            <div className="col-span-full empty:hidden">{["lineName", "lineDesc", "lineQty", "linePrice"].map((k) => <FieldError key={k} name={`${k}:${i}`} />)}</div>
          </div>
        ))}
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-line pt-3">
        <AddLine onClick={() => setRows([...rows, { ...blank }])} />
        <span className="flex items-baseline gap-3 text-sm text-ink-soft">Total <span className="font-display text-xl font-semibold tabular-nums text-navy">{fmt(total)}</span></span>
      </div>
    </div>
  );
}
