import { describe, expect, it } from "vitest";
import { attachMap, productionHistory, type Production } from "./production-map";

const v = { n: 1, fps: 25, name: "tiny.mp4", duration: 20 };
const comments = [{ id: "one", version: 1, t: 1.5 }, { id: "two", version: 1 }];
const digest = "ab".repeat(32);
function cut(n: number, data: object): Production {
  const version = { ...v, n };
  return { version, map: attachMap(undefined, { ...data }, version, comments, n) };
}

describe("optional Review production records", () => {
  it("keeps CSV narration, full source fields, timecodes and independent cue sheets", () => {
    const { map } = cut(1, {
      groups: '\uFEFFShot group,In (25 fps),Out (25 fps),Source,Voice\r\n1,00:00:01:05,00:00:03:12,b1,"It\'s ""time"",\nalready."\r\n',
      effects: "Seconds,Sound,Duration\n1.26,tap,0.5",
      music: "In,Out,Scene,Recording,Source in,Source out\n0,3,garden,wind,10,13",
    });
    expect(map?.groups?.[0]).toEqual(expect.objectContaining({
      start: 1.2, end: 3.48, key: "b1", raw: expect.objectContaining({ Voice: 'It\'s "time",\nalready.' }),
    }));
    expect(map?.effects?.[0].end).toBe(1.76);
    expect(map?.music?.[0].raw.Recording).toBe("wind");
    expect(attachMap(map, { music: [] }, v, comments, 2)).toMatchObject({ groups: map?.groups, music: [], revision: 2 });
  });
  it("traces a comment by source instant and beat without losing a separate response elsewhere", () => {
    const a = cut(1, { groups: [{ start: 1, end: 3, from: 10, span: 4, src: "clip", key: "A" }] });
    const b = cut(2, { groups: [
      { start: 0, end: 1, key: "A", src: "other" },
      { start: 3, end: 6, src: "clip", from: 10, key: "B" },
    ], responses: [{ comment_id: "one", at: 15, key: "C", text: "Moved the payoff" }] });
    const result = productionHistory([a, b, { version: { ...v, n: 3 } }], { trace: "true" }, comments);
    expect(result.notes?.[0].destinations).toMatchObject([
      {
        version: 2, responses: [{ key: "C", at: 15 }],
        layers: [{ match: "mixed", candidates: [{ reasons: ["beat"] }, { reasons: ["source"], check_at: 4 }] }],
      },
      { version: 3, layers: [{ match: "unmatched" }] },
    ]);
    expect(result.notes?.[1].destinations[0].layers).toEqual([]);
  });
  it("shows supplied hash changes and preserves ambiguous keys", () => {
    const a = cut(1, { groups: [{ start: 0, key: "X", sha256: digest }, { start: 5, key: "Y" }] });
    const b = cut(2, { groups: [{ start: 0, key: "X", sha256: "cd".repeat(32) }, { start: 4, key: "Y" }, { start: 9, key: "Y" }] });
    expect(productionHistory([a, b], { version: "1", compare_to: "2" }, comments)).toMatchObject({
      comparison: { by_key: [{ key: "X", digest: "different" }, { key: "Y", digest: "ambiguous" }] },
    });
  });
  it("rejects bad timecodes, invalid IDs, incomplete CSV and reversed ranges", () => {
    for (const groups of ["In,Out\n00:00:01:25,3", "In,Out\n1", "In,Out\n2,1", "In,Out\n1,\"2", [{}]])
      expect(() => cut(1, { groups })).toThrow();
    expect(() => cut(1, { responses: [{ comment_id: "unknown", at: "0:02" }] })).toThrow();
  });
});
