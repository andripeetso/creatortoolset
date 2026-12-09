import { describe, expect, it } from "vitest";
import type { Item, Timeline } from "../../contracts/editor";
import { brollMinFrames, loudnessNotes, qaOf, sharedVoice } from "./qa";
import { emptyTracks } from "./timeline";

/** A 30 fps timeline of linked speaker shots [src, in, len], laid end to end from `rec` 0 unless given. */
function tl(shots: [string, number, number, number?][]): Timeline {
  const t: Timeline = {
    name: "t",
    fps: 30,
    width: 1080,
    height: 1920,
    sources: { A: { versionId: "A", name: "Take A", fps: 30, tc: 0, dur: 9000, w: 1080, h: 1920 }, B: { versionId: "B", name: "Take B", fps: 60, tc: 0, dur: 9000, w: 1080, h: 1920 } },
    tracks: emptyTracks(),
    markers: [],
  };
  let rec = 0;
  shots.forEach(([src, inF, len, at], k) => {
    rec = at ?? rec;
    const i: Item = { src, in: inF, len, rec, link: `c${k}` };
    t.tracks.V1.items.push(i);
    t.tracks.A1.items.push({ ...i });
    rec += len;
  });
  return t;
}

describe("AI Editor QA", () => {
  it("finds a gap and a speaker shot under 13 frames", () => {
    const r = qaOf(tl([["A", 0, 40], ["A", 100, 12, 50]]));
    expect(r.ok).toBe(false);
    expect(r.notes).toEqual([
      "V1: a gap of 10 frames at 40",
      "A1: a gap of 10 frames at 40",
      "V1: a 12-frame speaker shot at 50 (under 13)",
    ]);
    expect(qaOf(tl([["A", 0, 40], ["A", 100, 13]]))).toEqual({ ok: true, notes: [], shared: [] });
  });

  it("finds the few frames of the speaker left showing beside a cutaway, which no clip's own length gives away", () => {
    const cut = (v2: [number, number][], more: Partial<Item> = {}) => {
      const t = tl([["A", 0, 90], ["A", 200, 90]]);
      t.sources.C = { versionId: "C", name: "Cutaway", fps: 30, tc: 0, dur: 9000, w: 1080, h: 1920 };
      for (const [rec, len] of v2) t.tracks.V2.items.push({ src: "C", in: 0, len, rec, ...more });
      return t;
    };
    // a cutaway that ends 2 frames before the cut, and one that starts 1 frame after it
    expect(qaOf(cut([[40, 48], [91, 40]])).notes).toEqual([
      "V1: only 2 frames of the speaker show at 88, beside a cutaway (under 13)",
      "V1: only 1 frame of the speaker show at 90, beside a cutaway (under 13)",
    ]);
    // one that runs over the cut, and one that leaves a readable shot each side, are fine
    expect(qaOf(cut([[40, 70]])).notes).toEqual([]);
    expect(qaOf(cut([[20, 40]])).notes).toEqual([]);
    // a picture-in-picture or a clip switched off leaves the speaker showing
    expect(qaOf(cut([[40, 48]], { zoom: 0.4 })).notes).toEqual([]);
    expect(qaOf(cut([[40, 48]], { enabled: false })).notes).toEqual([]);
  });

  it("measures the voice two versions share exactly, in each source's own frames", () => {
    // v1: A 0-100 and A 100-150 (one run of 150 source frames), B 0-60 (30 timeline frames at 60 fps = 60 source frames)
    const v1 = tl([["A", 0, 100], ["A", 100, 50], ["B", 0, 30]]);
    // v2: A 50-250 and B 30-90
    const v2 = tl([["A", 50, 200], ["B", 30, 30]]);
    const s = sharedVoice(v1, v2);
    // shared: A 50-150 (100 frames) + B 30-60 (30 frames) of v1's 150 + 60 = 210 voice frames
    expect(s.pct).toBeCloseTo((130 / 210) * 100, 10);
    expect(s.longestS).toBeCloseTo(100 / 30, 10);
    const r = qaOf(v1, { v2 });
    expect(r.shared).toEqual([{ with: "v2", pct: 61.9, longestS: 3.33 }]);
    expect(r.notes).toEqual(["Shares 61.9 % of its voice with v2 (over 20 %)"]);
    expect(sharedVoice(v1, tl([["A", 500, 100]])).pct).toBe(0);
  });

  it("flags a B-roll shot under 1.2 s, the same at 25, 30 and 60 fps", () => {
    for (const [fps, min] of [[25, 30], [30, 36], [60, 72]] as const) {
      // a speaker shot long enough that what shows of it after the cutaway is a shot of its own
      const short = tl([["A", 0, 200]]);
      short.fps = fps;
      short.tracks.V2.items.push({ src: "A", in: 0, len: min - 1, rec: 0 });
      expect(qaOf(short).notes).toEqual([`V2: a ${min - 1}-frame B-roll shot at 0 (under ${min} frames, 1.2 s)`]);
      const ok = tl([["A", 0, 200]]);
      ok.fps = fps;
      ok.tracks.V2.items.push({ src: "A", in: 0, len: min, rec: 0 });
      expect(qaOf(ok)).toEqual({ ok: true, notes: [], shared: [] });
    }
    expect(brollMinFrames(26)).toBe(32); // 1.2 s at 26 fps is 31.2 frames: a cut of 31 is short
  });

  it("holds the voice to -15 LUFS within 1 LU and a -1.5 dBFS true peak", () => {
    expect(loudnessNotes({ lufs: -15, truePeak: -2 })).toEqual([]);
    expect(loudnessNotes({ lufs: -16, truePeak: -1.5 })).toEqual([]);
    expect(loudnessNotes({ lufs: -16.2, truePeak: -2 })).toEqual(["Voice is -16.2 LUFS (target -15 ± 1)"]);
    expect(loudnessNotes({ lufs: -15, truePeak: -1.2 })).toEqual(["Voice true peak is -1.2 dBFS (over -1.5)"]);
    expect(loudnessNotes({ lufs: NaN, truePeak: NaN })).toHaveLength(2);
  });

  it("notes a plan text held less than its reading time", () => {
    const t = tl([["A", 0, 40]]);
    t.plan = { kind: "recap", texts: [{ at: 8, dur: 1.6, text: "one two three four five six seven eight nine" }, { at: 70, dur: 1.1, text: "Go now" }] };
    expect(qaOf(t).notes).toEqual(["Text at 0:08 holds 9 words for 1.6 s (needs 3.0 s)"]);
  });

  it("notes sound running on past the picture", () => {
    const t = tl([["A", 0, 40]]);
    t.tracks.A2.items.push({ src: "A", in: 0, len: 50, rec: 0 });
    expect(qaOf(t).notes).toEqual(["The last 10 frames have sound over black"]);
  });

  it("honors EditPolicy qaRules: fps-scaled minClipS, minOverlayS, allowAudioGaps, and targetLufs", async () => {
    const { defaultPolicyFor } = await import("../../contracts/editor-policy");
    const docPolicy = defaultPolicyFor("documentary"); // minClipS=0.8, minOverlayS=1.2, allowAudioGaps=true, targetLufs=-16
    const montagePolicy = defaultPolicyFor("montage_music"); // minClipS=0.2, minOverlayS=0.2, allowAudioGaps=true

    // At 60 fps, documentary minClipS 0.8s => 48 frames; montage_music minClipS 0.2s => 12 frames
    const t60 = tl([["A", 0, 120], ["A", 120, 30]]);
    t60.fps = 60;
    expect(qaOf(t60, {}, docPolicy).notes).toEqual(["V1: a 30-frame speaker shot at 120 (under 48)"]);
    expect(qaOf(t60, {}, montagePolicy)).toEqual({ ok: true, notes: [], shared: [] });

    // allowAudioGaps suppresses A1 gap warnings (e.g. vlog/doc pauses) while still flagging overlaps
    const gapTl = tl([["A", 0, 40], ["A", 100, 40, 40]]);
    gapTl.tracks.A1.items = [
      { src: "A", in: 0, len: 40, rec: 0 },
      { src: "A", in: 100, len: 20, rec: 60 },
    ];
    expect(qaOf(gapTl, {}, docPolicy)).toEqual({ ok: true, notes: [], shared: [] });
    expect(qaOf(gapTl, {}, defaultPolicyFor("short_talking")).notes).toEqual(["A1: a gap of 20 frames at 40"]);

    // Overlaps on A1 are still flagged even when allowAudioGaps is true
    gapTl.tracks.A1.items = [
      { src: "A", in: 0, len: 40, rec: 0 },
      { src: "A", in: 100, len: 20, rec: 30 },
    ];
    expect(qaOf(gapTl, {}, docPolicy).notes).toEqual(["A1: two clips overlap at 30"]);

    // minOverlayS respected on V2 (e.g. vlog_pov 0.5s => 15f at 30fps)
    const vlogPolicy = defaultPolicyFor("vlog_pov");
    expect(brollMinFrames(30, vlogPolicy)).toBe(15);
    const v2Tl = tl([["A", 0, 60]]);
    v2Tl.tracks.V2.items.push({ src: "A", in: 0, len: 18, rec: 0 });
    expect(qaOf(v2Tl, {}, vlogPolicy)).toEqual({ ok: true, notes: [], shared: [] });

    // targetLufs honors documentary -16 LUFS
    expect(loudnessNotes({ lufs: -16.5, truePeak: -2 }, docPolicy)).toEqual([]);
    expect(loudnessNotes({ lufs: -14.2, truePeak: -2 }, docPolicy)).toEqual(["Voice is -14.2 LUFS (target -16 ± 1)"]);
  });
});
