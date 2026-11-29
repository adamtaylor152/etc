"use client";
// Quote line editor (plain form fields, indexed names), laid out like <LineItems>: add and remove rows, pick from the price book.
// Typing a price-book service's name also fills that row's description and price when they are still empty.
// Options (good / better / best): name up to four, then say which option each line belongs to.
// A line can carry one photo (uploaded straight away; kept on the line when the quote is saved).
import { useRef, useState } from "react";
import { OPTION_KEYS, type QuoteOption } from "@/server/status/quote";
import { Camera } from "lucide-react";
import { AddLine, LineColumns, LineTotal, PriceBookPick, RemoveLine, lineCents, lineGrid, lineMini, lineSub, type Service } from "./line-items";
import { FieldError } from "./keep-form";
import { shrink } from "./photo-uploader";
import { inputCls } from "./ui";

type Line = { name: string; description?: string | null; quantity: number; unitPriceCents: number | null; isOptional: boolean; isSelected: boolean; optionKey?: string | null; photoId?: string | null };
type Row = { key: number; name: string; desc: string; qty: string; price: string; optional: boolean; selected: boolean; option: string; photo: string };
const blank = { name: "", desc: "", qty: "1", price: "", optional: false, selected: true, option: "", photo: "" };
const MAX = 40; // quote-actions reads line_0 to line_39

/** `quoteId`: set once the quote exists, which is when line photos can be added. */
export function QuoteLinesEditor({ lines, services = [], options = [], quoteId }: { lines: Line[]; services?: Service[]; options?: QuoteOption[]; quoteId?: string }) {
  const [withOptions, setWithOptions] = useState(options.length > 0);
  const [names, setNames] = useState<Record<string, string>>(() => Object.fromEntries(options.map((o) => [o.key, o.name])));
  const [recommended, setRecommended] = useState<string>(() => options.find((o) => o.recommended)?.key ?? "");
  const [rows, setRows] = useState<Row[]>(() => lines.length ? lines.map((l, key) => ({
    key, name: l.name, desc: l.description ?? "", qty: String(l.quantity), price: l.unitPriceCents != null ? String(l.unitPriceCents / 100) : "",
    optional: l.isOptional, selected: l.isSelected, option: l.optionKey ?? "", photo: l.photoId ?? "",
  })) : [{ key: 0, ...blank }]);
  const nextKey = useRef(Math.max(1, lines.length)); // a row keeps its key when rows above it go, so a photo still uploading lands on the right line
  const [status, setStatus] = useState("");
  const set = (key: number, patch: Partial<Row>) => setRows((all) => all.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const price = (s: Service, was: string) => (s.unitPriceCents != null ? String(s.unitPriceCents / 100) : was);
  const typed = (r: Row, name: string) => {
    const s = services.find((x) => x.name === name);
    set(r.key, { name, ...(s && { desc: r.desc || (s.description ?? ""), price: r.price || price(s, "") }) });
  };
  async function addPhoto(key: number, file?: File) {
    if (!file || !quoteId) return;
    setStatus("Uploading photo…");
    const body = new FormData();
    body.append("quoteId", quoteId);
    body.append("file", await shrink(file), file.name.replace(/\.\w+$/, "") + ".jpg");
    const res = await fetch("/api/uploads", { method: "POST", body }).catch(() => null);
    const json = await res?.json().catch(() => null);
    if (!res?.ok || !json?.ids?.[0]) return setStatus(json?.error ?? "Upload failed. Check your connection and try again.");
    set(key, { photo: json.ids[0] });
    setStatus("Photo added. Save the quote to keep it.");
  }
  const label = (k: string) => names[k]?.trim() || `Option ${k.toUpperCase()}`;
  // What a group's lines come to (optional extras count while pre-ticked), before any discount.
  const counted = (g: string) => rows.filter((r) => r.option === g && r.name.trim() && (!r.optional || r.selected)).reduce((n, r) => n + lineCents(r.qty, r.price), 0);
  const money = (c: number) => (c / 100).toLocaleString("en-CA", { style: "currency", currency: "CAD" });
  // The groups on screen: with options, "every option" then each one named or in use; else one list with no headings.
  const groups: (string | null)[] = withOptions ? ["", ...OPTION_KEYS.filter((k) => names[k]?.trim() || rows.some((r) => r.option === k))] : [null];
  const add = (option = "") => { const key = nextKey.current++; setRows((all) => [...all, { key, ...blank, option }]); };
  const tick = "flex min-h-7 items-center gap-1.5 text-[13px]";
  return (
    <div className="@container">
      <datalist id="quote-services">{services.map((s) => <option key={s.id} value={s.name} />)}</datalist>
      <div className="mb-2 flex items-baseline justify-between gap-2"><span className="text-sm font-semibold">Line items</span><span className="text-xs text-ink-soft">Prices include tax</span></div>
      <label className="mb-3 flex min-h-8 items-center gap-2 text-sm"><input type="checkbox" checked={withOptions} onChange={(e) => setWithOptions(e.target.checked)} className="size-4 shrink-0" />Offer options to choose from (good / better / best)</label>
      {withOptions && (
        <fieldset className="mb-4 space-y-2 rounded-lg bg-tint p-3">
          <legend className="sr-only">Options</legend>
          <div className="grid gap-2 xl:grid-cols-2">
            {OPTION_KEYS.map((k) => (
              <div key={k} className="flex items-center gap-2">
                <input name={`opt_${k}_name`} value={names[k] ?? ""} onChange={(e) => setNames((n) => ({ ...n, [k]: e.target.value }))} maxLength={60} placeholder={`Option ${k.toUpperCase()} name`} className={inputCls} aria-label={`Option ${k.toUpperCase()} name`} />
                <label className={`${tick} shrink-0`}><input type="radio" name="opt_recommended" value={k} checked={recommended === k} onChange={() => setRecommended(k)} className="size-4" />Recommend</label>
              </div>
            ))}
          </div>
          <label className={tick}><input type="radio" name="opt_recommended" value="" checked={!recommended} onChange={() => setRecommended("")} className="size-4" />Recommend none</label>
          <p className="max-w-[70ch] text-xs text-ink-soft">Name two to four options, then pick an option on each line below. Lines left on “Every option” are part of all of them. The client must choose exactly one; until they do, the quote is valued at the recommended option (else the cheapest).</p>
        </fieldset>
      )}
      <LineColumns />
      {/* With options, each is its own group with its own total. One flat list of keyed rows all the same, so a line moved
          to another option keeps its place in the form (line_N) and whatever is being typed in it. */}
      <div className="divide-y divide-line-soft">
        {groups.flatMap((g) => [
          g != null && (
            <div key={`group-${g}`} role="group" aria-label={g ? label(g) : "Every option"} className="flex flex-wrap items-baseline justify-between gap-x-3 rounded-lg border-0! bg-tint px-3 py-2 text-sm not-first:mt-4">
              <span className="font-semibold">{g ? label(g) : "In every option"}{recommended === g && g && <span className="ml-2 text-xs font-medium text-blue-deep">Recommended</span>}</span>
              <span className="tabular-nums text-ink-soft">{g ? <>Option total <b className="font-semibold text-navy">{money(counted("") + counted(g))}</b></> : money(counted(""))}</span>
            </div>
          ),
          ...rows.map((r, i) => (g != null && r.option !== g ? null : (
          <div key={r.key} className={`${lineGrid} py-3`}>
            <div className="col-span-4 space-y-1.5 @xl:col-span-1">
              <div className="flex gap-1.5">
                <PriceBookPick services={services} onPick={(s) => set(r.key, { name: s.name, desc: s.description ?? r.desc, price: price(s, r.price) })} />
                <input name={`line_${i}_name`} value={r.name} list="quote-services" onChange={(e) => typed(r, e.target.value)} placeholder="Item name" aria-label={`Item ${i + 1} name`} className={inputCls} />
              </div>
              <input name={`line_${i}_desc`} value={r.desc} onChange={(e) => set(r.key, { desc: e.target.value })} placeholder="Description (optional)" aria-label={`Item ${i + 1} description`} className={lineSub} />
            </div>
            <label className="block"><span className={lineMini}>Qty</span><input name={`line_${i}_qty`} type="number" step="0.25" min="0.25" value={r.qty} onChange={(e) => set(r.key, { qty: e.target.value })} className={`${inputCls} tabular-nums`} aria-label="Quantity" /></label>
            <label className="block"><span className={lineMini}>Unit price</span><input name={`line_${i}_price`} type="number" step="0.01" min="0" value={r.price} onChange={(e) => set(r.key, { price: e.target.value })} placeholder="$" className={`${inputCls} tabular-nums`} aria-label="Unit price" /></label>
            <LineTotal cents={lineCents(r.qty, r.price)} />
            <RemoveLine onClick={() => setRows((all) => (all.length > 1 ? all.filter((x) => x.key !== r.key) : [{ key: nextKey.current++, ...blank }]))} />
            <div className="col-span-full empty:hidden"><FieldError name={`line_${i}_price`} /></div>
            <div className="col-span-full flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[13px]">
              <label className={tick} title="The client can add this when approving"><input type="checkbox" name={`line_${i}_optional`} checked={r.optional} onChange={(e) => set(r.key, { optional: e.target.checked })} className="size-4" />Optional extra</label>
              {/* Only means something on an optional line, but always posts: hidden, not left out. */}
              <label className={`${tick} text-ink-soft ${r.optional ? "" : "hidden!"}`} title="Ticked for the client to start with (recommended)"><input type="checkbox" name={`line_${i}_selected`} checked={r.selected} onChange={(e) => set(r.key, { selected: e.target.checked })} className="size-4" />Pre-ticked</label>
              {withOptions && (
                <select name={`line_${i}_option`} value={r.option} onChange={(e) => set(r.key, { option: e.target.value })} className="min-h-9 max-w-full rounded-lg border border-line bg-white px-2 text-base hover:border-ink-faint/60 sm:text-[13px]" aria-label="Option this line belongs to">
                  <option value="">Every option</option>
                  {OPTION_KEYS.map((k) => <option key={k} value={k}>{label(k)}</option>)}
                </select>
              )}
              {quoteId && <input type="hidden" name={`line_${i}_photo`} value={r.photo} />}
              {quoteId && (r.photo ? (
                <span className="flex items-center gap-2">
                  {/* eslint-disable-next-line @next/next/no-img-element -- private media, our own variants */}
                  <a href={`/api/media/${r.photo}/lg`} target="_blank" rel="noreferrer"><img src={`/api/media/${r.photo}/sm`} alt="Line photo" className="size-10 rounded-lg border border-line object-cover" /></a>
                  <button type="button" className="min-h-8 rounded-md font-medium text-ink-soft hover:text-red-700" onClick={() => set(r.key, { photo: "" })}>Remove photo</button>
                </span>
              ) : (
                <label className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-md font-semibold text-blue hover:text-blue-deep has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-blue"><Camera className="size-4" aria-hidden />Add a photo<input type="file" accept="image/*" className="sr-only" onChange={(e) => { void addPhoto(r.key, e.target.files?.[0]); e.target.value = ""; }} /></label>
              ))}
            </div>
          </div>
          ))),
          g != null && rows.length < MAX && <div key={`add-${g}`} className="border-0! pb-1"><AddLine onClick={() => add(g)} /></div>,
        ])}
      </div>
      {groups[0] == null && <div className="border-t border-line pt-3">{rows.length < MAX && <AddLine onClick={() => add()} />}</div>}
      {rows.length >= MAX && <p className="border-t border-line pt-3 text-sm text-ink-soft">That’s the most lines one quote can have.</p>}
      {status && <p className="mt-2 text-sm font-medium text-ink-soft" role="status" aria-live="polite">{status}</p>}
      <p className="mt-2 max-w-[70ch] text-xs text-ink-soft">A line with no name is left out. Optional extras are ones the client can add when approving (pre-ticked = recommended).{quoteId && " A line’s photo shows beside it on the client’s quote."}</p>
    </div>
  );
}
