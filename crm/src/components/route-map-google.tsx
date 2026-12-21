"use client";
// The route map on Google Maps (same key and loader as address autocomplete). Same picture as the Leaflet one: community
// outlines, numbered stops (or a dot in a person's colour), a line per person. If Google refuses the key, it shows the Leaflet map.
import { useEffect, useRef, useState } from "react";
import { loadPlaces } from "./address-field";
import RouteMapInner, { type MapArea, type MapLine, type MapStop } from "./route-map-inner";

// ponytail: loose typing instead of @types/google.maps for the handful of calls used here
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GMaps = { importLibrary: (name: string) => Promise<any> };
type W = { google?: { maps: GMaps }; gm_authFailure?: () => void };

// Google reports a refused key once per page load, so remember it for maps opened later without a reload.
let authFailed = false;
const NO_LINES: MapLine[] = []; // a fixed default: a new [] each render would redraw the map every render

type Props = { mapsKey: string; stops: MapStop[]; areas: MapArea[]; depot: { lat: number; lng: number }; lines?: MapLine[] };

export default function RouteMapGoogle({ mapsKey, stops, areas, depot, lines = NO_LINES }: Props) {
  const el = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mapRef = useRef<any>(null); // one map for the component's life; each draw only swaps what's on it
  const [failed, setFailed] = useState(() => authFailed);
  useEffect(() => {
    let off = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const drawn: { setMap: (m: null) => void }[] = [], features: any[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let info: any = null;
    const w = window as unknown as W;
    w.gm_authFailure = () => { authFailed = true; setFailed(true); }; // Google's hook for a refused key (wrong referrer, API not enabled)
    loadPlaces(mapsKey).then(async () => {
      const g = w.google?.maps;
      if (off || !el.current || !g) return;
      const [{ Map, Polyline, InfoWindow }, { Marker }, { LatLngBounds, SymbolPath }] = await Promise.all([g.importLibrary("maps"), g.importLibrary("marker"), g.importLibrary("core")]);
      if (off || !el.current) return;
      const map = (mapRef.current ??= new Map(el.current, { clickableIcons: false, streetViewControl: false, mapTypeControl: false, gestureHandling: "cooperative", styles: [{ featureType: "poi", stylers: [{ visibility: "off" }] }] }));
      const bounds = new LatLngBounds();
      [depot, ...stops].forEach((p) => bounds.extend({ lat: p.lat, lng: p.lng }));
      map.fitBounds(bounds, 40);
      areas.forEach((a) => features.push(...map.data.addGeoJson({ type: "Feature", geometry: a.geometry, properties: { name: a.name } })));
      map.data.setStyle({ strokeColor: "#1a68cc", strokeWeight: 2, fillColor: "#1a68cc", fillOpacity: 0.06, clickable: false });
      lines.forEach((l) => drawn.push(new Polyline({ map, path: l.pts.map(([lat, lng]) => ({ lat, lng })), strokeColor: l.color, strokeWeight: 3, strokeOpacity: 0.7 })));
      info = new InfoWindow();
      // ponytail: classic Marker (deprecated, not removed); AdvancedMarkerElement needs a Map ID set up in Google Cloud
      stops.forEach((s) => {
        const m = new Marker({
          map, position: { lat: s.lat, lng: s.lng }, title: s.label,
          label: s.n != null ? { text: String(s.n), color: "#fff", fontSize: "13px", fontWeight: "600" } : undefined,
          icon: { path: SymbolPath.CIRCLE, scale: s.n == null ? 9 : 13, fillColor: s.done ? "#047857" : (s.color ?? "#14213d"), fillOpacity: 1, strokeColor: "#fff", strokeWeight: 2 },
        });
        drawn.push(m);
        m.addListener("click", () => {
          const a = document.createElement("a");
          a.href = `/visits/${s.id}`;
          a.style.fontWeight = "600";
          a.textContent = `${s.n != null ? `${s.n}. ` : ""}${s.label}`;
          info.setContent(a);
          info.open({ map, anchor: m });
        });
      });
    }).catch(() => setFailed(true));
    return () => {
      off = true;
      drawn.forEach((o) => o.setMap(null));
      features.forEach((f) => mapRef.current?.data.remove(f));
      info?.close();
    };
  }, [mapsKey, stops, areas, depot, lines]);
  if (failed) return <RouteMapInner stops={stops} areas={areas} depot={depot} lines={lines} />;
  return <div ref={el} role="region" aria-label="Route map" className="h-72 w-full rounded-xl border border-line sm:h-96 lg:h-[min(26rem,calc(100dvh-22rem))] lg:min-h-64" />;
}
