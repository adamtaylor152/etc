"use client";
// The invoice picker in a payment's "pick or split" form. Ten payments with three pickers each, every picker holding
// every open invoice, made a 50 MB page: the list is sent once and a picker fills up when its form is opened.
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { inputCls } from "@/components/ui";

export type Choice = [id: string, label: string];

const Choices = createContext<Choice[]>([]);
export function InvoiceChoices({ all, children }: { all: Choice[]; children: ReactNode }) {
  return <Choices.Provider value={all}>{children}</Choices.Provider>;
}

// ponytail: a plain select over every open invoice; a search box when the list is too long to scroll.
export function InvoiceSelect({ name, label, placeholder, value, suggested }: { name: string; label: string; placeholder: string; value: string; suggested: Choice[] }) {
  const all = useContext(Choices);
  const ref = useRef<HTMLSelectElement>(null);
  const [full, setFull] = useState(false);
  useEffect(() => {
    const form = ref.current?.closest("details");
    if (!form) return;
    const sync = () => { if (form.open) setFull(true); };
    const t = setTimeout(sync); // already open (nothing to suggest), or opened before this ran
    form.addEventListener("toggle", sync);
    return () => { clearTimeout(t); form.removeEventListener("toggle", sync); };
  }, []);
  const ids = new Set(suggested.map(([id]) => id));
  return (
    <select ref={ref} name={name} defaultValue={value} className={inputCls} aria-label={label}>
      <option value="">{placeholder}</option>
      {[...suggested, ...(full ? all.filter(([id]) => !ids.has(id)) : [])].map(([id, text]) => <option key={id} value={id}>{text}</option>)}
    </select>
  );
}
