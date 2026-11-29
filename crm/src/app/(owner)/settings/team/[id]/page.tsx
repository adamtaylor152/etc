// One person: how they are doing today, and their profile, hours, phone and access, each on its own tab.
import { onDay } from "@/server/routing";
import { requireOwner } from "@/server/auth";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { CalendarDays, Clock, MessageSquare, Phone } from "lucide-react";
import { ConfirmButton } from "@/components/confirm-button";
import { DetailHeader } from "@/components/detail-header";
import { Flash } from "@/components/flash";
import { KeepForm } from "@/components/keep-form";
import { prettyPhone } from "@/components/phone";
import { Saved, SwitchRow } from "@/components/settings/fields";
import { RoutePoint, Swatches } from "@/components/settings/person-fields";
import { TimeOffForm, TimeOffTable } from "@/components/settings/time-off";
import { VisitBadge } from "@/components/status";
import { Badge, btn, Button, ButtonLink, Card, Dl, Empty, Field, FormActions, Input, inputCls, Notice, Stat, Tabs } from "@/components/ui";
import { addDays, clockTime, dateOnly, prettyDate, prettyDateTime, todayLocal, toDbDate } from "@/server/dates";
import { businessId, db } from "@/server/db";
import { env } from "@/server/env";
import { feedPath } from "@/server/ical";
import { cad } from "@/server/money";
import { hm } from "@/server/ops/costing";
import { softphoneEnabled } from "@/server/ops/softphone";
import { weekMinutes, weekStart } from "@/server/ops/team";
import { tipsByPerson } from "@/server/ops/tips";
import { clientName } from "@/server/queries";
import { personName } from "@/server/schedule";
import { getSettings } from "@/server/settings";
import { toE164 } from "@/server/sms";
import { visitStatus } from "@/server/status/job";
import { calendarReset, personAccess, personProfile, personRings, signOutEverywhere } from "../actions";
import { hoursSave } from "../availability-actions";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const TABS = ["overview", "profile", "hours", "phone", "access"] as const;
const LABEL = { overview: "Overview", profile: "Profile", hours: "Hours & time off", phone: "Phone", access: "Access" };
const link = "font-semibold text-blue hover:text-blue-deep";
const at = (t: string) => { const [h, m] = t.split(":").map(Number); return clockTime(h, m); };
/** "Firefox on Windows" from a browser's own description; the app and anything unknown by what it is. */
const device = (ua: string | null) => {
  if (!ua) return "Unknown device";
  const app = /Expo|okhttp|CFNetwork|etc-mobile/i.test(ua) ? "The app" : /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "A browser";
  const os = /iPhone|iPad/.test(ua) ? "iPhone or iPad" : /Android/.test(ua) ? "Android" : /Mac OS/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : "";
  return os ? `${app} on ${os}` : app;
};

export async function generateMetadata({ params }: PageProps<"/settings/team/[id]">) {
  await requireOwner();
  const u = await db.user.findFirst({ where: { id: (await params).id, businessId: await businessId() }, select: { name: true, email: true } });
  return { title: u ? personName(u) : "Person" };
}

export default async function PersonPage({ params, searchParams }: PageProps<"/settings/team/[id]">) {
  const me = await requireOwner();
  const { id } = await params;
  const sp = await searchParams;
  const bid = await businessId(), today = todayLocal(), monday = weekStart(today);
  const u = await db.user.findFirst({ where: { id, businessId: bid } });
  if (!u) notFound();
  const tab = TABS.find((t) => t === sp.tab) ?? "overview";
  const here = (t: string) => `/settings/team/${id}${t === "overview" ? "" : `?tab=${t}`}`;
  const [settings, offs, running, week, tips, visits, tasks, softphones, pushes, tokens, sessions] = await Promise.all([
    getSettings(db, bid),
    db.timeOff.findMany({ where: { businessId: bid, OR: [{ userId: id }, { userId: null }], endDate: { gte: toDbDate(today) } }, orderBy: { startDate: "asc" } }),
    db.timeEntry.findFirst({ where: { businessId: bid, userId: id, endedAt: null }, orderBy: { startedAt: "desc" } }),
    weekMinutes(bid, id),
    tipsByPerson(bid, monday, addDays(monday, 6), id),
    db.visit.findMany({ where: { businessId: bid, AND: [onDay(today)], state: { not: "CANCELLED" }, assignees: { some: { userId: id } } }, include: { property: { select: { formatted: true } }, job: { select: { title: true, client: true } } }, orderBy: [{ startAt: "asc" }, { createdAt: "asc" }] }),
    db.task.count({ where: { businessId: bid, completedAt: null, assignees: { some: { userId: id } } } }),
    db.softphone.findMany({ where: { businessId: bid, userId: id }, orderBy: { seenAt: "desc" } }),
    db.pushSubscription.count({ where: { userId: id } }),
    db.appPushToken.count({ where: { userId: id } }),
    db.session.findMany({ where: { userId: id, expiresAt: { gt: new Date() } }, orderBy: { lastSeenAt: "desc" }, take: 20 }),
  ]);
  const name = personName(u), phone = toE164(u.phone);
  const hours = (u.workHours ?? {}) as Record<string, [string, string]>;
  const todays = hours[String(new Date(`${today}T12:00:00Z`).getUTCDay())];
  const awayNow = offs.find((o) => dateOnly(o.startDate)! <= today), nextOff = offs.find((o) => dateOnly(o.startDate)! > today);
  const rings = !!phone && settings.callUserIds.includes(id);
  const done = visits.filter((v) => v.state === "COMPLETED").length;
  const feed = `${env.appUrl}${feedPath(u)}.ics`;
  const hidden = <input type="hidden" name="id" value={id} />;
  const go = (t: string, label: string): ReactNode => <Link href={here(t)} className={link}>{label}</Link>;
  return (
    <div className="max-w-3xl">
      <DetailHeader back={{ href: "/settings/team", label: "People" }}
        kind={<><span className="size-3 rounded-full" style={{ background: u.color }} aria-hidden />{u.role === "OWNER" ? "Owner" : "Crew"}</>}
        status={!u.active ? <Badge tone="amber">Not active</Badge> : running ? <Badge tone="green">On the clock</Badge> : awayNow ? <Badge tone="amber">{awayNow.userId ? "Away" : "Closed"} today</Badge> : undefined}
        title={name} sub={<span className="[overflow-wrap:anywhere]">{u.email}{u.phone && <> · {prettyPhone(u.phone)}</>}</span>}
        actions={<>
          <ButtonLink href={`/schedule?person=${id}`}><CalendarDays className="size-4" strokeWidth={1.75} aria-hidden />Schedule</ButtonLink>
          <ButtonLink href={`/timesheets?person=${id}`}><Clock className="size-4" strokeWidth={1.75} aria-hidden />Time sheet</ButtonLink>
          {phone && id !== me.id && <a href={`tel:${phone}`} className={btn("secondary")}><Phone className="size-4" strokeWidth={1.75} aria-hidden /><span className="max-sm:sr-only">Call</span></a>}
          {phone && id !== me.id && <a href={`sms:${phone}`} className={btn("secondary")}><MessageSquare className="size-4" strokeWidth={1.75} aria-hidden /><span className="max-sm:sr-only">Text</span></a>}
        </>} />
      <Tabs active={LABEL[tab]} items={TABS.map((t) => ({ href: here(t), label: LABEL[t] }))} />
      <div>
        <Flash error={sp.error} />
        <Saved when={!!sp.saved} />

        {tab === "overview" && (
          <div className="space-y-5">
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <Stat label="Today" value={`${done} of ${visits.length}`} sub="visits done" />
              <Stat label="This week" value={hm(week.get(id) ?? 0)} sub={running ? `on the clock since ${running.startedAt.toLocaleTimeString("en-CA", { timeZone: "America/Edmonton", hour: "numeric", minute: "2-digit" })}` : "logged"} />
              <Stat label="Tips this week" value={cad(tips.get(id) ?? 0)} />
              <Stat label="Open tasks" value={tasks} />
            </div>
            <Card title="Today" actions={<Link href={`/schedule?person=${id}`} className={`text-sm ${link}`}>Open schedule</Link>}>
              {visits.length ? (
                <ul className="-my-1 divide-y divide-line-soft">
                  {visits.map((v) => (
                    <li key={v.id}><Link href={`/visits/${v.id}`} className="flex min-h-11 items-center justify-between gap-3 py-2.5 text-sm">
                      <span className="min-w-0"><span className="block font-semibold">{clientName(v.job.client)} · {v.job.title}</span><span className="block text-ink-soft">{v.property.formatted.split(",")[0]}</span></span>
                      <VisitBadge s={visitStatus({ state: v.state, scheduledDate: dateOnly(v.scheduledDate) }, today)} />
                    </Link></li>
                  ))}
                </ul>
              ) : <Empty>{awayNow ? "Not working today." : "Nothing given to them today."}</Empty>}
            </Card>
            <Card title="At a glance">
              <Dl rows={[
                ["Works today", awayNow ? `No: ${awayNow.userId ? awayNow.reason || "time off" : "closed"}` : todays ? `${at(todays[0])} to ${at(todays[1])}` : "Not a working day"],
                ["Next time off", nextOff ? <>{prettyDate(dateOnly(nextOff.startDate))}{!nextOff.userId && " (everyone)"}</> : go("hours", "None booked")],
                ["Business calls", rings ? "Their phone rings" : go("phone", phone ? "Their phone doesn’t ring" : "No phone number")],
                ["Cost per hour", u.hourlyCostCents ? cad(u.hourlyCostCents) : go("profile", "Not set")],
                ["Last signed in", u.lastLoginAt ? prettyDateTime(u.lastLoginAt) : "Never"],
              ]} />
            </Card>
          </div>
        )}

        {tab === "profile" && (
          <Card>
            <KeepForm action={personProfile} className="grid scroll-mt-24 gap-3 sm:grid-cols-2">
              {hidden}
              <Field label="Name"><Input name="name" required maxLength={80} defaultValue={name} /></Field>
              <Field label="Email (sign-in)"><Input name="email" type="email" required defaultValue={u.email} /></Field>
              <Field label="Phone"><Input name="phone" type="tel" defaultValue={prettyPhone(u.phone)} /></Field>
              <Field label="Cost per hour ($)" hint="Feeds job profit. Only owners see it."><Input name="cost" type="number" min={0} max={500} step="0.5" defaultValue={u.hourlyCostCents / 100} className="tabular-nums" /></Field>
              <div className="sm:col-span-2"><Swatches current={u.color} /></div>
              <RoutePoint label="Route starts at" prefix="start" address={u.startAddress} lat={u.startLat} />
              <RoutePoint label="Route ends at" prefix="end" address={u.endAddress} lat={u.endLat} />
              <FormActions className="sm:col-span-2"><Button>Save profile</Button></FormActions>
            </KeepForm>
          </Card>
        )}

        {tab === "hours" && (
          <div className="space-y-5">
            <Card title="Working hours">
              <p className="mb-3 text-sm text-ink-soft">Used for Find a time, conflict warnings, and shading on the Team view.</p>
              <KeepForm action={hoursSave} className="scroll-mt-24">
                <input type="hidden" name="userId" value={id} />
                  <div className="grid max-w-md gap-2 ">
                    {DAYS.map((d, i) => (
                      <div key={d} className="grid grid-cols-[4rem_1fr_1fr] items-center gap-2 rounded-lg bg-tint p-2">
                        <label className="flex min-h-10 items-center gap-2 text-sm font-semibold"><input type="checkbox" name={`on${i}`} defaultChecked={!!hours[String(i)]} className="size-5" /><span aria-hidden>{d}</span><span className="sr-only">{DAY_NAMES[i]}</span></label>
                        <input type="time" name={`s${i}`} defaultValue={hours[String(i)]?.[0] ?? "08:00"} aria-label={`${DAY_NAMES[i]} start`} className="min-h-10 w-full min-w-0 rounded-lg border border-line bg-white px-2 text-base tabular-nums hover:border-ink-faint/60 focus:border-blue focus:ring-2 focus:ring-blue/20 max-sm:[&::-webkit-calendar-picker-indicator]:hidden sm:text-sm xl:min-h-9 xl:px-1.5" />
                        <input type="time" name={`e${i}`} defaultValue={hours[String(i)]?.[1] ?? "17:00"} aria-label={`${DAY_NAMES[i]} end`} className="min-h-10 w-full min-w-0 rounded-lg border border-line bg-white px-2 text-base tabular-nums hover:border-ink-faint/60 focus:border-blue focus:ring-2 focus:ring-blue/20 max-sm:[&::-webkit-calendar-picker-indicator]:hidden sm:text-sm xl:min-h-9 xl:px-1.5" />
                      </div>
                    ))}
                  </div>
                <FormActions className="mt-4"><Button>Save hours</Button></FormActions>
              </KeepForm>
            </Card>
            <Card title="Time off">
              <TimeOffTable offs={offs} users={[u]} back={here("hours")} />
              <TimeOffForm back={here("hours")} userId={id} />
            </Card>
          </div>
        )}

        {tab === "phone" && (
          <div className="space-y-5">
            <Card title="Their own phone">
              {!softphoneEnabled() && <Notice tone="warn">Calls don’t run through the CRM yet, so this has no effect until they do.</Notice>}
              <p className="mb-2 text-sm">{phone ? <span className="font-semibold tabular-nums">{prettyPhone(u.phone)}</span> : <>No phone number yet. Add one on {go("profile", "Profile")}.</>}</p>
              <KeepForm action={personRings} className="scroll-mt-24">
                {hidden}
                <SwitchRow name="rings" defaultChecked={rings} disabled={!phone || !u.active} label="Rings when someone calls the business" description="They hear who’s calling and press 1 to take it." />
                <FormActions><Button disabled={!phone || !u.active}>Save</Button></FormActions>
              </KeepForm>
              <p className="mt-3 text-sm text-ink-soft">How long phones ring, the hours, and what happens when nobody answers are the same for everyone: <Link href="/settings/calls" className={link}>Calls</Link>.</p>
            </Card>
            <Card title="Phone in the CRM">
              {softphones.length ? (
                <ul className="-my-1 divide-y divide-line-soft text-sm">
                  {softphones.map((p) => (
                    <li key={p.id} className="flex min-h-11 items-center justify-between gap-3 py-2"><span>A browser, last open {prettyDateTime(p.seenAt)}</span><Badge tone={p.ready ? "green" : "gray"}>{p.ready ? "Turned on" : "Off"}</Badge></li>
                  ))}
                </ul>
              ) : <p className="text-sm text-ink-soft">{name} hasn’t turned on the phone in a browser yet. Owners turn it on from the phone button at the top of any page.</p>}
            </Card>
            <Card title="Notifications">
              <p className="text-sm">{pushes + tokens ? `On for ${pushes + tokens} device${pushes + tokens === 1 ? "" : "s"}.` : "Not turned on for any device."} <span className="text-ink-soft">Each person turns these on from their own device. What they cover is in <Link href="/settings/notifications" className={link}>Your notices</Link>.</span></p>
            </Card>
          </div>
        )}

        {tab === "access" && (
          <div className="space-y-5">
            <Card title="What they can see">
              <KeepForm action={personAccess} className="scroll-mt-24 space-y-3">
                {hidden}
                <Field label="Access" hint="Crew only see their own route: no prices, billing, clients or settings."><select name="role" defaultValue={u.role} className={inputCls}><option value="CREW">Crew</option><option value="OWNER">Owner</option></select></Field>
                <SwitchRow name="active" defaultChecked={u.active} label="Active" description="Can sign in and be given work. Turn it off when someone leaves; their history stays." />
                <FormActions><Button>Save access</Button></FormActions>
              </KeepForm>
            </Card>
            <Card title="Signed in on" actions={sessions.length > 0 && id !== me.id ? (
              <form action={signOutEverywhere}>{hidden}<ConfirmButton message={`Sign ${name} out everywhere? They can sign back in with a new email link.`} className={btn("secondary")}>Sign out everywhere</ConfirmButton></form>
            ) : undefined}>
              {sessions.length ? (
                <ul className="-my-1 divide-y divide-line-soft text-sm">
                  {sessions.map((x) => <li key={x.id} className="flex min-h-11 items-center justify-between gap-3 py-2"><span className="font-medium">{device(x.userAgent)}</span><span className="text-right text-ink-soft">last used {prettyDate(todayLocal(x.lastSeenAt))}</span></li>)}
                </ul>
              ) : <p className="text-sm text-ink-soft">Not signed in anywhere. {u.lastLoginAt ? `Last signed in ${prettyDateTime(u.lastLoginAt)}.` : "They have never signed in."}</p>}
            </Card>
            <Card title="Calendar">
                <label className="block">
                  <span className="mb-1 block text-sm font-semibold">Calendar feed</span>
                  <input readOnly value={feed} aria-describedby={`feed-${u.id}`} className="min-h-10 w-full select-all rounded-lg border border-line bg-tint px-3 py-2 font-mono text-base focus:border-blue focus:ring-2 focus:ring-blue/20 sm:text-[13px]" />
                </label>
                <p id={`feed-${u.id}`} className="mt-1 max-w-[70ch] text-xs text-ink-soft">Click the link to select it, then copy. Add it to Google, Apple or Outlook as a subscribed calendar; anyone with this link can see {name}’s schedule. Reset it if the link got out or they leave.</p>
                <form action={calendarReset} className="mt-3">
                  <input type="hidden" name="userId" value={u.id} />
                  <ConfirmButton message={`Make a new calendar link for ${name}? The old link stops working, so any calendar using it stops updating until the new one is added.`} className={btn("secondary")}>Reset calendar link</ConfirmButton>
                </form>
            </Card>
          </div>
        )}
      </div>
    </div>
  );
}
