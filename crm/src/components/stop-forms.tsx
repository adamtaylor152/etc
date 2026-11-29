"use client";
// A stop's checklist and the client's signature, on the route itself: nothing here needs signal. What's saved goes into
// the phone's queue (run-queue.ts) and is sent ahead of the stop's Done. Night colours, like the route. Never a price.
import { useRef, useState } from "react";
import { Camera, Check, ChevronLeft, WifiOff } from "lucide-react";
import { missingAt, touchedAnswers, type Answers } from "@/server/ops/stop-forms";
import type { RunStop } from "@/server/runner";
import { SignaturePad } from "./signature-pad";

export type FormPart = { answers: Answers } | { photo: string; file: File } | { name: string; signature: string };

/** How much was drawn (the server refuses a dot or a stray touch: better said while the client is still there). */
async function ink(png: string) {
  const img = new Image();
  img.src = png;
  await img.decode();
  const c = document.createElement("canvas"); c.width = img.width; c.height = img.height;
  const ctx = c.getContext("2d")!;
  ctx.drawImage(img, 0, 0);
  const d = ctx.getImageData(0, 0, c.width, c.height).data;
  let n = 0;
  for (let i = 3; i < d.length; i += 4) if (d[i] > 64) n++;
  return n;
}

export function StopForms({ stop, online, save, close }: { stop: RunStop; online: boolean; save: (p: FormPart) => Promise<void>; close: () => void }) {
  const list = stop.checklist;
  const [answers, setAnswers] = useState<Answers>(list?.answers ?? {});
  const [dirty, setDirty] = useState(false);
  const [saved, setSaved] = useState(false); // just saved, and nothing changed since: said back
  const [signed, setSigned] = useState("");
  const [error, setError] = useState("");
  const cam = useRef<HTMLInputElement>(null), camItem = useRef("");
  const touched = useRef(new Set<string>()); // the items answered here since the last save: only those are sent
  const set = (id: string, v: Answers[string]) => { touched.current.add(id); setAnswers({ ...answers, [id]: v }); setDirty(true); setSaved(false); };
  // A number is text while it's typed ("1." on the way to "1.5"), and a number once saved.
  const numbered = () => Object.fromEntries(Object.entries(answers).map(([id, v]) => [id, typeof v === "string" && list?.items.find((i) => i.id === id)?.type === "NUMBER" ? (v === "" || !Number.isFinite(Number(v)) ? null : Number(v)) : v]));
  const left = list ? missingAt({ ...list, answers }).length : 0;
  const later = online ? "" : " on this phone. It sends when you have signal";
  const nothingLeft = !left && !dirty && !stop.sign;

  const card = "rounded-2xl border border-white/10 bg-navy p-4";
  const field = "w-full rounded-xl border border-white/25 bg-white px-3 text-lg text-night focus-visible:outline-sky";
  const main = "flex min-h-14 w-full items-center justify-center gap-2 rounded-xl bg-sky px-3 text-lg font-semibold text-night hover:bg-white focus-visible:outline-white disabled:opacity-60";
  const pick = "flex min-h-14 items-center gap-3 rounded-xl border px-3 text-base font-medium has-checked:border-emerald-400 has-checked:bg-emerald-400/15 border-white/20 bg-white/[0.06]";
  const tick = "size-6 shrink-0 accent-emerald-400 [color-scheme:dark]";
  const req = <span className="text-amber-300" title="Required"> *</span>;
  return (
    <div role="dialog" aria-modal aria-label="Checklist and signature" data-night className="fixed inset-0 z-50 overflow-y-auto overscroll-contain bg-night px-4 pb-10 pt-3 text-white">
      <div className="mx-auto max-w-lg space-y-3">
        <button type="button" onClick={() => { if (!dirty || window.confirm("Leave without saving the checklist? Your answers will be lost.")) close(); }} className="-ml-1 inline-flex min-h-11 items-center gap-0.5 rounded-lg pr-2 text-base font-medium text-white/80 hover:text-white focus-visible:outline-sky"><ChevronLeft className="size-5" aria-hidden />Back to the stop</button>
        <div>
          <h2 className="font-display text-[1.7rem] font-semibold leading-tight [overflow-wrap:anywhere]">{stop.address}</h2>
          <p className="mt-1 text-base text-white/80">{stop.client} · {stop.job}</p>
        </div>
        {!online && <p role="status" className="flex items-center gap-2 text-sm font-semibold text-amber-300"><WifiOff className="size-4 shrink-0" aria-hidden />No signal. This works anyway: it saves on this phone and sends later.</p>}

        {list && (
          <form className={card} aria-label="Checklist" onSubmit={async (e) => { e.preventDefault(); await save({ answers: touchedAnswers(numbered(), touched.current) }); touched.current.clear(); setDirty(false); setSaved(true); }}>
            <div className="mb-3 flex items-baseline justify-between gap-3">
              <h3 className="font-display text-xl font-semibold">Checklist <span className="font-sans text-sm font-normal text-white/70">· {list.name}</span></h3>
              {left ? <span className="shrink-0 text-sm font-semibold tabular-nums text-amber-300">{left} required left</span> : <span className="inline-flex shrink-0 items-center gap-1 text-sm font-semibold text-emerald-300"><Check className="size-4" aria-hidden />Complete</span>}
            </div>
            <div className="space-y-3">
              {list.items.map((it) => (
                it.type === "CHECKBOX" ? (
                  <label key={it.id} className={pick}><input type="checkbox" checked={answers[it.id] === true} onChange={(e) => set(it.id, e.target.checked)} className={tick} /><span className="min-w-0 py-2">{it.label}{it.required && req}</span></label>
                ) : (
                  <div key={it.id} role="group" aria-label={it.label}>
                    <p className="mb-1.5 text-base font-medium text-white/90">{it.label}{it.required && req}</p>
                    {it.type === "YESNO" && <div className="grid grid-cols-2 gap-2">{(["yes", "no"] as const).map((v) => <label key={v} className={pick}><input type="radio" name={`a_${it.id}`} checked={answers[it.id] === v} onChange={() => set(it.id, v)} className={tick} />{v === "yes" ? "Yes" : "No"}</label>)}</div>}
                    {it.type === "TEXT" && <textarea value={String(answers[it.id] ?? "")} onChange={(e) => set(it.id, e.target.value)} rows={2} maxLength={1000} aria-label={it.label} className={`${field} py-2`} />}
                    {it.type === "NUMBER" && <input inputMode="decimal" value={answers[it.id] == null ? "" : String(answers[it.id])} onChange={(e) => set(it.id, e.target.value.replace(/[^\d.]/g, ""))} aria-label={it.label} className={`${field} h-14 max-w-40 tabular-nums`} />}
                    {it.type === "PHOTO" && (list.photos.includes(it.id)
                      ? <p className="inline-flex min-h-11 items-center gap-1.5 text-base font-semibold text-emerald-300"><Check className="size-5" aria-hidden />Photo added</p>
                      : <button type="button" onClick={() => { camItem.current = it.id; cam.current?.click(); }} className="flex min-h-14 w-full items-center justify-center gap-2 rounded-xl border border-white/20 bg-white/[0.06] px-3 text-base font-semibold hover:bg-white/10 focus-visible:outline-sky"><Camera className="size-5" aria-hidden />Take photo</button>)}
                  </div>
                )
              ))}
            </div>
            <input ref={cam} type="file" accept="image/*" capture="environment" className="sr-only" tabIndex={-1} aria-hidden onChange={async (e) => { const file = e.target.files?.[0]; e.target.value = ""; if (file) await save({ photo: camItem.current, file }); }} />
            <button className={`${main} mt-4`}>Save checklist</button>
            {/* Green only once nothing required is left: "saved" alone read as finished. */}
            {saved && (left
              ? <p role="status" className="mt-2 text-sm font-semibold text-white/85">Saved{later}. {left} required left.</p>
              : <p role="status" className="mt-2 flex items-center gap-1.5 text-sm font-semibold text-emerald-300"><Check className="size-4 shrink-0" aria-hidden />Checklist saved{later}.</p>)}
          </form>
        )}

        {(stop.sign || signed) && (
          <section className={card} aria-label="Client signature">
            <h3 className="mb-3 font-display text-xl font-semibold">Client signature</h3>
            {signed ? <p role="status" className="flex items-center gap-1.5 text-base font-semibold text-emerald-300"><Check className="size-5 shrink-0" aria-hidden />Signed by {signed}. Saved{later}.</p> : (
              <form className="space-y-3" onInput={() => setError("")} onSubmit={async (e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget), name = String(f.get("name") ?? "").trim(), signature = String(f.get("signature") ?? "");
                if (!name) return setError("Type the name of who is signing.");
                if (!signature || (await ink(signature).catch(() => 0)) < 150) return setError("Sign in the box first. A dot or a short line isn’t enough.");
                setError("");
                await save({ name, signature });
                setSigned(name);
              }}>
                <p className="rounded-xl bg-white/[0.07] p-3 text-base leading-relaxed">“{stop.sign}”</p>
                <label className="block text-sm font-medium text-white/80">Name<input name="name" defaultValue={stop.client} autoComplete="off" maxLength={100} className={`${field} mt-1 h-14`} /></label>
                <SignaturePad height={220} />
                {error && <p role="alert" className="rounded-xl bg-amber-300 p-3 text-base font-medium text-amber-950">{error}</p>}
                <button className={main}>Save signature</button>
              </form>
            )}
          </section>
        )}
        <button type="button" onClick={() => { if (!dirty || window.confirm("Leave without saving the checklist? Your answers will be lost.")) close(); }} className="flex min-h-14 w-full items-center justify-center rounded-xl border border-white/20 bg-white/[0.06] px-3 text-base font-semibold hover:bg-white/10 focus-visible:outline-sky">{nothingLeft ? "Back to the stop to mark it done" : "Back to the stop"}</button>
      </div>
    </div>
  );
}
