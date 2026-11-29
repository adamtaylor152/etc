// Point-in-polygon against City of Calgary community boundaries (seeded into Community).
// ponytail: all ~313 polygons held in memory and scanned linearly with a bbox pre-check; plenty fast at this size.
import booleanPointInPolygon from "@turf/boolean-point-in-polygon";
import type { MultiPolygon, Polygon } from "geojson";
import { db } from "./db";

export type Shape = { code: string; geometry: Polygon | MultiPolygon; bbox: [number, number, number, number] };
let shapes: Shape[] | null = null;

function bboxOf(g: Polygon | MultiPolygon): [number, number, number, number] {
  let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
  const rings = g.type === "Polygon" ? g.coordinates : g.coordinates.flat();
  for (const ring of rings) for (const [x, y] of ring) {
    minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
  }
  return [minX, minY, maxX, maxY];
}

export function findCommunity(list: Shape[], lat: number, lng: number): string | null {
  for (const s of list) {
    const [a, b, c, d] = s.bbox;
    if (lng < a || lng > c || lat < b || lat > d) continue;
    if (booleanPointInPolygon([lng, lat], s.geometry)) return s.code;
  }
  return null;
}

/** Kilometres from a point to the nearest edge of any of these communities: Infinity when there are none. Pure, unit-tested. */
export function kmToNearest(list: Shape[], codes: ReadonlySet<string>, lat: number, lng: number): number {
  // ponytail: flat-earth maths around the point, exact enough across one city.
  const kx = 111.32 * Math.cos((lat * Math.PI) / 180), ky = 110.57;
  let best = Infinity;
  for (const s of list) {
    if (!codes.has(s.code)) continue;
    for (const ring of s.geometry.type === "Polygon" ? s.geometry.coordinates : s.geometry.coordinates.flat()) {
      for (let i = 0; i + 1 < ring.length; i++) {
        const ax = (ring[i][0] - lng) * kx, ay = (ring[i][1] - lat) * ky, dx = (ring[i + 1][0] - lng) * kx - ax, dy = (ring[i + 1][1] - lat) * ky - ay;
        const t = dx || dy ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy))) : 0;
        best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
      }
    }
  }
  return best;
}

export type Area = "in" | "just_outside" | "outside" | "not_serviced" | "outside_calgary";
// ponytail: fixed distances from the nearest community we serve; make them a setting if the owner wants to tune them.
const JUST_OUTSIDE_KM = 1, OUTSIDE_KM = 5;
/** Where a point is against the City's communities and the ones we serve (`served`; none set up = everywhere in Calgary is ours). Pure, unit-tested. */
export function areaOf(list: Shape[], served: ReadonlySet<string>, lat: number, lng: number): { area: Area; code: string | null; km: number } {
  const code = findCommunity(list, lat, lng);
  if (!code) return { area: "outside_calgary", code, km: Infinity };
  if (!served.size || served.has(code)) return { area: "in", code, km: 0 };
  const km = kmToNearest(list, served, lat, lng);
  return { area: km <= JUST_OUTSIDE_KM ? "just_outside" : km <= OUTSIDE_KM ? "outside" : "not_serviced", code, km };
}

export function toShape(code: string, geometry: Polygon | MultiPolygon): Shape {
  return { code, geometry, bbox: bboxOf(geometry) };
}

const allShapes = async () => (shapes ??= (await db.community.findMany({ select: { code: true, geometry: true } }))
  .map((c) => toShape(c.code, c.geometry as unknown as Polygon | MultiPolygon)));

export async function communityFor(lat: number | null | undefined, lng: number | null | undefined): Promise<string | null> {
  if (lat == null || lng == null) return null;
  return findCommunity(await allShapes(), lat, lng);
}

/** A point against this business's service area, with the community's name. */
export async function serviceAreaAt(businessId: string, lat: number, lng: number) {
  const served = new Set((await db.serviceCommunity.findMany({ where: { businessId, active: true }, select: { communityCode: true } })).map((s) => s.communityCode));
  const at = areaOf(await allShapes(), served, lat, lng);
  const community = at.code ? (await db.community.findUnique({ where: { code: at.code }, select: { name: true } }))?.name ?? null : null;
  return { ...at, community };
}
