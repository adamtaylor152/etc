// Sidebar + Create menu entries. Add items here as pages land.
import {
  Activity, Clock, Columns3, Megaphone, ListTodo, Wallet, Phone, UserPlus, Banknote, CalendarDays, FileText, Hammer, Home, Inbox, LineChart, MapPinned, MessageSquare, Navigation, Receipt, Settings, Snowflake, Users,
  type LucideIcon,
} from "lucide-react";

/** Whether a menu entry is for the page at `path` (or one under it). */
export const isActive = (path: string, href: string) => (href === "/" ? path === "/" : path === href || path.startsWith(href + "/"));

export type NavItem = { href: string; label: string; icon: LucideIcon; badge?: "unread" | "toMatch"; children?: { href: string; label: string; badge?: "toMatch" }[] };

export const NAV: NavItem[][] = [
  [
    { href: "/", label: "Home", icon: Home },
    { href: "/schedule", label: "Schedule", icon: CalendarDays },
    { href: "/tasks", label: "Tasks", icon: ListTodo },
    { href: "/clients", label: "Clients", icon: Users },
  ],
  [
    { href: "/pipeline", label: "Pipeline", icon: Columns3 },
    { href: "/requests", label: "Requests", icon: Inbox },
    { href: "/quotes", label: "Quotes", icon: FileText },
    { href: "/jobs", label: "Jobs", icon: Hammer },
    { href: "/invoices", label: "Invoices", icon: Receipt, children: [{ href: "/billing", label: "Billing run" }] },
    { href: "/payments", label: "Payments", icon: Banknote, badge: "toMatch", children: [{ href: "/payments/unmatched", label: "To match", badge: "toMatch" }] },
  ],
  [
    { href: "/snow", label: "Snow", icon: Snowflake, children: [{ href: "/snow/sizes", label: "Size check" }] },
    { href: "/run", label: "My route", icon: Navigation },
    { href: "/routes", label: "Route planner", icon: MapPinned },
    { href: "/messages", label: "Messages", icon: MessageSquare, badge: "unread" },
    { href: "/activity", label: "Activity", icon: Activity },
  ],
  [
    { href: "/marketing", label: "Marketing", icon: Megaphone },
    { href: "/reports", label: "Reports", icon: LineChart },
    { href: "/timesheets", label: "Time sheets", icon: Clock },
    { href: "/expenses", label: "Expenses", icon: Wallet },
  ],
];

/** Pinned under the list: always in view, however long the list is. */
export const NAV_END: NavItem[] = [{ href: "/settings", label: "Settings", icon: Settings }];

export type CreateItem = { href: string; label: string; icon: LucideIcon; color: string };
// Object colours (Jobber's convention): request orange, quote rose, job green, invoice blue, task navy.
export const CREATE: CreateItem[] = [
  { href: "/clients/new", label: "Client", icon: UserPlus, color: "text-navy" },
  { href: "/requests/new", label: "Request", icon: Inbox, color: "text-orange-700" },
  { href: "/quotes/new", label: "Quote", icon: FileText, color: "text-rose-700" },
  { href: "/jobs/new", label: "Job", icon: Hammer, color: "text-emerald-700" },
  { href: "/invoices/new", label: "Invoice", icon: Receipt, color: "text-blue" },
  { href: "/tasks/new", label: "Task", icon: ListTodo, color: "text-navy" },
  { href: "/messages/new", label: "Text message", icon: MessageSquare, color: "text-blue" },
  { href: "/calls/new", label: "Log a call", icon: Phone, color: "text-violet-700" },
  { href: "/snow", label: "Storm", icon: Snowflake, color: "text-sky-700" },
];
