"use client";
import { useState, useTransition, type ComponentProps } from "react";
import { Flash } from "./flash";

/**
 * A form that keeps what was typed when the save is refused: the action returns { error } instead of redirecting back to
 * a fresh page. (Submitting through `action` alone would reset the fields.) Without script it posts as usual.
 */
export function KeepForm({ action, children, ...p }: Omit<ComponentProps<"form">, "action" | "onSubmit"> & { action: (f: FormData) => Promise<{ error: string } | void> }) {
  const [error, setError] = useState("");
  const [saving, start] = useTransition();
  return (
    <form
      {...p}
      action={action as (f: FormData) => Promise<void>}
      aria-busy={saving}
      onSubmit={(e) => {
        e.preventDefault();
        if (saving) return;
        const data = new FormData(e.currentTarget, (e.nativeEvent as SubmitEvent).submitter);
        const form = e.currentTarget;
        start(async () => {
          const r = await action(data);
          setError(r?.error ?? "");
          if (r?.error) form.scrollIntoView({ block: "start" });
        });
      }}
    >
      <Flash error={error} />
      {children}
    </form>
  );
}
