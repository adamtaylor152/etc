"use client";
// Settings › Tap to Pay: make the one-time link, then open it on this phone. The link is never put in a URL we serve.
import { useActionState } from "react";
import { Button, btn } from "@/components/ui";

export function TapPair({ action }: { action: () => Promise<{ link: string }> }) {
  const [state, run, pending] = useActionState(async () => action(), null);
  return (
    <form action={run} className="space-y-3">
      {state ? (
        <>
          <a href={state.link} className={btn("primary")}>Open the Tap to Pay app</a>
          <p className="text-xs text-ink-soft">Works once, for 20 minutes. Tap it on the phone that has the app.</p>
          <Button variant="secondary" disabled={pending}>{pending ? "Making link…" : "Make a new link"}</Button>
        </>
      ) : (
        <Button disabled={pending}>{pending ? "Making link…" : "Connect this phone"}</Button>
      )}
    </form>
  );
}
