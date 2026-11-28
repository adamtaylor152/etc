// "That page isn't here", and where to go instead. Used by each frame's 404 (owner, crew, client pages).
import type { ReactNode } from "react";
import { SearchX } from "lucide-react";

export function NotFoundCard({ children, actions }: { children: ReactNode; actions: ReactNode }) {
  return (
    <div className="mx-auto max-w-md py-10 text-center sm:py-16">
      <span className="mx-auto mb-4 grid size-12 place-items-center rounded-full bg-white text-ink-soft shadow-card" aria-hidden><SearchX className="size-6" strokeWidth={1.75} /></span>
      <h1 className="font-display text-2xl font-semibold">That page isn&apos;t here</h1>
      <p className="mt-2 text-ink-soft">{children}</p>
      <div className="mt-5 flex flex-wrap justify-center gap-2">{actions}</div>
    </div>
  );
}
