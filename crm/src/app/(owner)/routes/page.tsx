// Route: map + sheet of today's (or a storm's) stops, grouped by community in service-area order.
// The order is the standing route (auto-ordered by drive time, reused every storm) unless this day was reordered on
// its own. Drag or ↑/↓ to reorder, then choose "this day only" or "every time". Shows an ETA per stop and totals per
// person (road times when ROUTING_URL is set, straight-line estimates otherwise). One person's stops alone with ?who=
// (theirs run in time order; several people's, mixed, can't). Prints on letter paper.
import { requireOwner } from "@/server/auth";
import type { GeoJsonObject } from "geojson";
import Link from "next/link";
import { ChevronLeft, ChevronRight, Eye, EyeOff, Navigation, Printer, TriangleAlert } from "lucide-react";
import { Flash } from "@/components/flash";
import { DatePick } from "@/components/auto-submit";
import { RouteReorder } from "@/components/field/route-reorder";
import { RouteMap } from "@/components/route-map";
import { mapsKey } from "@/server/clients";
import { Badge, Button, ButtonLink, Card, Empty, Field, Input, PageHeader, btn, figure, inputCls, PeopleChips } from "@/components/ui";
import { addDays, fromLocalInput, prettyDate, prettyTime, todayLocal } from "@/server/dates";
import { business, businessId, db } from "@/server/db";
import { ON_ROUTE } from "@/server/progress";
import { clientName } from "@/server/queries";
import { onDay, depotOf, mapsLink, routeEtas, routeVisits } from "@/server/routing";
import { duration } from "@/server/routing/eta";
import { carsWords } from "@/server/booking/validate";
import { carsByVisit, meltByVisit, sizeNote } from "@/server/runner";
import { isSnowVisit } from "@/server/ops/visit-times";
import { VISIT_STATUS_LABEL } from "@/server/status/job";
import { TeamPace } from "@/components/team-pace";
import { teamPace } from "@/server/ops/team-pace";
import { routeAutoOrder, routeReorder, routeSplit } from "../route-actions";

export const metadata = { title: "Route" };

export default async function Routes({ searchParams }: PageProps<"/routes">) {
  const me = await requireOwner();
  const sp = await searchParams;
  const bid = await businessId();
  const biz = await business();
  const storm = sp.storm ? await db.snowEvent.findFirst({ where: { id: String(sp.storm), businessId: bid } }) : null;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(sp.date)) ? String(sp.date) : todayLocal();
  const showDone = sp.done === "1";
  const states = showDone ? undefined : { in: ["SCHEDULED", "EN_ROUTE", "IN_PROGRESS"] as ("SCHEDULED" | "EN_ROUTE" | "IN_PROGRESS")[] };
  const all = await routeVisits(bid, storm ? { snowEventId: storm.id, state: states } : { ...onDay(day), state: states });
  const team = await db.user.findMany({ where: { businessId: bid, active: true }, select: { id: true, name: true, email: true, startLat: true, startLng: true }, orderBy: { createdAt: "asc" } });
  const label = (u: { name: string | null; email: string }) => u.name || u.email.split("@")[0];
  // Whose stops: "none" is nobody's. A stop two people share is on both their routes.
  const isOn = (v: (typeof all.visits)[number], id: string) => (id === "none" ? !v.assignees.length : v.assignees.some((a) => a.userId === id));
  const nameOf = (id: string) => (id === "none" ? "Unassigned" : label(team.find((u) => u.id === id)!));
  const having = (list: typeof all.visits) => [...team.map((u) => u.id), "none"].filter((id) => list.some((v) => isOn(v, id)));
  const whose = having(all.visits);
  const who = [...team.map((u) => u.id), "none"].find((id) => id === sp.who) ?? "";
  const visits = who ? all.visits.filter((v) => isOn(v, who)) : all.visits;
  const groups = all.groups.map((g) => ({ ...g, visits: g.visits.filter((v) => visits.includes(v)) })).filter((g) => g.visits.length);
  // An empty page is either a day with nothing on it or one that's all finished: only the second has done stops to show.
  const [cars, melt] = await Promise.all([carsByVisit(visits), meltByVisit(visits)]);
  const finished = visits.length || showDone ? 0 : await db.visit.count({ where: { businessId: bid, ...ON_ROUTE, AND: [storm ? { snowEventId: storm.id } : onDay(day), ...(who ? [{ assignees: who === "none" ? { none: { user: { active: true } } } : { some: { userId: who } } }] : [])] } });
  const nothing = !visits.length && !finished && !showDone;
  // ETAs run from a set-off time: ?start=HH:MM, else now for today or a storm, else 8am.
  const setOff = /^\d{2}:\d{2}$/.test(String(sp.start)) ? String(sp.start) : null;
  const startAt = (!storm && fromLocalInput(`${day}T${setOff ?? "08:00"}`)) || new Date();
  const from = setOff || storm || day !== todayLocal() ? startAt : new Date();
  const every = `${storm ? `/routes?storm=${storm.id}` : `/routes?date=${day}`}${setOff && !storm ? `&start=${setOff}` : ""}`;
  const base = `${every}${who ? `&who=${who}` : ""}`;
  const here = `${base}${showDone ? "&done=1" : ""}`;
  // Times a person at a time: each one's stops, in route order.
  const open = visits.filter((v) => v.state === "SCHEDULED" || v.state === "EN_ROUTE" || v.state === "IN_PROGRESS");
  const drivers = who ? [who] : having(open);
  // Where someone is now (on site, then on the way) is where their times start from, wherever it sits in the order.
  const nowAt = (v: (typeof open)[number]) => (v.state === "IN_PROGRESS" ? 0 : v.state === "EN_ROUTE" ? 1 : 2);
  const runs = await Promise.all((drivers.length ? drivers : ["none"]).map((id) => routeEtas(bid, open.filter((v) => isOn(v, id)).sort((a, b) => nowAt(a) - nowAt(b)).map((v) => ({ ...v, assignees: id === "none" ? [] : [{ userId: id }] })), from)));
  const times = { people: runs.flatMap((r) => r.people), road: runs.every((r) => r.road), serviceMin: runs[0].serviceMin, usual: new Map(runs.flatMap((r) => [...r.usual])) };
  const etas = (id: string) => runs.flatMap((r, i) => { const t = r.stops.get(id); return t ? [{ ...t, name: nameOf(drivers[i]) }] : []; });
  const mixed = !who && drivers.length > 1;
  // Mixed, a stop is told apart by its person's colour, in the list and on the map: a number would be its place among everyone's.
  const dot = (v: (typeof visits)[number]) => times.people.find((p) => p.id === (v.assignees[0]?.userId ?? ""))?.color ?? "#94a3b8";
  // Where each person is now. The list keeps the route's order (it is what the reorder arrows move), so this goes above it.
  const nowStops = drivers.flatMap((id) => open.filter((v) => v.state !== "SCHEDULED" && isOn(v, id)).sort((a, b) => nowAt(a) - nowAt(b)).slice(0, 1).map((v) => ({ id, v })));
  // Ahead or behind, while the route is being worked (today's, or a storm still going). It needs the done stops too.
  const live = storm ? storm.status === "ACTIVE" : day === todayLocal();
  const pace = live && open.length ? (await teamPace(bid, showDone ? all.visits : (await routeVisits(bid, storm ? { snowEventId: storm.id } : onDay(day))).visits)).filter((p) => !who || p.id === who) : [];
  const stopNo = new Map(visits.map((v, i) => [v.id, i + 1]));
  const codes = groups.map((g) => g.code).filter((c): c is string => !!c);
  const areas = codes.length ? await db.community.findMany({ where: { code: { in: codes } }, select: { code: true, name: true, geometry: true } }) : [];
  const stops = visits.filter((v) => v.property.lat != null && v.property.lng != null).map((v) => ({
    id: v.id, lat: v.property.lat!, lng: v.property.lng!, label: v.property.formatted, done: v.state === "COMPLETED", ...(mixed ? { color: dot(v) } : { n: stopNo.get(v.id)! }),
  }));
  // One tap opens Google Maps with the next stops in order (phones handle ~3 waypoints reliably).
  const starters = team.filter((u) => u.startLat != null && u.startLng != null);
  // One person's, yours first. Mixed, it would drive one van between two people's stops.
  const maps = [...drivers].sort((a, b) => Number(b === me.id) - Number(a === me.id)).flatMap((id) => {
    const next = open.filter((v) => isOn(v, id)).slice(0, 4).map((v) => v.property.formatted);
    return next.length < 2 ? [] : [{ id, text: `Navigate ${drivers.length < 2 && !who || id === "none" ? "the" : `${nameOf(id)}’s`} next ${next.length} ${id === "none" && drivers.length > 1 ? "unassigned " : ""}stops`, href: `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(next.at(-1)!)}&waypoints=${encodeURIComponent(next.slice(0, -1).join("|"))}` }];
  });
  const dayBtn = "inline-flex size-11 shrink-0 items-center justify-center rounded-lg border border-line bg-white text-ink-soft shadow-sm hover:bg-tint hover:text-navy sm:size-10";
  return (
    <>
      <PageHeader
        title={storm ? `Route · ${storm.name}` : `Route · ${prettyDate(day)}`}
        sub={nothing ? "No stops" : <span className="tabular-nums">{figure(visits.length)} stop{visits.length === 1 ? "" : "s"}{showDone ? "" : " left"}{who && ` · ${nameOf(who)}`}</span>}
        actions={<div className="no-print flex flex-wrap items-center gap-2">
          {!storm && (
            // One control: step a day either way, or pick one (the page reloads on the day picked).
            // The picker's own "Day" label is pulled to the front of the group, so it reads: Day, back, date, forward.
            <div className="flex items-center gap-1 [&_label]:contents [&_label>span]:order-first [&_label>span]:mr-1" role="group" aria-label="Day">
              <Link href={`/routes?date=${addDays(day, -1)}${who && `&who=${who}`}`} className={dayBtn} aria-label="Previous day"><ChevronLeft className="size-4" aria-hidden /></Link>
              <DatePick key={day} date={day} who={who || undefined} />
              <Link href={`/routes?date=${addDays(day, 1)}${who && `&who=${who}`}`} className={dayBtn} aria-label="Next day"><ChevronRight className="size-4" aria-hidden /></Link>
            </div>
          )}
          {!nothing && <ButtonLink href={`${base}${showDone ? "" : "&done=1"}`}>{showDone ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}{showDone ? "Hide done" : "Show done"}</ButtonLink>}
          <a href="javascript:print()" className={btn("secondary")}><Printer className="size-4" aria-hidden />Print</a>
        </div>}
      />
      <Flash error={sp.error} />
      {(who || whose.length > 1) && (
        <nav aria-label="Whose stops" className="no-print mb-4 flex flex-wrap gap-1.5">
          {["", ...new Set([...whose, ...(who ? [who] : [])])].map((id) => (
            <Link key={id} href={`${every}${id && `&who=${id}`}${showDone ? "&done=1" : ""}`} aria-current={id === who ? "true" : undefined}
              className={`inline-flex min-h-9 items-center gap-1.5 rounded-full border px-3 text-sm font-medium ${id === who ? "border-blue/30 bg-blue/8 font-semibold text-blue-deep" : "border-line bg-white text-ink-soft hover:border-ink-faint/60 hover:text-navy"}`}>
              {id ? nameOf(id) : "Everyone"}<span className="tabular-nums opacity-80">{figure(id ? all.visits.filter((v) => isOn(v, id)).length : all.visits.length)}</span>
            </Link>
          ))}
        </nav>
      )}
      <div className="grid items-start gap-5 lg:grid-cols-2 print:block [&>*]:min-w-0">{/* min-w-0: the stops must wrap, not widen the page */}
        <div className="space-y-5 max-lg:contents lg:sticky lg:top-20">{/* phones: map, stops, then the planning tools */}
            {stops.length > 0 && (
              <div className="no-print">
                <RouteMap mapsKey={mapsKey()} stops={stops} areas={areas.map((a) => ({ code: a.code, name: a.name, geometry: a.geometry as unknown as GeoJsonObject }))} depot={depotOf(biz)} lines={times.people.map((p) => ({ color: p.color, pts: p.path.map((q) => [q.lat, q.lng] as [number, number]) }))} />
                {maps[0] && <a href={maps[0].href} className={btn("primary", "mt-3 min-h-12! w-full")}><Navigation className="size-4" aria-hidden />{maps[0].text}</a>}
                {maps.length > 1 && (
                  <details className="mt-1">
                    <summary className="inline-flex min-h-10 items-center text-sm font-semibold text-blue hover:text-blue-deep">Someone else’s stops</summary>
                    <div className="space-y-2">{maps.slice(1).map((m) => <a key={m.id} href={m.href} className={btn("secondary", "w-full")}><Navigation className="size-4" aria-hidden />{m.text}</a>)}</div>
                  </details>
                )}
              </div>
            )}
            <Card title="Plan this route" className="no-print max-lg:order-last">
                {!storm && (
                  <form className="mb-4 border-b border-line-soft pb-4">
                    <input type="hidden" name="date" value={day} />{who && <input type="hidden" name="who" value={who} />}{showDone && <input type="hidden" name="done" value="1" />}
                    <div className="flex items-end gap-2">
                      <div className="min-w-0 flex-1"><Field label="Set off at"><Input key={`${day}-${setOff}`} type="time" name="start" defaultValue={setOff ?? (day === todayLocal() ? "" : "08:00")} /></Field></div>
                      <Button variant="secondary">Update times</Button>
                    </div>
                    <p className="mt-1.5 text-xs text-ink-soft">Arrival times are worked out from this. Left blank, today’s route runs from now and other days from 8:00 a.m.</p>
                  </form>
                )}
                <form action={routeAutoOrder}>
                  <input type="hidden" name="back" value={here} />
                  <div className="flex flex-wrap items-center gap-2">
                    {starters.length > 0 && <select name="from" aria-label="Auto-order starting from" className={`${inputCls} w-auto min-w-44 flex-1`}><option value="">From the depot</option>{starters.map((u) => <option key={u.id} value={u.id}>From {label(u)}’s start</option>)}</select>}
                    <Button variant="secondary">Auto-order</Button>
                  </div>
                  <p className="mt-1.5 text-xs text-ink-soft">Re-plans the standing route for every day by drive time, and clears any day-only orders.</p>
                </form>
                {!who && visits.length > 1 && team.length > 1 && (
                  <details className="mt-4 border-t border-line-soft pt-4">
                    <summary className="flex min-h-8 items-center text-sm font-semibold max-sm:min-h-11">Split this route between people</summary>
                    <form action={routeSplit} className="mt-2">
                      <input type="hidden" name="back" value={here} />{storm ? <input type="hidden" name="storm" value={storm.id} /> : <input type="hidden" name="date" value={day} />}
                      <PeopleChips people={team.map((u) => ({ id: u.id, name: label(u) }))} checked label="Split between" />
                      <Button variant="secondary" className="mt-3">Split route</Button>
                      <p className="mt-2 text-xs text-ink-soft">Keeps each community together and evens out the estimated time (driving plus {times.serviceMin} min a stop). Replaces who’s assigned to open stops.</p>
                    </form>
                  </details>
                )}
            </Card>
        </div>
        <div className="space-y-5 max-lg:contents">
          {times.people.length > 0 && (
            <Card title="Time on the road" className="print:mb-4">
              <div className="-mx-1 overflow-x-auto px-1">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-xs font-medium text-ink-soft"><th scope="col" className="pb-2 text-left font-medium">Person</th><th scope="col" className="pb-2 pl-3 text-right font-medium">Stops</th><th scope="col" className="pb-2 pl-3 text-right font-medium max-sm:hidden">Driving</th><th scope="col" className="pb-2 pl-3 text-right font-medium">In all</th><th scope="col" className="pb-2 pl-3 text-right font-medium">Back, as planned</th></tr>
                  </thead>
                  <tbody className="divide-y divide-line-soft border-t border-line-soft">
                    {times.people.map((p) => (
                      <tr key={p.id}>
                        <th scope="row" className="py-2.5 text-left font-semibold"><span className="inline-flex items-center gap-2"><span className="size-2.5 shrink-0 rounded-full" style={{ background: p.color }} aria-hidden />{p.name}</span></th>
                        <td className="py-2.5 pl-3 text-right">{p.stops}</td>
                        <td className="whitespace-nowrap py-2.5 pl-3 text-right max-sm:hidden">{duration(p.driveMin)}</td>
                        <td className="whitespace-nowrap py-2.5 pl-3 text-right font-semibold">{duration(p.totalMin)}</td>
                        <td className="whitespace-nowrap py-2.5 pl-3 text-right">{prettyTime(p.finish)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {pace.length > 0 && <div className="no-print mt-4 border-t border-line-soft pt-3"><h3 className="mb-2 text-xs font-medium text-ink-soft">Pace so far today</h3><TeamPace rows={pace} storm={!!storm} /></div>}
              <p className="mt-3 max-w-[70ch] text-xs text-ink-soft">Setting off {prettyTime(from)}, {times.serviceMin} min a stop (or what a property usually takes, once it has 3 timed visits), including the drive back. {times.road ? "Road drive times." : "Straight-line estimates at 30 km/h (no road routing)."} Times are estimates.{pace.length > 0 && " “Back, as planned” is the plan from here; the pace line is how today is going, to the last stop and not the drive back, so the two can differ."}</p>
            </Card>
          )}
        {nowStops.length > 0 && (
          <Card title="Now" className="no-print">
            <ul className="-my-1 divide-y divide-line-soft text-sm">
              {nowStops.map(({ id, v }) => (
                <li key={`${id}${v.id}`} className="flex items-center gap-2.5 py-1.5">
                  <span className="size-2.5 shrink-0 rounded-full" style={{ background: times.people.find((p) => p.id === (id === "none" ? "" : id))?.color ?? "#94a3b8" }} aria-hidden />
                  <span className="min-w-0"><span className="font-semibold">{id === "none" ? "Someone" : nameOf(id)}</span> is {v.state === "IN_PROGRESS" ? "on site at" : "on the way to"} <Link href={`/visits/${v.id}`} className="font-semibold text-blue hover:text-blue-deep">{v.property.formatted.replace(/, Calgary.*$/, "")}</Link>{!mixed && <span className="text-ink-soft"> (stop {stopNo.get(v.id)})</span>}</span>
                </li>
              ))}
            </ul>
          </Card>
        )}
        {groups.length ? (
          <div className="space-y-5">
            {groups.map((g) => (
              <Card key={g.code ?? "none"} title={g.name} actions={<span className="text-xs font-medium tabular-nums text-ink-soft">{figure(g.visits.length)} stop{g.visits.length === 1 ? "" : "s"}</span>} className="print:break-inside-avoid">
                <div className="-my-1">
                  <RouteReorder action={routeReorder} hidden={{ back: here }} start={stopNo.get(g.visits[0]?.id) ?? 1}
                    saves={[
                      { label: storm ? "This storm only" : "This day only", scope: "day", hint: storm ? "Only this storm’s visits move. The standing route stays as it is." : `Only ${prettyDate(day)} changes. The standing route stays as it is.`, primary: true },
                      { label: "Every time", scope: "always", hint: "Becomes the standing route, used for every day and storm from now on." },
                    ]}
                    items={g.visits.map((v) => {
                      const done = v.state === "COMPLETED";
                      const arrive = etas(v.id);
                      const unchecked = sizeNote(isSnowVisit(v), v.property);
                      return { id: v.id, node: (
                        <div className={`flex items-start gap-3 py-3 ${done ? "opacity-60" : ""}`}>
                          {mixed
                            ? <span className="mt-2 size-3 shrink-0 rounded-full print:hidden" style={{ background: dot(v) }} aria-hidden />
                            : <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-navy text-xs font-semibold tabular-nums text-white"><span className="sr-only">Stop </span><span className="reorder-n" /></span>}
                          <Link href={`/visits/${v.id}`} className="group min-w-0 flex-1 rounded-md">
                            <span className="block font-semibold group-hover:text-blue-deep">{v.property.formatted.replace(/, Calgary.*$/, "")}</span>
                            {(v.property.routePriority || unchecked) && (
                              <span className="mt-1 flex flex-wrap gap-1.5">{v.property.routePriority && <Badge tone="blue">Do first</Badge>}{unchecked && <Badge tone="amber">Size not checked</Badge>}</span>
                            )}
                            <span className="mt-0.5 block text-sm text-ink-soft">
                              {clientName(v.job.client)} · {v.isRedo ? <span className="font-semibold text-red-700">Redo</span> : v.isReturn ? <span className="font-semibold text-navy">Return visit</span> : v.job.kind === "SNOW_PLAN" ? "Every snowfall" : v.job.title}
                              {(v.state === "COMPLETED" ? v.iceMeltApplied : melt.get(v.id)) ? " · ice melt" : ""}{cars.get(v.id) ? ` · ${carsWords(cars.get(v.id)!)}` : ""}{v.pushNumber && v.pushNumber > 1 ? ` · push ${v.pushNumber}` : ""}
                              {!who && !(mixed && v.state === "SCHEDULED") && v.assignees.length > 0 && ` · ${team.filter((u) => v.assignees.some((a) => a.userId === u.id)).map(label).join(", ")}`}
                              {times.usual.has(v.id) && ` · usually ${times.usual.get(v.id)} min`}
                            </span>
                            {v.property.accessNotes && <span className="mt-1 flex gap-1.5 text-sm font-medium text-amber-900"><TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />{v.property.accessNotes}</span>}
                          </Link>
                          <span className="flex shrink-0 flex-col items-end gap-1.5">
                            {v.state === "SCHEDULED" && arrive.map((eta) => <span key={eta.name} className="whitespace-nowrap pt-0.5 text-right text-sm font-semibold tabular-nums" title={`${duration(eta.driveMin)} drive`}><span className="sr-only">Arriving about </span><span aria-hidden>~</span>{prettyTime(eta.eta)}{drivers.length > 1 && <span className="block max-w-28 truncate text-xs font-normal text-ink-soft">{eta.name}</span>}</span>)}
                            {v.state !== "SCHEDULED" && <Badge tone={done ? "green" : v.state === "SKIPPED" || v.state === "CANCELLED" ? "gray" : "blue"}>{done ? "Done" : v.state === "SKIPPED" ? "Skipped" : v.state === "CANCELLED" ? "Cancelled" : VISIT_STATUS_LABEL[v.state as "EN_ROUTE" | "IN_PROGRESS"]}</Badge>}
                            <a href={mapsLink(v.property.formatted)} aria-label={`Navigate to ${v.property.formatted}`} className={btn("secondary", "no-print sm:min-h-9! px-3!")}><Navigation className="size-3.5" aria-hidden />Go</a>
                          </span>
                          <span className="hidden size-6 shrink-0 rounded border-2 border-navy print:block" aria-hidden />
                        </div>
                      ) };
                    })} />
                </div>
              </Card>
            ))}
          </div>
        ) : <Empty action={finished > 0 ? <ButtonLink href={`${base}&done=1`}>Show done stops</ButtonLink> : <ButtonLink href="/schedule">Open the schedule</ButtonLink>}>{finished > 0 ? `Nothing left ${who ? `for ${nameOf(who)}` : "on this route"}.` : `No stops ${who ? `for ${nameOf(who)} ` : ""}${storm ? "in this storm" : `on ${prettyDate(day)}`}.`}</Empty>}
        </div>
      </div>
    </>
  );
}
