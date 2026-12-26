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
  it("keeps responses filed on the original cut separate from changes in later cuts", () => {
    const a = cut(1, { responses: [{ comment_id: "two", text: "Keep the opening." }] });
    const b = cut(2, { responses: [{ comment_id: "two", text: "Moved the title." }] });
    const trace = productionHistory([a, b], { trace: "true", versions: "2" }, comments);
    expect(trace.notes?.[0].original_responses).toEqual([]);
    expect(trace.notes?.[1].original_responses).toEqual(a.map!.responses);
    expect(trace.notes?.[1].destinations).toEqual([{ version: 2, responses: b.map!.responses, layers: [] }]);
  });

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
  it("isolates picture, voice and cue uses and clips preview handles to each cut", () => {
    const changed = "cd".repeat(32);
    const voice = { key: "X", layer: "voice", start: 0, end: 2, sha256: digest };
    const a = cut(1, {
      groups: [{ key: "X", start: 0, end: 2, sha256: digest }, voice],
      music: [{ key: "X", start: 0, end: 5, sha256: digest }],
      outputs: "output,key,layer\nmaster,X,picture\nmaster,X,voice\nnarration,X,voice\nshort,X,captions\nmix,X,music",
    });
    const b = cut(2, {
      groups: [{ key: "X", start: 17, end: 19, sha256: changed }, voice],
      music: [{ key: "X", start: 2, end: 7, sha256: digest }],
      outputs: [{ output: "master", key: "X", sha256: digest }, { output: "thumbnail", key: "X" }],
    });
    expect(productionHistory([a, b], { version: "1", compare_to: "2", handles_s: "2" }, comments, "cut")).toMatchObject({
      comparison: {
        by_key: [
          { layer: "picture", digest: "different", timing: "different", preview: [
            { review: "cut", n: 1, start_s: 0, end_s: 4 }, { review: "cut", n: 2, start_s: 15, end_s: 20 },
          ] },
          { layer: "voice", digest: "same", timing: "same" },
          { layer: "music", digest: "same", timing: "different", preview: [{ start_s: 0, end_s: 7 }, { start_s: 0, end_s: 9 }] },
        ],
        outputs: [
          { output: "master", input_impact: "changed", timing_impact: "changed", target_inputs: "changed",
            before: [{ layer: "picture", status: "different" }, { layer: "voice", status: "same" }],
            after: [{ used: digest, current: changed }] },
          { output: "narration", input_impact: "unchanged", timing_impact: "unchanged", target_inputs: "unknown" },
          { output: "short", input_impact: "unknown", timing_impact: "unknown" },
          { output: "mix", input_impact: "unchanged", timing_impact: "changed" },
          { output: "thumbnail", input_impact: "unknown", target_inputs: "unchanged" },
        ],
      },
    });
  });
  it("preserves earlier input evidence through later changes to a map", () => {
    const groups = [{ key: "X", start: 0, sha256: digest }];
    const a = cut(1, { groups, outputs: [{ output: "delivery", key: "X" }] });
    const replacement = [{ key: "X", start: 0, sha256: "cd".repeat(32) }];
    a.map = attachMap(a.map, { groups: replacement }, a.version, comments, 3);
    const b = cut(2, { groups: replacement });
    expect(productionHistory([a, b], { version: "1", compare_to: "2" }, comments)).toMatchObject({
      comparison: { outputs: [{ input_impact: "changed", before: [{ used: digest }] }] },
    });
  });
  it("keeps output uses without a map and leaves missing or duplicate target hashes unknown", () => {
    const a = cut(1, { outputs: [{ output: "caption", key: 1, sha256: digest }, { output: "voice", key: 2 }] });
    const b = cut(2, { groups: [{ key: 1, start: 0, sha256: digest }, { key: 1, start: 2, sha256: digest }, { key: 2, start: 4 }] });
    expect(productionHistory([a, b], { version: "1", compare_to: "2" }, comments)).toMatchObject({
      comparison: { missing_groups: true, outputs: [{ input_impact: "unknown" }, { input_impact: "unknown" }] },
    });
    expect(() => cut(1, { outputs: [{ output: "short" }] })).toThrow();
    expect(() => productionHistory([a, b], { version: "1", compare_to: "2", handles_s: "-1" }, comments)).toThrow();
  });
  it("rejects bad timecodes, invalid IDs, incomplete CSV and reversed ranges", () => {
    for (const groups of ["In,Out\n00:00:01:25,3", "In,Out\n1", "In,Out\n2,1", "In,Out\n1,\"2", [{}]])
      expect(() => cut(1, { groups })).toThrow();
    expect(() => cut(1, { responses: [{ comment_id: "unknown", at: "0:02" }] })).toThrow();
  });
});

it("pages original notes before matching versions and keeps replies and the full count", () => {
  const notes = [...comments, { id: "reply", parentId: "one", version: 1 }];
  const versions = [cut(1, { groups: [{ key: "feet", start: 0 }] }), cut(2, { groups: [{ key: "feet", start: 3 }] })];
  const trace = { trace: "true", notes_limit: "1" };
  expect(productionHistory(versions, trace, notes)).toMatchObject({
    notes_total: 2, notes_next_offset: 1, notes: [{ original: comments[0], replies: [notes[2]] }],
  });
  const last = productionHistory(versions, { ...trace, notes_offset: "1" }, notes);
  expect(last.notes).toMatchObject([{ original: comments[1] }]);
  expect(last.notes_next_offset).toBeUndefined();
  expect(productionHistory(versions, { ...trace, notes_offset: "2" }, notes).notes).toEqual([]);
  expect(() => productionHistory(versions, { ...trace, notes_limit: "0" }, notes)).toThrow(/positive limit/);
});
