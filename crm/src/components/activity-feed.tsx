// The unified activity feed: filter chips by type, then a quiet timeline grouped by day.
// Each row reads left to right: time, what kind of thing, what happened, who it was about, and it links to the record.
import Link from "next/link";
import {
  Banknote, CalendarCheck, FileText, Hammer, Inbox, Mail, MessageSquare, Phone, PhoneIncoming, PhoneMissed, PhoneOutgoing, Receipt, Snowflake, StickyNote, User, type LucideIcon,
} from "lucide-react";
import { FEED_TYPES, type FeedItem, type FeedType } from "@/server/activity";
import { plainDeclineDetail } from "@/server/billing/decline-words";
import { prettyTime, TZ } from "@/server/dates";
import { Empty } from "./ui";

const LABEL: Record<FeedType, string> = { work: "Work", money: "Money", text: "Texts", call: "Calls", note: "Notes", email: "Emails" };
const ICON: Record<FeedItem["object"], [LucideIcon, string]> = {
  request: [Inbox, "Request"], quote: [FileText, "Quote"], job: [Hammer, "Job"], visit: [CalendarCheck, "Visit"], invoice: [Receipt, "Invoice"], payment: [Banknote, "Payment"],
  client: [User, "Client"], storm: [Snowflake, "Storm"], text: [MessageSquare, "Text"], call: [Phone, "Call"], note: [StickyNote, "Note"], email: [Mail, "Email"],
};
const day =(d: Date) => d.toLocaleDateString("en-CA", { timeZone: TZ, weekday: "long", month: "long", day: "numeric", year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });

/** Which feed types a ?types= value selects. Pure. */
export function parseTypes(raw: string | string[] | undefined): FeedType[] {
  const list = (Array.isArray(raw) ? raw.join(",") : raw ?? "").split(",").filter((t): t is FeedType => (FEED_TYPES as readonly string[]).includes(t));
  return list.length ? list : [...FEED_TYPES];
}

export function ActivityFeed({ items, base, types, showClient = false, moreHref, hideChips = false, full = false, collapse = false }: { items: FeedItem[]; base: string; types: FeedType[]; showClient?: boolean; moreHref?: string; hideChips?: boolean; /** Show texts and changes whole. */ full?: boolean; /** One row, with a count, for the same thing logged several times in a row on a day. */ collapse?: boolean }) {
  const all = types.length === FEED_TYPES.length;
  const sep = base.includes("?") ? "&" : "?";
  const chip = (t: FeedType | "all") => {
    const on = t === "all" ? all : !all && types.includes(t);
    const next = t === "all" ? base : `${base}${sep}types=${t}`;
    return (
      <Link key={t} href={next} aria-current={on ? "true" : undefined}
        className={`inline-flex min-h-9 items-center rounded-full border px-3 text-[13px] font-semibold max-sm:min-h-11 max-sm:px-3.5 ${on ? "border-blue/30 bg-blue/8 text-blue-deep" : "border-line bg-white text-ink-soft hover:border-ink-faint/60 hover:text-navy"}`}>
        {t === "all" ? "All" : LABEL[t]}
      </Link>
    );
  };
  // Group into days up front so each day is one list under its own heading.
  const days: { label: string; items: (FeedItem & { times?: number })[] }[] = [];
  const same = (a: FeedItem, b: FeedItem) => collapse && (a.type === "work" || a.type === "money") && a.type === b.type && a.title === b.title && a.by === b.by && a.detail === b.detail && a.href === b.href && (a.changes ?? []).join("\n") === (b.changes ?? []).join("\n");
  for (const it of items) {
    const d = day(it.at), today = days.at(-1)?.label === d ? days.at(-1)! : null, prev = today?.items.at(-1);
    if (prev && same(prev, it)) prev.times = (prev.times ?? 1) + 1; // newest first: the row keeps the latest time
    else if (today) today.items.push({ ...it }); else days.push({ label: d, items: [{ ...it }] });
  }
  return (
    <div>
      {!hideChips && <nav aria-label="Show" className="mb-4 flex flex-wrap gap-1.5">{chip("all")}{FEED_TYPES.map(chip)}</nav>}
      {!items.length && <Empty>{all ? "No activity yet. Things show up here as work is booked, done, invoiced and paid." : hideChips ? "No activity yet." : `No ${types.map((t) => LABEL[t].toLowerCase()).join(", ").replace(/, ([^,]*)$/, " or $1")} yet.`}</Empty>}
      <div className="space-y-4">
        {days.map((g) => (
          <section key={g.label}>
            <h3 className="mb-1 border-b border-line-soft pb-1.5 font-sans text-xs font-medium tracking-normal text-ink-soft">{g.label}</h3>
            <ol className="divide-y divide-line-soft">
              {g.items.map((it) => {
                const missed = it.object === "call" && it.tone === "red";
                const Icon = it.object === "call" ? (missed ? PhoneMissed : it.direction === "OUT" ? PhoneOutgoing : PhoneIncoming) : ICON[it.object][0];
                const quote = it.direction === "IN" && it.object === "text";
                const body = (
                  <div className={`-mx-2 flex gap-2.5 rounded-lg px-2 py-2 text-sm sm:gap-3 ${it.href ? "group-hover:bg-tint" : ""}`}>
                    <time dateTime={it.at.toISOString()} className="w-[4.25rem] shrink-0 pt-px text-right text-xs leading-5 tabular-nums text-ink-soft">{prettyTime(it.at)}</time>
                    <Icon className={`mt-0.5 size-4 shrink-0 ${it.tone === "red" ? "text-red-700" : it.tone === "green" ? "text-emerald-700" : "text-ink-faint"}`} strokeWidth={1.75} aria-label={ICON[it.object][1]} />
                    <div className="min-w-0 flex-1">
                      <p className="flex flex-wrap items-baseline gap-x-2">
                        <span className={`font-medium ${it.tone === "red" ? "text-red-700" : ""}`}>{it.title}</span>
                        {it.times && <span className="text-xs font-medium tabular-nums text-ink-soft">{it.times} times</span>}
                        {it.by && <span className="text-xs text-ink-soft">{it.by}</span>}
                        {showClient && it.client && <span className="text-ink-soft">{it.client.name}</span>}
                      </p>
                      {it.detail && <p className={`${full ? "" : "line-clamp-2"} max-w-[70ch] whitespace-pre-line break-words text-[13px] leading-5 text-ink-soft`}>{quote ? "“" : ""}{it.type === "money" || it.type === "work" ? plainDeclineDetail(it.detail) : it.detail}{quote ? "”" : ""}</p>}
                      {it.changes && it.changes.length > 0 && (
                        <ul className="max-w-[70ch] break-words text-[13px] leading-5 text-ink-soft">
                          {(full ? it.changes : it.changes.slice(0, 3)).map((c, i) => <li key={i}>{c}</li>)}
                          {!full && it.changes.length > 3 && <li>and {it.changes.length - 3} more</li>}
                        </ul>
                      )}
                      {it.photos && it.photos.length > 0 && (
                        <div className="mt-1.5 flex gap-1">
                          {it.photos.slice(0, 4).map((p) => (
                            // eslint-disable-next-line @next/next/no-img-element -- private media
                            <img key={p} src={`/api/media/${p}/sm`} alt="" className="size-12 rounded-md object-cover" />
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
                return <li key={`${it.object}:${it.id}`}>{it.href ? <Link href={it.href} className="group block rounded-lg max-sm:min-h-11 max-sm:content-center">{body}</Link> : body}</li>;
              })}
            </ol>
          </section>
        ))}
      </div>
      {moreHref && <div className="mt-4 border-t border-line-soft pt-3 text-center"><Link href={moreHref} className="inline-flex min-h-9 items-center rounded-lg px-3 text-sm font-semibold text-blue hover:bg-tint hover:text-blue-deep max-sm:min-h-11">Load older activity</Link></div>}
    </div>
  );
}
