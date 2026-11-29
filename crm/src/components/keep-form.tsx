"use client";
import { createContext, useContext, useLayoutEffect, useRef, useState, useTransition, type ComponentProps } from "react";
import type { Refusal } from "@/server/refused";
import { Flash } from "./flash";

const Refused = createContext<Refusal | null>(null);
const curly = (s: string) => s.replace(/([A-Za-z])'([A-Za-z])/g, "$1’$2");
const openAround = (el: Element) => { for (let d = el.closest("details"); d; d = d.parentElement?.closest("details") ?? null) d.open = true; };

/**
 * A form that keeps what was typed when the save is refused: the action returns { error } instead of redirecting back to
 * a fresh page. (Submitting through `action` alone would reset the fields.) Without script it posts as usual.
 * A refusal about one field marks it, opens the rows it sits in and goes to it; put a <FieldError> under that field.
 */
export function KeepForm({ action, children, ...p }: Omit<ComponentProps<"form">, "action" | "onSubmit"> & { action: (f: FormData) => Promise<Refusal | void> }) {
  const [no, setNo] = useState<Refusal | null>(null);
  const [saving, start] = useTransition();
  const form = useRef<HTMLFormElement>(null);
  const bad = useRef<HTMLElement | null>(null);
  const top = useRef<HTMLDivElement>(null); // the message over the form: only when it isn't beside a field
  useLayoutEffect(() => { // before it's painted: the message is never in both places
    if (!no || !form.current) return;
    window.dispatchEvent(new Event("etc:refused")); // a "Saved." still on screen goes
    const [name, nth] = (no.field ?? "").split(":");
    const at = name ? form.current.querySelectorAll<HTMLElement>(`[name="${CSS.escape(name)}"]`)[Number(nth ?? 0)] : undefined;
    const el = at instanceof HTMLInputElement && at.type === "hidden" ? at.closest<HTMLElement>("[role=group]") ?? at : at; // the signature pad, for the drawing in it
    if (!el) { form.current.scrollIntoView({ block: "start" }); return; } // (Chrome returns a promise from it, which is no cleanup)
    openAround(el);
    const over = top.current;
    if (over) over.style.display = "none";
    el.setAttribute("aria-invalid", "true");
    bad.current = el;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: "center" });
    // The reason beside the field itself, unless the form has a <FieldError> for it: on a long form the top is off screen.
    const shown = form.current.querySelector(`[data-field-error="${CSS.escape(no.field!)}"]`);
    const note = shown ? null : document.createElement("span");
    if (note) {
      note.className = "col-span-full mt-1 block text-sm font-medium text-red-700";
      note.setAttribute("role", "alert");
      note.textContent = curly(no.error);
      // A switch, or a number inside a sentence: under the whole line, not in the middle of it.
      const line = el.closest("label");
      (line && (el.getAttribute("role") === "switch" || line.hasAttribute("data-sentence")) ? line : el).insertAdjacentElement("afterend", note);
    }
    return () => { el.removeAttribute("aria-invalid"); bad.current = null; note?.remove(); if (over) over.style.display = ""; };
  }, [no]);
  return (
    <form
      {...p}
      ref={form}
      action={action as (f: FormData) => Promise<void>}
      aria-busy={saving}
      onInput={(e) => { if (e.target === bad.current) setNo(null); }}
      onInvalidCapture={(e) => openAround(e.target as Element)} // the browser's own check, on a field in a closed row
      onSubmit={(e) => {
        e.preventDefault();
        if (saving) return;
        const data = new FormData(e.currentTarget, (e.nativeEvent as SubmitEvent).submitter);
        start(async () => {
          try {
            let r = await action(data);
            if (r?.confirm && window.confirm(r.confirm)) {
              data.set("confirmed", "1");
              r = await action(data);
            }
            setNo(r?.error ? r : null);
          } catch (e) {
            if (navigator.onLine && !(e instanceof TypeError)) throw e; // a redirect, or a real error
            setNo({ error: "The connection dropped, so this may not have saved. What you typed is still here: check whether it saved before trying again." });
          }
        });
      }}
    >
      <div ref={top} className="contents"><Flash error={no?.error} /></div>
      <Refused value={no}>{children}</Refused>
    </form>
  );
}

/** Under a field of a KeepForm: what was wrong with it, when the save was refused because of it. */
export function FieldError({ name }: { name: string }) {
  const no = useContext(Refused);
  return no?.field === name ? <span role="alert" data-field-error={name} className="mt-1 block text-sm font-medium text-red-700">{curly(no.error)}</span> : null;
}
