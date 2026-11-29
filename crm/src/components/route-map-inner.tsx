"use client";
// Leaflet map: community outlines, stops (numbered, or a plain dot in a person's colour when several people's are mixed), and a line per person joining their stops in order (straight segments). Loaded client-only (Leaflet needs window).
import "leaflet/dist/leaflet.css";
import L from "leaflet";
import { GeoJSON, MapContainer, Marker, Polyline, Popup, TileLayer } from "react-leaflet";
import type { GeoJsonObject } from "geojson";

export type MapStop = { id: string; /** Its place on the route; left out when several people's stops are mixed. */ n?: number; lat: number; lng: number; label: string; done: boolean; color?: string };
export type MapArea = { code: string; name: string; geometry: GeoJsonObject };
export type MapLine = { color: string; pts: [number, number][] };

const icon = (n: number | undefined, done: boolean, color = "#14213d", size = n == null ? 20 : 28) => L.divIcon({
  className: "",
  html: `<div style="width:${size}px;height:${size}px;border-radius:50%;background:${done ? "#047857" : color};color:#fff;border:2px solid #fff;box-shadow:0 1px 4px rgba(20,33,61,.4);display:flex;align-items:center;justify-content:center;font:600 13px system-ui;font-variant-numeric:tabular-nums">${n ?? ""}</div>`,
  iconSize: [size, size], iconAnchor: [size / 2, size / 2],
});

export default function RouteMapInner({ stops, areas, depot, lines = [] }: { stops: MapStop[]; areas: MapArea[]; depot: { lat: number; lng: number }; lines?: MapLine[] }) {
  const pts: [number, number][] = [[depot.lat, depot.lng], ...stops.map((s) => [s.lat, s.lng] as [number, number])];
  const bounds = L.latLngBounds(pts).pad(0.15);
  return (
    <MapContainer bounds={bounds} scrollWheelZoom={false} className="h-72 w-full rounded-xl border border-line sm:h-96 lg:h-[min(26rem,calc(100dvh-22rem))] lg:min-h-64" style={{ zIndex: 0 }}>
      <TileLayer url="https://tile.openstreetmap.org/{z}/{x}/{y}.png" attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' maxZoom={19} />
      {areas.map((a) => (
        <GeoJSON key={a.code} data={a.geometry} style={{ color: "#1a68cc", weight: 2, fillOpacity: 0.06 }} />
      ))}
      {lines.map((l, i) => <Polyline key={i} positions={l.pts} pathOptions={{ color: l.color, weight: 3, opacity: 0.7 }} />)}
      {stops.map((s) => (
        <Marker key={s.id} position={[s.lat, s.lng]} icon={icon(s.n, s.done, s.color)}>
          <Popup><a href={`/visits/${s.id}`} style={{ fontWeight: 600 }}>{s.n != null && `${s.n}. `}{s.label}</a></Popup>
        </Marker>
      ))}
    </MapContainer>
  );
}
