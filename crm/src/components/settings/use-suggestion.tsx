"use client";
// "Use 15": puts a suggested number into its box. Nothing is saved until the form is.
import { btn } from "@/components/ui";

export function UseSuggestion({ name, value }: { name: string; value: number }) {
  return (
    <button type="button" className={btn("secondary")} onClick={(e) => {
      const box = e.currentTarget.form?.elements.namedItem(name);
      if (box instanceof HTMLInputElement) { box.value = String(value); box.focus(); }
    }}>Use {value}</button>
  );
}
