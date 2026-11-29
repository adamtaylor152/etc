import { describe, expect, it } from "vitest";
import { pairs, timeline, verifyVideoSig, videoKey } from "@/server/before-after";

const photo = (id: string, kind: string) => ({ id, kind, storageKey: `k/${id}`, width: 4, height: 3 });

describe("before & after video", () => {
  it("pairs befores with afters in order, up to three, and names the files by what's in them", () => {
    const ps = pairs([photo("b1", "BEFORE"), photo("a1", "AFTER"), photo("b2", "BEFORE"), photo("p", "PROOF")]);
    expect(ps.map((p) => [p.before.id, p.after.id])).toEqual([["b1", "a1"]]);
    expect(pairs([photo("a1", "AFTER")])).toEqual([]);
    expect(pairs([1, 2, 3, 4].flatMap((n) => [photo(`b${n}`, "BEFORE"), photo(`a${n}`, "AFTER")]))).toHaveLength(3);
    expect(videoKey(ps)).toMatch(/^[a-f0-9]{16}$/);
    expect(videoKey(pairs([photo("b1", "BEFORE"), photo("a2", "AFTER")]))).not.toBe(videoKey(ps));
  });
  it("holds still as one long frame and lands exactly where each step ends", () => {
    const t = timeline([[1, 0.5], [1, 0], [2, 0]], 0.5, 10);
    expect(t[0]).toEqual({ at: 0.5, ms: 1000 });
    expect(t).toHaveLength(12);
    expect(t[10].at).toBe(0);
    expect(t[11]).toEqual({ at: 0, ms: 2000 });
  });
  it("needs its own signature", () => {
    expect(verifyVideoSig("v1", "x.mp4", null)).toBe(false);
    expect(verifyVideoSig("v1", "x.mp4", "nope")).toBe(false);
  });
});
