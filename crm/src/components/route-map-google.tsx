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

type Props = { mapsKey: string; stops: MapStop[]; areas: MapArea[]; depot: { lat: number; lng: number }; lines?: MapLine[] };

export default function RouteMapGoogle({ mapsKey, stops, areas, depot, lines = [] }: Props) {
  const el = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let off = false;
    const w = window as unknown as W;
    w.gm_authFailure = () => setFailed(true); // Google's hook for a refused key (wrong referrer, API not enabled)
    loadPlaces(mapsKey).then(async () => {
      const g = w.google?.maps;
      if (off || !el.current || !g) return;
      const [{ Map, Polyline, InfoWindow }, { Marker }, { LatLngBounds, SymbolPath }] = await Promise.all([g.importLibrary("maps"), g.importLibrary("marker"), g.importLibrary("core")]);
      if (off || !el.current) return;
      const map = new Map(el.current, { clickableIcons: false, streetViewControl: false, mapTypeControl: false, gestureHandling: "cooperative", styles: [{ featureType: "poi", stylers: [{ visibility: "off" }] }] });
      const bounds = new LatLngBounds();
      [depot, ...stops].forEach((p) => bounds.extend({ lat: p.lat, lng: p.lng }));
      map.fitBounds(bounds, 40);
      areas.forEach((a) => map.data.addGeoJson({ type: "Feature", geometry: a.geometry, properties: { name: a.name } }));
      map.data.setStyle({ strokeColor: "#1a68cc", strokeWeight: 2, fillColor: "#1a68cc", fillOpacity: 0.06, clickable: false });
      lines.forEach((l) => new Polyline({ map, path: l.pts.map(([lat, lng]) => ({ lat, lng })), strokeColor: l.color, strokeWeight: 3, strokeOpacity: 0.7 }));
      const info = new InfoWindow();
      // ponytail: classic Marker (deprecated, not removed); AdvancedMarkerElement needs a Map ID set up in Google Cloud
      stops.forEach((s) => {
        const m = new Marker({
          map, position: { lat: s.lat, lng: s.lng }, title: s.label,
          label: s.n != null ? { text: String(s.n), color: "#fff", fontSize: "13px", fontWeight: "600" } : undefined,
          icon: { path: SymbolPath.CIRCLE, scale: s.n == null ? 9 : 13, fillColor: s.done ? "#047857" : (s.color ?? "#14213d"), fillOpacity: 1, strokeColor: "#fff", strokeWeight: 2 },
        });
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
    return () => { off = true; };
  }, [mapsKey, stops, areas, depot, lines]);
  if (failed) return <RouteMapInner stops={stops} areas={areas} depot={depot} lines={lines} />;
  return <div ref={el} role="region" aria-label="Route map" className="h-72 w-full rounded-xl border border-line sm:h-96 lg:h-[min(26rem,calc(100dvh-22rem))] lg:min-h-64" />;
}
