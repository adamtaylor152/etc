"use client";
// The settings menu beside every settings page (wide screens). On the settings home page the page itself is the menu.
import Link from "next/link";
import { usePathname } from "next/navigation";
import { isActive } from "../shell/nav";
import { SETTINGS } from "./map";

export function SettingsNav() {
  const path = usePathname();
  if (path === "/settings") return null;
  return (
    <aside className="hidden w-52 shrink-0 lg:block">
      <nav aria-label="Settings" className="sticky top-20 max-h-[calc(100dvh-6rem)] space-y-3 overflow-y-auto pb-4">
        {SETTINGS.map((g) => (
          <div key={g.title}>
            <p className="px-3 pb-1 text-xs font-medium text-ink-soft">{g.title}</p>
            {g.pages.map((p) => {
              const on = isActive(path, p.href);
              return (
                <Link key={p.href} href={p.href} aria-current={on ? "page" : undefined}
                  className={`flex min-h-8 items-center rounded-lg px-3 text-sm ${on ? "bg-blue/8 font-semibold text-blue-deep" : "font-medium text-ink-soft hover:bg-white hover:text-navy"}`}>{p.label}</Link>
              );
            })}
          </div>
        ))}
      </nav>
    </aside>
  );
}
