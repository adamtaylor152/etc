"use client";
// Phone bottom bar: the five things you need in a cold driveway, the current one marked. Everything else is in the menu drawer.
import Link from "next/link";
import { usePathname } from "next/navigation";
import { CalendarDays, Home, MessageSquare, Snowflake, Users } from "lucide-react";
import { figure } from "@/components/ui";
import { isActive } from "./nav";

const PHONE_NAV = [
  { href: "/", label: "Home", icon: Home },
  { href: "/schedule", label: "Schedule", icon: CalendarDays },
  { href: "/snow", label: "Snow", icon: Snowflake },
  { href: "/messages", label: "Messages", icon: MessageSquare },
  { href: "/clients", label: "Clients", icon: Users },
];

export function PhoneNav({ unread }: { unread: number }) {
  const path = usePathname();
  return (
    <nav className="no-print fixed inset-x-0 bottom-0 z-20 grid grid-cols-5 border-t border-line bg-white/95 pb-[env(safe-area-inset-bottom)] backdrop-blur-md sm:hidden" aria-label="Quick">
      {PHONE_NAV.map((n) => {
        const on = isActive(path, n.href);
        return (
          <Link key={n.href} href={n.href} aria-current={on ? "page" : undefined}
            className={`relative flex min-h-14 flex-col items-center justify-center gap-0.5 text-[11px] focus-visible:-outline-offset-2 active:bg-tint ${on ? "font-semibold text-blue-deep before:absolute before:inset-x-4 before:-top-px before:h-0.5 before:rounded-full before:bg-blue" : "font-medium text-ink-soft"}`}>
            <n.icon className="size-5" aria-hidden />{n.label}{n.href === "/messages" && unread > 0 && ` (${figure(unread)})`}
          </Link>
        );
      })}
    </nav>
  );
}
