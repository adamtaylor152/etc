// A record that isn't there, inside the owner's frame (which already has the logo, the menu and the search).
import { SearchX } from "lucide-react";
import { ButtonLink } from "@/components/ui";

export const metadata = { title: "Page not found" };

export default function NotFound() {
  return (
    <div className="mx-auto max-w-md py-10 text-center sm:py-16">
      <span className="mx-auto mb-4 grid size-12 place-items-center rounded-full bg-white text-ink-soft shadow-card" aria-hidden><SearchX className="size-6" strokeWidth={1.75} /></span>
      <h1 className="font-display text-2xl font-semibold">That page isn&apos;t here</h1>
      <p className="mt-2 text-sm text-ink-soft">The link may be old, or the record was removed. Nothing is wrong with your account.</p>
      <div className="mt-5 flex flex-wrap justify-center gap-2">
        <ButtonLink href="/" variant="primary">Go to today</ButtonLink>
        <ButtonLink href="/clients">Find a client</ButtonLink>
      </div>
    </div>
  );
}
