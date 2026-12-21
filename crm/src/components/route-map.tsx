"use client";
import dynamic from "next/dynamic";
import type { ComponentProps } from "react";
export type { MapArea, MapLine, MapStop } from "./route-map-inner";

const loading = () => <div className="skeleton h-72 w-full rounded-xl border border-line sm:h-96 lg:h-[26rem]" role="status" aria-label="Loading the map" />;
const Leaflet = dynamic(() => import("./route-map-inner"), { ssr: false, loading });
const Google = dynamic(() => import("./route-map-google"), { ssr: false, loading });

/** Google Maps when there's a key; OpenStreetMap (Leaflet) without one, e.g. local dev and tests. */
export function RouteMap({ mapsKey, ...p }: ComponentProps<typeof Leaflet> & { mapsKey?: string }) {
  return mapsKey ? <Google mapsKey={mapsKey} {...p} /> : <Leaflet {...p} />;
}
