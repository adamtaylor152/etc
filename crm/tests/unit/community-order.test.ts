import { describe, expect, it } from "vitest";
import { matrixDist, orderCommunities } from "@/server/routing/order";

const depot = { lat: 50.913, lng: -114.117 };
const c = (code: string, lat: number, used = true) => ({ code, lat, lng: -114.117, used });

describe("automatic community order", () => {
  it("drives out through the communities with clients; empty ones keep their place at the end", () => {
    const list = [c("FAR", 50.95), c("EMPTY2", 50.92, false), c("NEAR", 50.92), c("MID", 50.93), c("EMPTY1", 50.99, false)];
    expect(orderCommunities(depot, list).map((x) => x.code)).toEqual(["NEAR", "MID", "FAR", "EMPTY2", "EMPTY1"]);
  });
  it("follows road minutes over the straight line, and ends near the depot", () => {
    // NEAR is closest as the crow flies but across the river: by road it is only quick from FAR.
    const near = c("NEAR", 50.92), mid = c("MID", 50.93), far = c("FAR", 50.95);
    const pts = [depot, near, mid, far];
    const m = [
      [0, 30, 5, 9],
      [30, 0, 30, 4],
      [5, 30, 0, 5],
      [9, 4, 5, 0],
    ];
    expect(orderCommunities(depot, [near, mid, far], matrixDist(pts, m)).map((x) => x.code)).toEqual(["MID", "FAR", "NEAR"]);
    // Coming home to the depot, the cheap way round is still MID, FAR, NEAR reversed or not: both cost 44, so the first found stays.
    expect(orderCommunities(depot, [near, mid, far], matrixDist(pts, m), depot).map((x) => x.code)).toEqual(["MID", "FAR", "NEAR"]);
  });
});
