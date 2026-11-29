// Settings home: every settings page, grouped. Each area has a page of its own.
import { requireOwner } from "@/server/auth";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { SETTINGS } from "@/components/settings/map";
import { PageHeader } from "@/components/ui";

export const metadata = { title: "Settings" };

export default async function SettingsPage() {
  await requireOwner();
  return (
    <>
      <PageHeader title="Settings" sub="How the business runs, who works in it, and what clients are told." />
      <div className="gap-x-6 lg:columns-2">
        {SETTINGS.map((g) => (
          <section key={g.title} aria-label={g.title} className="mb-7 break-inside-avoid">
            <h2 className="mb-2 font-display text-[1.05rem] font-semibold">{g.title}</h2>
            <ul className="divide-y divide-line-soft overflow-hidden rounded-xl border border-line bg-white shadow-card">
              {g.pages.map((p) => (
                <li key={p.href}>
                  <Link href={p.href} className="group flex min-h-16 items-center gap-3 px-4 py-3 hover:bg-tint">
                    <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-tint text-ink-soft group-hover:bg-white"><p.icon className="size-[18px]" strokeWidth={1.75} aria-hidden /></span>
                    <span className="min-w-0 flex-1"><span className="block font-semibold">{p.label}</span><span className="block text-sm text-ink-soft">{p.text}</span></span>
                    <ChevronRight className="size-4 shrink-0 text-ink-faint" aria-hidden />
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </>
  );
}
