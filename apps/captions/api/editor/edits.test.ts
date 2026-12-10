import { describe, expect, it } from "vitest";
import type { Timeline } from "../../contracts/editor";
import { cleanEdits, describeEdit, mergeEdit, playPlan, splitView, voicePieces, type ItemEdit } from "../../contracts/edit-timeline";
import { applyEdits, draftView, EditRefused, sanitizeItemEdits, timelineDiff } from "./edits";
import { pickKey } from "./framing";
import { emptyTracks } from "./timeline";

/** Three linked 30-frame shots (a 60 fps take on a 30 fps timeline), B-roll over the second and third, a marker on each shot. */
function three(): Timeline {
  const t: Timeline = {
    name: "t",
    fps: 30,
    width: 1080,
    height: 1920,
    sources: { A: { versionId: "A", name: "Take A", fps: 60, tc: 0, dur: 9000, w: 1080, h: 1920 }, R: { versionId: "R", name: "Roll", fps: 30, tc: 0, dur: 900, w: 1080, h: 1920 } },
    tracks: emptyTracks(),
    markers: [0, 30, 60].map((rec, k) => ({ rec, name: `L${k + 1}`, color: "BLUE", note: "" })),
  };
  for (const k of [0, 1, 2]) {
    t.tracks.V1.items.push({ src: "A", in: 100 + k * 100, len: 30, rec: k * 30, link: `c${k}` });
    t.tracks.A1.items.push({ src: "A", in: 100 + k * 100, len: 30, rec: k * 30, link: `c${k}` });
  }
  t.tracks.V2.items.push({ src: "R", in: 0, len: 40, rec: 40 });
  return t;
}
const at = (t: Timeline, track: "V1" | "A1" | "V2") => t.tracks[track].items.map((i) => [i.rec, i.len, i.in]);
const edit = (e: Partial<ItemEdit> & { key: string }): ItemEdit => ({ label: e.key, ...e });
/** As the route does: the edits as the server keeps them, then cut in. */
const make = (t: Timeline, ...edits: (Partial<ItemEdit> & { key: string })[]) => applyEdits(t, cleanEdits(edits.map(edit)));

describe("a draft on Review's timeline", () => {
  it("keys every item by its track and frame, with how far each edge can be pulled", () => {
    const v = draftView(three(), { A: [{ w: "Hello", s: 100 / 60, e: 2 }, { w: "there", s: 2, e: 2.5 }, { w: "later", s: 200 / 60 + 0.1, e: 200 / 60 + 0.4 }] });
    expect(v.tracks.map((t) => t.id)).toEqual(["V1", "V2", "A1"]);
    expect(v.duration).toBe(90);
    const shot = v.tracks[0]!.items[1]!;
    // the second shot starts 200 source frames in: 100 timeline frames of the take before it, the rest after
    expect(shot).toMatchObject({ key: "V1:30", rec: 30, len: 30, src: "A", ins: 3.333, before: 100, after: 4500 - 100 - 30, label: "later", detail: "Take A" });
    // A1 now exposes real source room for independent L/J-cuts
    expect(v.tracks[2]!.items[1]).toMatchObject({ key: "A1:30", before: 100, after: 4500 - 100 - 30 });
    expect(v.tracks[1]!.items[0]).toMatchObject({ key: "V2:40", label: "Roll", before: 0, after: 860 });
    expect(v.words).toEqual([{ t: "Hello", rs: 0, re: 10 }, { t: "there", rs: 10, re: 25 }, { t: "later", rs: 33, re: 42 }]);
    expect(v.markers[0]).toEqual({ frame: 0, name: "L1", color: "Blue" });
  });

  it("marks muted, hidden and disabled items off, skips off A1 words, and ends with the last played item", () => {
    const t = three();
    t.sources.M = { versionId: "M", name: "Music", fps: 30, tc: 0, dur: 900, w: 0, h: 0 };
    t.tracks.A2.mute = true;
    t.tracks.A2.items = [{ src: "M", in: 0, len: 180, rec: 0 }];
    t.tracks.V2.hidden = true;
    t.tracks.A1.items[0]!.enabled = false;
    const v = draftView(t, { A: [{ w: "Hello", s: 100 / 60, e: 2 }, { w: "later", s: 200 / 60 + 0.1, e: 200 / 60 + 0.4 }] });
    // muted A2 runs to frame 180, but played duration ends with V1 at 90
    expect(v.duration).toBe(90);
    expect(v.tracks.find((x) => x.id === "A2")!.items[0]!.off).toBe(true);
    expect(v.tracks.find((x) => x.id === "V2")!.items[0]!.off).toBe(true);
    expect(v.tracks.find((x) => x.id === "A1")!.items[0]!.off).toBe(true);
    expect(v.tracks.find((x) => x.id === "A1")!.items[1]!.off).toBeUndefined();
    // disabled A1:0 does not emit words or label V1:0
    expect(v.words).toEqual([{ t: "later", rs: 33, re: 42 }]);
    expect(v.tracks.find((x) => x.id === "V1")!.items[0]!.label).toBe("Take A");
  });
});

describe("timeline edits made into a cut", () => {
  it("a shot taken out goes with its voice, and everything after moves up", () => {
    const before = three();
    const t = make(before, { key: "V1:30", remove: true });
    expect(at(t, "V1")).toEqual([[0, 30, 100], [30, 30, 300]]);
    expect(at(t, "A1")).toEqual(at(t, "V1"));
    // B-roll 40-80 over the removed 30-60: what is left of it plays what it played there (20 frames in)
    expect(at(t, "V2")).toEqual([[30, 20, 20]]);
    expect(t.markers.map((m) => m.rec)).toEqual([0, 30, 30]);
    expect(at(before, "V1")).toHaveLength(3); // the input is untouched
  });

  it("keeps what the editor's page put on the timeline: a sound on A1 that is no shot's voice, a muted track, the timeline's processing", () => {
    const before = three();
    // the third shot's voice unlinked from it by hand, music muted, a processing set for the timeline
    delete before.tracks.A1.items[2]!.link;
    delete before.tracks.V1.items[2]!.link;
    before.tracks.A2 = { ...before.tracks.A2, mute: true };
    before.processing = { denoise: { on: true } };
    const t = make(before, { key: "V1:30", remove: true });
    expect(at(t, "A1")).toEqual([[0, 30, 100], [30, 30, 300]]);
    expect(t.tracks.A1.items[1]!.link).toBeUndefined();
    expect(t.tracks.A2.mute).toBe(true);
    expect(t.processing).toEqual({ denoise: { on: true } });
  });

  it("an edge pulled in takes those words out; B-roll spanning a middle skip splits cleanly around the cut", () => {
    const t = make(three(), { key: "V1:30", tail: -10 });
    expect(at(t, "V1")).toEqual([[0, 30, 100], [30, 20, 200], [50, 30, 300]]);
    expect(at(t, "A1")).toEqual(at(t, "V1"));
    expect(at(t, "V2")).toEqual([[40, 10, 0], [50, 20, 20]]);
    const h = make(three(), { key: "V1:30", head: -10 });
    expect(at(h, "V1")).toEqual([[0, 30, 100], [30, 20, 220], [50, 30, 300]]);
  });

  it("a reframed shot cut shorter keeps its window where it was on each frame, and who talks moves with the frames", () => {
    const t = three();
    // the second shot's window cuts from the left to the right half a second in
    t.tracks.V1.items[1]!.path = [{ t: 0, x: 0.1 }, { t: 0.5, x: 0.1 }, { t: 0.5, x: 0.9 }];
    t.speakers = [{ rec: 30, len: 15, speaker: 1 }, { rec: 45, len: 45, speaker: 2 }];
    const h = make(t, { key: "V1:30", head: -10 });
    // a third of a second gone from its head: the cut comes a third of a second sooner
    expect(h.tracks.V1.items[1]!.path).toEqual([{ t: 0, x: 0.1 }, { t: 0.167, x: 0.1 }, { t: 0.167, x: 0.9 }, { t: 0.667, x: 0.9 }]);
    expect(h.speakers).toEqual([{ rec: 30, len: 5, speaker: 1 }, { rec: 35, len: 45, speaker: 2 }]);
  });

  it("a reframed moment's shot: Review shows its window and the paths it can take; a hand holds it or sets who it follows, and that stays on the next versions", () => {
    // Take A as a wide (16:9) recording cut to 9:16, its window following who talks
    const t = three();
    t.sources.A = { ...t.sources.A!, w: 1920, h: 1080 };
    for (const i of t.tracks.V1.items) Object.assign(i, { zoom: 3.1605, path: [{ t: 0, x: 0.3 }] });
    t.reframe = { A: { auto: [{ t: 0, x: 0.3 }, { t: 4, x: 0.3 }, { t: 4, x: 0.7 }], speakers: { 1: [{ t: 0, x: 0.1 }], 2: [{ t: 0, x: 0.9 }, { t: 5.5, x: 0.9 }, { t: 5.5, x: 0.6 }] } } };
    const v = draftView(t);
    // the second shot: 3.333 s into the take for 1 s
    expect(v.tracks[0]!.items[1]!.window).toEqual({
      path: [{ t: 0, x: 0.3 }], from: 3.333, w: Math.round((1 / 3.1605) * 1e4) / 1e4,
      follow: { 0: [{ t: 0, x: 0.3 }, { t: 0.667, x: 0.3 }, { t: 0.667, x: 0.7 }, { t: 1, x: 0.7 }], 1: [{ t: 0, x: 0.1 }], 2: [{ t: 0, x: 0.9 }] },
    });
    expect(v.tracks.find((x) => x.id === "A1")!.items[0]!.window).toBeUndefined();

    const n = make(t, { key: "V1:0", crop: { x: 0.25 } }, { key: "V1:60", crop: { speaker: 2 } });
    expect(n.tracks.V1.items.map((i) => [i.path, i.crop])).toEqual([
      [[{ t: 0, x: 0.25 }], { x: 0.25 }],
      [[{ t: 0, x: 0.3 }], undefined],
      [[{ t: 0, x: 0.9 }, { t: 0.5, x: 0.9 }, { t: 0.5, x: 0.6 }, { t: 1, x: 0.6 }], { speaker: 2 }],
    ]);
    expect(n.reframe).toEqual(t.reframe);
    // the next version: its first shot trimmed keeps its held window; Speaker 2's shot set back to who talks
    const m = make(n, { key: "V1:0", head: -6 }, { key: "V1:60", crop: { speaker: 0 } });
    expect(m.tracks.V1.items[0]).toMatchObject({ path: [{ t: 0, x: 0.25 }], crop: { x: 0.25 } });
    expect(m.tracks.V1.items[2]!.path).toEqual([{ t: 0, x: 0.7 }]);
    expect(m.tracks.V1.items[2]!.crop).toBeUndefined();
    expect(draftView(m).tracks[0]!.items[0]!.window!.crop).toEqual({ x: 0.25 });

    expect(() => make(three(), { key: "V1:0", crop: { x: 0.5 } })).toThrow("V1:0 is not reframed");
    // speed changes on V1 are now supported (1.5x turns 30 frames into 20 frames and ripples subsequent shots)
    const sped = make(three(), { key: "V1:0", speed: 1.5 });
    expect(at(sped, "V1")).toEqual([[0, 20, 100], [20, 30, 200], [50, 30, 300]]);
    expect(sped.tracks.V1.items[0]!.speed).toBe(1.5);
    expect(() => make(t, { key: "V1:0", crop: { speaker: 3 } })).toThrow("Speaker 3 can't be followed in this shot");
    // as the server keeps them: a window on a talent shot only, x within the picture
    expect(cleanEdits([edit({ key: "V1:0", crop: { x: 1.5 } }), edit({ key: "A1:0", crop: { speaker: 1 } }), edit({ key: "V1:30", crop: { speaker: 1.5 } as never })])).toEqual([]);
  });

  it("a reframed moment's shot set to follow what was clicked on it: held on the click until a computer follows it, then on its path", () => {
    const t = three();
    t.sources.A = { ...t.sources.A!, w: 1920, h: 1080 };
    for (const i of t.tracks.V1.items) Object.assign(i, { zoom: 3.1605, path: [{ t: 0, x: 0.3 }] });
    t.reframe = { A: { auto: [{ t: 0, x: 0.3 }], speakers: {} } };
    const click = { t: 2, x: 0.8, y: 0.5 };
    const n = make(t, { key: "V1:0", crop: { subject: click } });
    // the window's middle on the click: 0.8 across a picture whose window is 0.316 of it
    expect(n.tracks.V1.items[0]!.path).toEqual([{ t: 0, x: 0.9389 }]);
    expect(n.tracks.V1.items[0]!.crop).toEqual({ subject: click });
    // once followed (subject.ts followPicked keeps the path), a later version of the shot takes it
    // in the take's seconds: the shot is 1.667-2.667 s of it
    n.reframe!.A!.picked = { [pickKey(click)]: [{ t: 0, x: 0.2 }, { t: 2.167, x: 0.2 }, { t: 2.167, x: 0.6 }] };
    const m = make(n, { key: "V1:0", crop: { subject: click } });
    expect(m.tracks.V1.items[0]!.path).toEqual([{ t: 0, x: 0.2 }, { t: 0.5, x: 0.2 }, { t: 0.5, x: 0.6 }, { t: 1, x: 0.6 }]);
    // as the server keeps them: a click inside the picture only
    expect(cleanEdits([edit({ key: "V1:0", crop: { subject: { t: 1, x: 1.2, y: 0.5 } } as never }), edit({ key: "V1:30", crop: { subject: "here" } as never })])).toEqual([]);
  });

  it("an edge pulled out shows more of the take with its voice, and the rest moves later", () => {
    const t = make(three(), { key: "V1:30", head: 6, tail: 4 });
    // 6 timeline frames earlier in a 60 fps take = 12 source frames
    expect(at(t, "V1")).toEqual([[0, 30, 100], [30, 40, 188], [70, 30, 300]]);
    expect(at(t, "A1")).toEqual(at(t, "V1"));
    // the B-roll that started 10 frames into that shot shifts with the head hold without stretching past its own length
    expect(at(t, "V2")).toEqual([[46, 40, 0]]);
    expect(t.markers.map((m) => m.rec)).toEqual([0, 30, 70]);
  });

  it("a voice pulled in or taken out leaves the picture playing silent there", () => {
    const t = make(three(), { key: "A1:30", tail: -10 }, { key: "A1:0", remove: true });
    // the second shot is cut where its voice stops: 20 frames with it, 10 without
    expect(at(t, "V1")).toEqual([[0, 30, 100], [30, 20, 200], [50, 10, 240], [60, 30, 300]]);
    expect(at(t, "A1")).toEqual([[30, 20, 200], [60, 30, 300]]);
    const linked = t.tracks.V1.items.filter((v) => v.link).map((v) => v.rec);
    expect(linked).toEqual([30, 60]);
    for (const a of t.tracks.A1.items) expect(t.tracks.V1.items.find((v) => v.link === a.link)).toMatchObject({ rec: a.rec, len: a.len, in: a.in });
  });

  it("a cut makes two shots, each with its voice; one of them can go", () => {
    const t = make(three(), { key: "V1:30", split: [45] }, { key: "V1:45", remove: true });
    expect(at(t, "V1")).toEqual([[0, 30, 100], [30, 15, 200], [45, 30, 300]]);
    expect(at(t, "A1")).toEqual(at(t, "V1"));
    expect(at(make(three(), { key: "V1:30", split: [45] }), "V1")).toEqual([[0, 30, 100], [30, 15, 200], [45, 15, 230], [60, 30, 300]]);
  });

  it("B-roll moves, slips, trims and copies; one dropped on another takes its place there", () => {
    const t = three();
    t.tracks.V2.items.unshift({ src: "R", in: 500, len: 20, rec: 5 });
    expect(at(make(t, { key: "V2:40", move: 10, slip: 5, tail: -10 }), "V2")).toEqual([[5, 20, 500], [50, 30, 5]]);
    // moved 25 frames earlier it covers 15-55: the first clip keeps 5-15
    expect(at(make(t, { key: "V2:40", move: -25 }), "V2")).toEqual([[5, 10, 500], [15, 40, 0]]);
    // a copy (its key is where it goes) beside the one it copies
    expect(at(make(three(), { key: "V2:0", copyOf: "V2:40", tail: -10 }), "V2")).toEqual([[0, 30, 0], [40, 40, 0]]);
    expect(at(make(t, { key: "V2:5", remove: true }), "V2")).toEqual([[40, 40, 0]]);
  });

  it("plays what Review's player showed: the frames it skipped are gone, the frames it held are gained", () => {
    const edits = cleanEdits([{ key: "V1:0", tail: -7 }, { key: "V1:30", head: 5, split: [44] }, { key: "V1:44", remove: true }, { key: "V1:60", tail: 9 }].map(edit));
    const t = three();
    const view = splitView(draftView(t), edits);
    const plan = playPlan(view, edits);
    const out = applyEdits(t, edits);
    const gone = plan.skips.reduce((n, [a, b]) => n + b - a, 0);
    const held = plan.holds.reduce((n, h) => n + h.frames, 0);
    const shots = out.tracks.V1.items;
    expect(shots.reduce((n, s) => n + s.len, 0)).toBe(90 - gone + held);
    // end to end, nothing over anything
    expect(shots.map((s) => s.rec)).toEqual(shots.map((_, k) => shots.slice(0, k).reduce((n, s) => n + s.len, 0)));
    // every voice is its shot's: the same frames of the same take
    for (const a of out.tracks.A1.items) expect(shots.find((v) => v.link === a.link)).toMatchObject({ rec: a.rec, len: a.len, in: a.in, src: a.src });
    expect(Object.keys(out.sources).sort()).toEqual(["A", "R"]);
  });

  it("puts every voice where Review's player plays it from the recording", () => {
    // cuts, a shot out, edges pulled in and a voice pulled in. (A shot pulled out takes its voice along in the cut; the
    // player keeps that stretch silent until the voice is pulled out too, so it is not in this comparison.)
    const edits = cleanEdits([{ key: "V1:0", tail: -7 }, { key: "V1:30", split: [44] }, { key: "V1:44", remove: true }, { key: "A1:60", head: -5 }, { key: "V1:60", tail: -3 }].map(edit));
    const t = three();
    const view = splitView(draftView(t), edits);
    const played = voicePieces(view, edits, playPlan(view, edits));
    // the cut's voice clips as the player's pieces: a clip that runs on from the one before, in time and in the take, is one
    const mine: { src: string; at: number; frames: number; offset: number }[] = [];
    for (const a of applyEdits(t, edits).tracks.A1.items) {
      const last = mine.at(-1);
      if (last && last.at + last.frames === a.rec && Math.abs(last.offset + last.frames / 30 - a.in / 60) < 1e-6) last.frames += a.len;
      else mine.push({ src: a.src, at: a.rec, frames: a.len, offset: a.in / 60 });
    }
    expect(mine.map((p) => [p.src, p.at, p.frames])).toEqual(played.map((p) => [p.src, p.at, p.frames]));
    mine.forEach((p, k) => expect(p.offset).toBeCloseTo(played[k]!.offset, 3));
    expect(mine.length).toBeGreaterThan(2);
  });

  it("refuses what it can't make, naming each edit, and makes nothing", () => {
    const refused = (...e: ItemEdit[]) => {
      try {
        applyEdits(three(), e);
      } catch (err) {
        expect(err).toBeInstanceOf(EditRefused);
        return (err as Error).message;
      }
      return "";
    };
    expect(refused(edit({ key: "V1:31", label: "Old shot", remove: true }))).toBe("Old shot is not on this version's timeline");
    expect(refused(edit({ key: "A1:30", label: "Voice", track: "A2" }), edit({ key: "V2:40", label: "Roll", track: "V10" })))
      .toBe("Voice: a voice can't move to another lane. Roll: this editor has no layer V10");
    expect(refused(edit({ key: "V1:0", label: "Hook", grade: { exposure: 1 } as never }))).toContain("a colour change");
    expect(refused(edit({ key: "V1:0", label: "Hook", head: 60 }))).toBe("Hook: no more footage there");
    expect(refused(...["V1:0", "V1:30", "V1:60"].map((key) => edit({ key, remove: true })))).toBe("Nothing would be left of the cut");
  });

  it("preserves L/J cuts on A1 as overlays without overwriting them or computing negative source in", () => {
    const before = three();
    // shot 1's linked voice slid 15 frames late with in: 0 (previously computed negative in and overwrote rec/len)
    before.tracks.A1.items[1] = { src: "A", in: 0, len: 15, rec: 45, link: "c1" };
    const t = make(before, { key: "V1:0", tail: -10 });
    expect(at(t, "V1")).toEqual([[0, 20, 100], [20, 30, 200], [50, 30, 300]]);
    // the L-cut survives at rec 35 (moved up 10 frames with the ripple) with its original in: 0 and len: 15
    expect(at(t, "A1")).toEqual([[0, 20, 100], [35, 15, 0], [50, 30, 300]]);
    expect(t.tracks.A1.items.every((a) => a.in >= 0)).toBe(true);
  });

  it("allows edits on sound-only and V2-only timelines while still refusing removing the last clip", () => {
    const soundOnly: Timeline = {
      name: "sound",
      fps: 30,
      width: 1080,
      height: 1920,
      sources: { M: { versionId: "M", name: "Music", fps: 30, tc: 0, dur: 300, w: 0, h: 0 } },
      tracks: emptyTracks(),
      markers: [],
    };
    soundOnly.tracks.A2.items = [{ src: "M", in: 0, len: 60, rec: 0 }];
    const trimmed = make(soundOnly, { key: "A2:0", tail: -15 });
    expect(trimmed.tracks.A2.items).toEqual([{ src: "M", in: 0, len: 45, rec: 0 }]);
    expect(() => make(soundOnly, { key: "A2:0", remove: true })).toThrow(EditRefused);

    const v2Only: Timeline = { ...soundOnly, sources: { R: { versionId: "R", name: "Roll", fps: 30, tc: 0, dur: 300, w: 1080, h: 1920 } }, tracks: emptyTracks() };
    v2Only.tracks.V2.items = [{ src: "R", in: 0, len: 60, rec: 0 }];
    expect(at(make(v2Only, { key: "V2:0", move: 10, tail: -20 }), "V2")).toEqual([[10, 40, 0]]);
  });

  it("allows extending still images (dur: 0, mediaKind: image) on V1 and V2 without clamping to zero", () => {
    const t: Timeline = {
      name: "stills",
      fps: 30,
      width: 1080,
      height: 1920,
      sources: {
        IMG: { versionId: "IMG", name: "Card", fps: 30, tc: 0, dur: 0, w: 1080, h: 1920, mediaKind: "image" },
      },
      tracks: emptyTracks(),
      markers: [],
    };
    t.tracks.V1.items = [{ src: "IMG", in: 0, len: 60, rec: 0 }];
    t.tracks.V2.items = [{ src: "IMG", in: 0, len: 30, rec: 15 }];
    const view = draftView(t);
    expect(view.tracks.find((tr) => tr.id === "V1")!.items[0]!.after).toBeGreaterThan(0);
    const next = make(t, { key: "V1:0", tail: 30 }, { key: "V2:15", tail: 10 });
    expect(at(next, "V1")).toEqual([[0, 90, 0]]);
    expect(at(next, "V2")).toEqual([[15, 40, 0]]);
  });

  it("applies V1 zoom/punch-in edits (including mid-shot split + zoom), computes eye-line tilt, resets on zoom 1, and still refuses zoom on reframed shots", () => {
    const t = make(three(), { key: "V1:0", split: [15] }, { key: "V1:15", zoom: 1.25 }, { key: "V1:60", zoom: 1.3, pan: 20, tilt: -40 });
    const [a, b, c, d] = t.tracks.V1.items;
    expect(a!.zoom).toBeUndefined();
    expect(b!.zoom).toBe(1.25);
    expect(b!.tilt).toBeLessThan(0); // auto eye-line tilt keeps eyes at eye-line
    expect(c!.zoom).toBeUndefined();
    expect(d).toMatchObject({ zoom: 1.3, pan: 20, tilt: -40 });
    // draftView exposes V1 framing
    const v = draftView(t);
    expect(v.tracks[0]!.items[1]).toMatchObject({ key: "V1:15", zoom: 1.25, tilt: b!.tilt });
    // zoom: 1 returns the shot to wide
    const reset = make(t, { key: "V1:15", zoom: 1 });
    expect(reset.tracks.V1.items[1]!.zoom).toBeUndefined();
    expect(reset.tracks.V1.items[1]!.tilt).toBeUndefined();
    // explicit centered hand crop (pan: 0, tilt: 0) survives mergeEdit + cleanEdits and stays centered without eye-line shift
    const hand = cleanEdits(mergeEdit([], "V1:0", "Shot 1", { zoom: 1.25, pan: 0, tilt: 0 }));
    expect(hand[0]).toMatchObject({ zoom: 1.25, pan: 0, tilt: 0 });
    const centered = applyEdits(three(), hand);
    expect(centered.tracks.V1.items[0]!.zoom).toBe(1.25);
    expect(centered.tracks.V1.items[0]!.pan).toBeUndefined();
    expect(centered.tracks.V1.items[0]!.tilt).toBeUndefined();
    // out-of-bounds pan/tilt are clamped to the frame edge (no black bars)
    const clamped = make(three(), { key: "V1:0", zoom: 1.2, pan: 999, tilt: -400 });
    expect(clamped.tracks.V1.items[0]).toMatchObject({ zoom: 1.2, pan: 108, tilt: -192 });
    // reframed shots (with moving crop window) still refuse zoom
    const reframed = three();
    reframed.sources.A = { ...reframed.sources.A!, w: 1920, h: 1080 };
    reframed.tracks.V1.items[0]!.path = [{ t: 0, x: 0.5 }];
    expect(() => make(reframed, { key: "V1:0", zoom: 1.5 })).toThrow("a reframe can't be made into a version here");
  });
});

describe("clips added and takes swapped by hand", () => {
  const addRoll = (rec: number, len: number, track = "V2", extra: Partial<ItemEdit> = {}) =>
    edit({ key: `${track}:new${rec}`, label: "Logo", add: { track, src: "R", in: 0, rec, len }, ...extra });

  it("adds a clip to V2, A2 and A3 from a source on the timeline", () => {
    expect(at(applyEdits(three(), [addRoll(0, 30)]), "V2")).toEqual([[0, 30, 0], [40, 40, 0]]);
    const t = three();
    t.sources.M = { versionId: "M", name: "Music", fps: 60, tc: 0, dur: 9000, w: 0, h: 0 };
    const out = applyEdits(t, [edit({ key: "A2:new0", label: "Song", add: { track: "A2", src: "M", in: 120, rec: 0, len: 120 } }),
      edit({ key: "A3:new10", label: "Whoosh", add: { track: "A3", src: "M", in: 0, rec: 10, len: 60 } })]);
    expect(out.tracks.A2.items).toEqual([{ src: "M", in: 120, len: 60, rec: 0 }]);
    expect(out.tracks.A3.items).toEqual([{ src: "M", in: 0, len: 30, rec: 10 }]);
  });

  it("a sound effect's level (gain, dB) goes onto its added clip", () => {
    const t = three();
    t.sources.M = { versionId: "M", name: "Whoosh", fps: 30, tc: 0, dur: 900, w: 0, h: 0 };
    const out = make(t, { key: "A3:new1", label: "Whoosh", add: { track: "A3", src: "M", in: 0, rec: 10, len: 30 }, gain: -12 });
    expect(out.tracks.A3.items).toEqual([{ src: "M", in: 0, len: 30, rec: 10, gainDb: -12 }]);
  });

  it("trims or removes the B-roll under an added clip, as the card placement does", () => {
    // R is at 40..80 with its clip from frame 0: a new clip over 50..80 keeps 40..50 of it
    expect(at(applyEdits(three(), [addRoll(50, 30)]), "V2")).toEqual([[40, 10, 0], [50, 30, 0]]);
    // over 30..50: the B-roll's rest starts 20 frames into its clip
    expect(at(applyEdits(three(), [addRoll(30, 20)]), "V2")).toEqual([[30, 20, 0], [50, 30, 10]]);
    // over all of it: gone (the cut ends at frame 90)
    expect(at(applyEdits(three(), [addRoll(30, 60)]), "V2")).toEqual([[30, 60, 0]]);
  });

  it("refuses an add it can't make, naming the clip", () => {
    const refused = (...e: ItemEdit[]) => {
      try {
        applyEdits(three(), e);
      } catch (err) {
        expect(err).toBeInstanceOf(EditRefused);
        return (err as Error).message;
      }
      return "";
    };
    expect(refused(addRoll(0, 30, "V10"))).toBe("Logo: track must be V1..V9 or A1..A9");
    expect(refused(edit({ key: "V2:new0", label: "Logo", add: { track: "V2", src: "Z", in: 0, rec: 0, len: 30 } }))).toBe("Logo: no source Z on this timeline");
    expect(refused(edit({ key: "V2:new0", label: "Logo", add: { track: "V2", src: "R", in: 890, rec: 0, len: 20 } }))).toBe("Logo: no more footage there");
    expect(refused(addRoll(-5, 30))).toBe("Logo starts before the timeline or has no valid frames");
    expect(refused(addRoll(80, 30))).toBe("Logo runs past the end of the cut");
  });

  it("swaps a shot's take: the voice follows, and what comes after moves by the length difference", () => {
    const t = applyEdits(three(), [edit({ key: "V1:30", label: "Take A", take: { src: "A", in: 1000, len: 120 } })]);
    // 120 source frames at 60 fps are 60 frames of the 30 fps timeline: 30 more than the shot had
    expect(at(t, "V1")).toEqual([[0, 30, 100], [30, 60, 1000], [90, 30, 300]]);
    expect(at(t, "A1")).toEqual(at(t, "V1"));
    expect(t.markers.map((m) => m.rec)).toEqual([0, 30, 90]);
    expect(at(t, "V2")).toEqual([[40, 40, 0]]); // B-roll keeps its original 40-frame duration without stretching on V1 hold
    // a shorter take: what follows moves up
    const short = applyEdits(three(), [edit({ key: "V1:30", label: "Take A", take: { src: "A", in: 1000, len: 30 } })]);
    expect(at(short, "V1")).toEqual([[0, 30, 100], [30, 15, 1000], [45, 30, 300]]);
  });

  it("refuses a take it can't make", () => {
    const refused = (...e: ItemEdit[]) => {
      try {
        applyEdits(three(), e);
      } catch (err) {
        return (err as Error).message;
      }
      return "";
    };
    const take = { src: "A", in: 1000, len: 120 };
    expect(refused(edit({ key: "V2:40", label: "Roll", take: { src: "R", in: 0, len: 30 } }))).toBe("Roll: a new take can only replace a speaker shot");
    expect(refused(edit({ key: "V1:30", label: "Take A", take: { src: "Z", in: 0, len: 30 } }))).toBe("Take A: no source Z on this timeline");
    expect(refused(edit({ key: "V1:30", label: "Take A", take: { src: "A", in: 8990, len: 120 } }))).toBe("Take A: no more footage there");
    expect(refused(edit({ key: "V1:30", label: "Take A", take, head: -5 }))).toBe("Take A: a new take replaces the whole shot, so it can't also be trimmed");
    expect(refused(edit({ key: "V1:30", label: "Take A", take, remove: true }))).toBe("Take A is taken out, so it can't get a new take");
    expect(refused(edit({ key: "V1:30", label: "Take A", take }), edit({ key: "A1:30", label: "Voice", remove: true }))).toBe("Take A: its voice is cut, so it can't get a new take");
    expect(refused(edit({ key: "V1:30", label: "Take A", take, split: [45] }))).toBe("Take A: a new take replaces the whole shot, so it can't also be cut");
    expect(refused(edit({ key: "V1:30", label: "Take A", split: [45] }), edit({ key: "V1:45", label: "Take A p2", take }))).toBe("Take A p2: a new take replaces the whole shot, so it can't also be cut");
    expect(refused(edit({ key: "V1:30", label: "Take A", take: { src: "A", in: 0, len: 9001 } }))).toBe("Take A: no more footage there");
    expect(refused(edit({ key: "V1:30", label: "Take A", take: { src: "A", in: 0, len: 1 } }))).toBe("Take A: new take is too short to show");
    const t = three();
    t.sources.IMG = { versionId: "IMG", name: "Card", fps: 30, tc: 0, dur: 0, w: 1080, h: 1920, mediaKind: "image" };
    t.sources.AUD = { versionId: "AUD", name: "VoiceOnly", fps: 30, tc: 0, dur: 300, w: 0, h: 0, mediaKind: "audio" };
    expect(() => applyEdits(t, [edit({ key: "V1:30", label: "Take A", take: { src: "IMG", in: 0, len: 30 } })])).toThrow("Take A: a still can't be a new take");
    expect(() => applyEdits(t, [edit({ key: "V1:30", label: "Take A", take: { src: "AUD", in: 0, len: 30 } })])).toThrow("Take A: source AUD has no picture for a new take");
  });

  it("refuses incompatible media streams on add (C7): audio-only on V2, stills or silent sources on A2/A3", () => {
    const t = three();
    t.sources.AUD = { versionId: "AUD", name: "VoiceOnly", fps: 30, tc: 0, dur: 300, w: 0, h: 0, mediaKind: "audio" };
    t.sources.IMG = { versionId: "IMG", name: "Card", fps: 30, tc: 0, dur: 0, w: 1080, h: 1920, mediaKind: "image" };
    t.sources.MUTE = { versionId: "MUTE", name: "SilentClip", fps: 30, tc: 0, dur: 300, w: 1080, h: 1920, ...({ sound: false } as Record<string, unknown>) };
    expect(() => applyEdits(t, [edit({ key: "V2:new1", label: "Audio", add: { track: "V2", src: "AUD", in: 0, rec: 0, len: 30 } })])).toThrow("Audio: source AUD has no picture for V2");
    expect(() => applyEdits(t, [edit({ key: "A2:new1", label: "Card", add: { track: "A2", src: "IMG", in: 0, rec: 0, len: 30 } })])).toThrow("Card: a still can't be added to A2");
    expect(() => applyEdits(t, [edit({ key: "A3:new1", label: "Card", add: { track: "A3", src: "IMG", in: 0, rec: 0, len: 30 } })])).toThrow("Card: a still can't be added to A3");
    expect(() => applyEdits(t, [edit({ key: "A2:new1", label: "Silent", add: { track: "A2", src: "MUTE", in: 0, rec: 0, len: 30 } })])).toThrow("Silent: source MUTE has no sound for A2");
  });

  it("applies gain (including reset to 0) on existing A1/A2/A3 clips, omits gainDb for gain 0 on add, and applies off on overlays (H4)", () => {
    const t = three();
    t.sources.M = { versionId: "M", name: "Music", fps: 30, tc: 0, dur: 900, w: 0, h: 0 };
    t.tracks.A2.items = [{ src: "M", in: 0, len: 90, rec: 0, gainDb: -10 }];
    t.tracks.A3.items = [{ src: "M", in: 0, len: 20, rec: 10 }];
    t.tracks.A1.items[0]!.gainDb = -8;

    const out = make(
      t,
      { key: "A1:0", gain: 0 },
      { key: "A1:30", split: [45] },
      { key: "A1:45", gain: -6 },
      { key: "A2:0", gain: 0 },
      { key: "A3:10", gain: -12 },
      { key: "V2:40", off: true },
      { key: "A3:new1", add: { track: "A3", src: "M", in: 0, rec: 40, len: 15 }, gain: 0 },
    );
    // A1:0 gain reset to 0 deletes gainDb
    expect(out.tracks.A1.items[0]!.gainDb).toBeUndefined();
    // A1:30 split at 45: first half untouched, second half gets -6 dB (and V1 splits with it)
    expect(at(out, "A1")).toEqual([[0, 30, 100], [30, 15, 200], [45, 15, 230], [60, 30, 300]]);
    expect(out.tracks.A1.items[1]!.gainDb).toBeUndefined();
    expect(out.tracks.A1.items[2]!.gainDb).toBe(-6);
    // A2:0 gain reset to 0 preserves explicit gainDb: 0 (avoids falling back to -18 dB bed default); A3:10 gets -12 dB; added A3 with gain 0 omits gainDb
    expect(out.tracks.A2.items[0]!.gainDb).toBe(0);
    expect(out.tracks.A3.items.find((i) => i.rec === 10)!.gainDb).toBe(-12);
    expect(out.tracks.A3.items.find((i) => i.rec === 40)!.gainDb).toBeUndefined();
    // V2:40 switched off sets enabled = false
    expect(out.tracks.V2.items[0]!.enabled).toBe(false);
  });

  it("handles multi-segment take cuts, L/J-cut protection, fade clamping, unvoiced takes, and stale camera framing cleanup (H6)", () => {
    // Multi-segment take swap preserves internal silence cuts cleanly
    const t = three();
    t.sources.B = { versionId: "B", name: "Take B", fps: 60, tc: 0, dur: 9000, w: 1080, h: 1920 };
    t.tracks.V1.items[1]!.zoom = 1.3;
    t.tracks.V1.items[1]!.pan = 20;
    t.tracks.V1.items[1]!.tilt = -10;
    t.tracks.V1.items[1]!.fade_in = 12;
    t.tracks.V1.items[1]!.fade_out = 12;
    t.tracks.A1.items[1]!.fade_in = 12;
    t.tracks.A1.items[1]!.fade_out = 12;

    const multi = make(t, { key: "V1:30", take: { src: "B", in: 100, len: 120, cuts: [[100, 160], [260, 320]] } });
    // Two 30-frame segments from Take B (total 60 frames -> +30 over original 30), shot 3 shifts 60 -> 90
    expect(at(multi, "V1")).toEqual([[0, 30, 100], [30, 30, 100], [60, 30, 260], [90, 30, 300]]);
    expect(at(multi, "A1")).toEqual(at(multi, "V1"));
    expect(multi.tracks.V1.items[1]!.src).toBe("B");
    expect(multi.tracks.V1.items[2]!.src).toBe("B");
    // Stale zoom/pan/tilt from old camera A cleared when swapping to B
    expect(multi.tracks.V1.items[1]!.zoom).toBeUndefined();
    expect(multi.tracks.V1.items[1]!.pan).toBeUndefined();
    expect(multi.tracks.V1.items[1]!.tilt).toBeUndefined();
    // Only first segment keeps fade_in, only last segment keeps fade_out
    expect(multi.tracks.V1.items[1]!.fade_in).toBe(12);
    expect(multi.tracks.V1.items[1]!.fade_out).toBeUndefined();
    expect(multi.tracks.V1.items[2]!.fade_in).toBeUndefined();
    expect(multi.tracks.V1.items[2]!.fade_out).toBe(12);
    expect(multi.markers.map((m) => m.rec)).toEqual([0, 30, 90]);

    // Sub-frame segment inside cuts is refused
    expect(() => applyEdits(t, [edit({ key: "V1:30", label: "Take A", take: { src: "B", in: 100, len: 61, cuts: [[100, 160], [200, 201]] } })]))
      .toThrow("Take A: new take is too short to show");

    // Overlapping or unsorted take.cuts are refused even when bypassing cleanTake
    expect(() => applyEdits(t, [edit({ key: "V1:30", label: "Take A", take: { src: "B", in: 100, len: 100, cuts: [[100, 160], [150, 200]] } })]))
      .toThrow("Take A: take cuts must be in order without overlapping");
    expect(() => applyEdits(t, [edit({ key: "V1:30", label: "Take A", take: { src: "B", in: 100, len: 100, cuts: [[200, 260], [100, 160]] } })]))
      .toThrow("Take A: take cuts must be in order without overlapping");
    // Abutting segments (a === prevB) are accepted
    const abutting = make(t, { key: "V1:30", take: { src: "B", in: 100, len: 100, cuts: [[100, 160], [160, 200]] } });
    expect(at(abutting, "V1")).toEqual([[0, 30, 100], [30, 30, 100], [60, 20, 160], [80, 30, 300]]);

    // Fade clamping on short take: fade_in (12) + fade_out (12) > 15 -> scaled down to fit within 15
    const shortTake = make(t, { key: "V1:30", take: { src: "B", in: 100, len: 30 } });
    const sv = shortTake.tracks.V1.items[1]!;
    const sa = shortTake.tracks.A1.items[1]!;
    expect((sv.fade_in ?? 0) + (sv.fade_out ?? 0)).toBeLessThanOrEqual(sv.len);
    expect((sa.fade_in ?? 0) + (sa.fade_out ?? 0)).toBeLessThanOrEqual(sa.len);
    expect(sv.fade_in).toBe(7);
    expect(sv.fade_out).toBe(7);

    // L/J-cut A1 protection: shifted A1 refuses take swap cleanly
    const lj = three();
    lj.tracks.A1.items[1] = { src: "A", in: 200, len: 15, rec: 45, link: "c1" };
    expect(() => applyEdits(lj, [edit({ key: "V1:30", label: "Take A", take: { src: "A", in: 1000, len: 60 } })]))
      .toThrow("Take A: its voice is offset from its picture (L/J-cut), so it can't get a new take");

    // Unvoiced V1 (no link, no overlapping A1) stays unvoiced on take swap
    const silentV1 = three();
    delete silentV1.tracks.V1.items[1]!.link;
    silentV1.tracks.A1.items.splice(1, 1);
    const silentOut = applyEdits(silentV1, [edit({ key: "V1:30", label: "Take A", take: { src: "A", in: 1000, len: 60 } })]);
    expect(at(silentOut, "V1")).toEqual([[0, 30, 100], [30, 30, 1000], [60, 30, 300]]);
    expect(at(silentOut, "A1")).toEqual([[0, 30, 100], [60, 30, 300]]);
  });

  it("validates and lays add edits on post-edit tracks (V1+add and sound-only timelines) (H7)", () => {
    // V1 trimmed shorter + V2 added: added clip lands at exact post-edit rec/len without being shrunk by skips
    const trimmedAdd = applyEdits(three(), [
      edit({ key: "V1:0", tail: -15 }),
      addRoll(0, 30),
    ]);
    expect(at(trimmedAdd, "V1")).toEqual([[0, 15, 100], [15, 30, 200], [45, 30, 300]]);
    // V2:new0 is exact [0, 30), and existing V2 (was 40..80 -> post-edit 25..65) is trimmed to 30..65
    expect(at(trimmedAdd, "V2")).toEqual([[0, 30, 0], [30, 35, 5]]);
    // Adding past post-edit end (75) is refused even though pre-edit end was 90
    expect(() => applyEdits(three(), [edit({ key: "V1:0", tail: -15 }), addRoll(60, 30)])).toThrow("Logo runs past the end of the cut");

    // V1 extended longer (post-edit end 120) + V2 added in the gained tail [90, 120)
    const extendedAdd = applyEdits(three(), [
      edit({ key: "V1:60", tail: 30 }),
      addRoll(90, 30),
    ]);
    expect(at(extendedAdd, "V2")).toEqual([[40, 40, 0], [90, 30, 0]]);

    // Sound-only timeline (no V1): can add A3 within A2's duration, refused past it
    const soundOnly: Timeline = {
      name: "sound",
      fps: 30,
      width: 1080,
      height: 1920,
      sources: { M: { versionId: "M", name: "Music", fps: 30, tc: 0, dur: 300, w: 0, h: 0 } },
      tracks: emptyTracks(),
      markers: [],
    };
    soundOnly.tracks.A2.items = [{ src: "M", in: 0, len: 60, rec: 0 }];
    const withSfx = applyEdits(soundOnly, [edit({ key: "A3:new1", label: "Hit", add: { track: "A3", src: "M", in: 0, rec: 10, len: 30 } })]);
    expect(withSfx.tracks.A3.items).toEqual([{ src: "M", in: 0, len: 30, rec: 10 }]);
    expect(() => applyEdits(soundOnly, [edit({ key: "A3:new1", label: "Hit", add: { track: "A3", src: "M", in: 0, rec: 40, len: 30 } })]))
      .toThrow("Hit runs past the end of the cut");
  });

  it("applies coverZoom to landscape V2 adds (H9) and allows overlapping A3 SFX without truncating (M11)", () => {
    const t = three();
    t.sources.WIDE = { versionId: "WIDE", name: "Landscape", fps: 30, tc: 0, dur: 300, w: 1920, h: 1080 };
    t.sources.SFX = { versionId: "SFX", name: "Whoosh", fps: 30, tc: 0, dur: 300, w: 0, h: 0 };
    const out = make(
      t,
      { key: "V2:new1", label: "Wide", add: { track: "V2", src: "WIDE", in: 0, rec: 0, len: 30 } },
      { key: "A3:new1", label: "Sfx 1", add: { track: "A3", src: "SFX", in: 0, rec: 10, len: 30 }, gain: -6 },
      { key: "A3:new2", label: "Sfx 2", add: { track: "A3", src: "SFX", in: 0, rec: 20, len: 30 }, gain: -9 },
    );
    // Landscape 1920x1080 on 1080x1920 timeline gets coverZoom (> 3)
    const wide = out.tracks.V2.items.find((i) => i.src === "WIDE")!;
    expect(wide.zoom).toBeGreaterThan(3);
    // Both overlapping A3 SFX survive intact at their full 30-frame lengths
    expect(out.tracks.A3.items).toEqual([
      { src: "SFX", in: 0, len: 30, rec: 10, gainDb: -6 },
      { src: "SFX", in: 0, len: 30, rec: 20, gainDb: -9 },
    ]);
  });

  it("keeps added clips and takes through cleanEdits, and describes them", () => {
    const added = cleanEdits([{ key: "V2:new1", label: "Logo", add: { track: "V2", src: "R", in: 0, rec: 5, len: 30 } }]);
    expect(added).toEqual([{ key: "V2:new1", label: "Logo", add: { track: "V2", src: "R", in: 0, rec: 5, len: 30 } }]);
    // an added clip must sit on the layer its key names, and a take only on a speaker shot
    expect(cleanEdits([{ key: "A2:new1", label: "Logo", add: { track: "V2", src: "R", in: 0, rec: 5, len: 30 } }])).toEqual([]);
    expect(cleanEdits([{ key: "V2:40", label: "Roll", take: { src: "R", in: 0, len: 30 } }])).toEqual([]);
    expect(cleanEdits([{ key: "V1:30", label: "Take A", take: { src: "A", in: 1000, len: 120 } }])[0]!.take).toEqual({ src: "A", in: 1000, len: 120 });
    expect(describeEdit(added[0]!, 30)).toBe("added to V2");
    expect(describeEdit(edit({ key: "V1:30", take: { src: "A", in: 0, len: 30 } }), 30)).toBe("a new take, what follows moves by the difference");
  });

  it("timelineDiff: what changed, and nothing else", () => {
    expect(timelineDiff(three(), three())).toEqual([]);
    // an added clip: the rest of the track is the same
    expect(timelineDiff(three(), applyEdits(three(), [addRoll(0, 30)]))).toEqual(["V2 Roll: added at 0.00 s"]);
    // a shot taken out: the shot after it moves up with its voice, the B-roll over the cut is trimmed
    expect(timelineDiff(three(), applyEdits(three(), [edit({ key: "V1:30", remove: true })]))).toEqual([
      "V1 Take A: moved 1.00 s earlier",
      "V1 Take A: removed (was at 1.00 s)",
      "V2 Roll: start 0.33 s earlier, end 1.00 s earlier",
      "A1 Take A: moved 1.00 s earlier",
      "A1 Take A: removed (was at 1.00 s)",
    ]);
    // a shot made longer: its neighbours after it move later, the others stay
    expect(timelineDiff(three(), applyEdits(three(), [edit({ key: "V1:0", tail: 15 })]))).toEqual([
      "V1 Take A: end 0.50 s later",
      "V1 Take A: moved 0.50 s later",
      "V1 Take A: moved 0.50 s later",
      "V2 Roll: moved 0.50 s later",
      "A1 Take A: end 0.50 s later",
      "A1 Take A: moved 0.50 s later",
      "A1 Take A: moved 0.50 s later",
    ]);

    // H8: gain, slip, same-source take, zoom/pan/tilt, enabled, fade changes never return []
    const base = three();
    base.tracks.A1.items[0]!.gainDb = -6;
    const gainDiff = timelineDiff(base, make(base, { key: "A1:0", gain: 0 }, { key: "A1:30", gain: -12 }));
    expect(gainDiff).toContain("A1 Take A: gain reset to 0 dB");
    expect(gainDiff).toContain("A1 Take A: gain -12 dB");

    const slipDiff = timelineDiff(three(), make(three(), { key: "V2:40", slip: 15 }));
    expect(slipDiff).toEqual(["V2 Roll: slipped +0.50 s"]);

    // Same-source take swap with identical length reports different take on V1 and A1
    const sameTakeDiff = timelineDiff(three(), make(three(), { key: "V1:30", take: { src: "A", in: 1000, len: 60 } }));
    expect(sameTakeDiff.some((l) => l.startsWith("V1 Take A: different take"))).toBe(true);
    expect(sameTakeDiff.some((l) => l.startsWith("A1 Take A: different take"))).toBe(true);

    // Pure head trim does NOT falsely report "different take"
    const headTrimDiff = timelineDiff(three(), make(three(), { key: "V1:30", head: -10 }));
    expect(headTrimDiff.some((l) => l.includes("different take"))).toBe(false);

    // Zoom/pan/tilt and off (enabled) changes are reported
    const frameDiff = timelineDiff(three(), make(three(), { key: "V1:0", zoom: 1.3, pan: 20, tilt: -40 }, { key: "V2:40", off: true }));
    expect(frameDiff).toEqual([
      "V1 Take A: zoom 1.3x, pan 20, tilt -40",
      "V2 Roll: disabled",
    ]);

    // Fade changes are reported
    const faded = three();
    faded.tracks.A1.items[0]!.fade_in = 15;
    expect(timelineDiff(three(), faded)).toEqual(["A1 Take A: fade in 0.50 s"]);
  });

  it("supports V3..V9 and A4..A9 overlay tracks for add, track moves, trim, gain, off, draftView, and timelineDiff", () => {
    const base = three();
    base.sources.SFX = { versionId: "SFX", name: "Whoosh", fps: 30, tc: 0, dur: 90, w: 0, h: 0 };

    const added = make(
      base,
      { key: "V3:new1", label: "Top B-roll", add: { track: "V3", src: "R", in: 0, rec: 10, len: 30 } },
      { key: "A4:new1", label: "Sfx 4", add: { track: "A4", src: "SFX", in: 0, rec: 15, len: 20 }, gain: -8 },
      { key: "A9:new1", label: "Sfx 9", add: { track: "A9", src: "SFX", in: 0, rec: 25, len: 15 } },
    );
    expect(added.tracks.V3?.items).toEqual([{ src: "R", in: 0, len: 30, rec: 10 }]);
    expect(added.tracks.A4?.items).toEqual([{ src: "SFX", in: 0, len: 20, rec: 15, gainDb: -8 }]);
    expect(added.tracks.A9?.items).toEqual([{ src: "SFX", in: 0, len: 15, rec: 25 }]);

    // draftView includes dynamic overlay tracks in natural order
    const view = draftView(added);
    expect(view.tracks.map((t) => t.id)).toEqual(["V1", "V2", "V3", "A1", "A4", "A9"]);

    // timelineDiff reports additions on V3/A4/A9
    const diff = timelineDiff(base, added);
    expect(diff).toContain("V3 Roll: added at 0.33 s");
    expect(diff).toContain("A4 Whoosh: added at 0.50 s");
    expect(diff).toContain("A9 Whoosh: added at 0.83 s");

    // Moving V3 -> V5, trimming V3, muting/disabling A9, and adjusting gain on A4 all work
    const edited = make(
      added,
      { key: "V3:10", track: "V5", tail: -5 },
      { key: "A4:15", gain: -4 },
      { key: "A9:25", off: true },
    );
    expect(edited.tracks.V3?.items ?? []).toEqual([]);
    expect(edited.tracks.V5?.items).toEqual([{ src: "R", in: 0, len: 25, rec: 10 }]);
    expect(edited.tracks.A4?.items[0]?.gainDb).toBe(-4);
    expect(edited.tracks.A9?.items[0]?.enabled).toBe(false);

    // Invalid track numbers (V10, A10) are refused
    expect(() =>
      applyEdits(base, [edit({ key: "V10:new1", add: { track: "V10" as never, src: "R", in: 0, rec: 0, len: 10 } })]),
    ).toThrow(EditRefused);
  });

  it("supports V1 and A1 adds on a completely blank timeline (WS-07)", () => {
    const blank: Timeline = {
      name: "blank",
      fps: 30,
      width: 1920,
      height: 1080,
      sources: {
        V: { versionId: "V", name: "Clip", fps: 30, tc: 0, dur: 300, w: 1920, h: 1080 },
        VO: { versionId: "VO", name: "Voiceover", fps: 30, tc: 0, dur: 300, w: 0, h: 0, mediaKind: "audio" },
        IMG: { versionId: "IMG", name: "Overlay", fps: 30, tc: 0, dur: 0, w: 1920, h: 1080, mediaKind: "image" },
      },
      tracks: emptyTracks(),
      markers: [],
    };
    const built = make(
      blank,
      { key: "V1:new1", add: { track: "V1", src: "V", in: 0, rec: 0, len: 60 }, fade_in: 6 },
      { key: "A1:new1", add: { track: "A1", src: "VO", in: 0, rec: 10, len: 50 }, gain: -3 },
      { key: "V2:new1", add: { track: "V2", src: "IMG", in: 0, rec: 15, len: 30 }, opacity: 0.8 },
    );
    expect(at(built, "V1")).toEqual([[0, 60, 0]]);
    expect(built.tracks.V1.items[0]!.fade_in).toBe(6);
    expect(at(built, "A1")).toEqual([[10, 50, 0]]);
    expect(built.tracks.A1.items[0]!.gainDb).toBe(-3);
    expect(at(built, "V2")).toEqual([[15, 30, 0]]);
    expect((built.tracks.V2.items[0] as { opacity?: number }).opacity).toBe(0.8);
  });

  it("supports V1 reorder, move, speed, fades, transitions, rotation, opacity, and 4-edge crop (WS-07)", () => {
    // Reorder: move shot 2 (in: 300) to index 0 -> order becomes [300, 100, 200], A1 follows
    const reordered = make(three(), { key: "V1:60", reorder: 0 });
    expect(at(reordered, "V1")).toEqual([[0, 30, 300], [30, 30, 100], [60, 30, 200]]);
    expect(at(reordered, "A1")).toEqual([[0, 30, 300], [30, 30, 100], [60, 30, 200]]);

    // V1 visual modifiers: rot, opacity, edgeCrop (via array crop), fade_in/out, trans
    const styled = make(three(), {
      key: "V1:0",
      rot: 15,
      opacity: 0.75,
      crop: [0.1, 0.05, 0.1, 0.05] as never,
      fade_in: 8,
      fade_out: 6,
      trans: { type: "dissolve", len: 10, at: "center" },
    });
    const v0 = styled.tracks.V1.items[0] as unknown as Record<string, unknown>;
    expect(v0).toMatchObject({
      rot: 15,
      opacity: 0.75,
      crop: [0.1, 0.05, 0.1, 0.05],
      fade_in: 8,
      fade_out: 6,
      trans: { type: "dissolve", len: 10, at: "center" },
    });
    const diff = timelineDiff(three(), styled);
    expect(diff[0]).toContain("rot 15°");
    expect(diff[0]).toContain("opacity 0.75");
    expect(diff[0]).toContain("crop [0.1,0.05,0.1,0.05]");
    expect(diff[0]).toContain("transition dissolve");

    // Reset modifiers back to defaults (trans: null, rot: 0, opacity: 1, zero edge crop)
    const cleared = make(styled, {
      key: "V1:0",
      rot: 0,
      opacity: 1,
      edgeCrop: [0, 0, 0, 0],
      fade_in: 0,
      fade_out: 0,
      trans: null,
    });
    const c0 = cleared.tracks.V1.items[0] as unknown as Record<string, unknown>;
    expect(c0.rot).toBeUndefined();
    expect(c0.opacity).toBeUndefined();
    expect(c0.crop).toBeUndefined();
    expect(c0.fade_in).toBeUndefined();
    expect(c0.fade_out).toBeUndefined();
    expect(c0.trans).toBeUndefined();

    // V1 move shifts a shot without throwing
    const moved = make(three(), { key: "V1:60", move: 15 });
    expect(moved.tracks.V1.items.find((i) => i.in === 300)!.rec).toBe(75);
  });

  it("supports unified V2..V9 visual modifiers and independent A1 L/J-cut edits (WS-07)", () => {
    const out = make(
      three(),
      {
        key: "V2:40",
        zoom: 0.5,
        pan: 120,
        tilt: -80,
        rot: -5,
        opacity: 0.85,
        edgeCrop: [0.05, 0, 0.05, 0],
        fade_in: 5,
        fade_out: 5,
        trans: { type: "dip_black", len: 6, at: "start" },
        speed: 2,
      },
      { key: "A1:30", move: -10, tail: 5, slip: 10, fade_in: 4 },
    );
    const v2 = out.tracks.V2.items[0] as unknown as Record<string, unknown>;
    expect(v2).toMatchObject({
      len: 20, // 40 frames at 2x speed
      zoom: 0.5,
      pan: 120,
      tilt: -80,
      rot: -5,
      opacity: 0.85,
      crop: [0.05, 0, 0.05, 0],
      fade_in: 5,
      fade_out: 5,
      trans: { type: "dip_black", len: 6, at: "start" },
      speed: 2,
    });
    // Independent A1 L/J-cut shifted 10 frames earlier (rec 20), extended +5 (len 35), slipped +10 timeline frames (+20 source frames at 60fps), unlinked from V1
    const a1Mid = out.tracks.A1.items.find((i) => i.rec === 20)!;
    expect(a1Mid).toMatchObject({ rec: 20, len: 35, in: 220, fade_in: 4 });
    expect(a1Mid.link).toBeUndefined();
    // V1 shots stay untouched
    expect(at(out, "V1")).toEqual([[0, 30, 100], [30, 30, 200], [60, 30, 300]]);
  });

  it("preserves fill aspect ratio via coverZoom when swapping a V1 take to a mismatched-aspect source (WS-07)", () => {
    const t = three();
    t.sources.WIDE = { versionId: "WIDE", name: "Landscape Take", fps: 60, tc: 0, dur: 600, w: 1920, h: 1080 };
    const swapped = make(t, { key: "V1:30", take: { src: "WIDE", in: 0, len: 60 } });
    // 1920x1080 on 1080x1920 timeline needs coverZoom > 3 so there are no black bars
    expect(swapped.tracks.V1.items[1]!.zoom).toBeGreaterThan(3);
  });

  it("sanitizeItemEdits does not stamp -12 dB SFX default onto music clips or speech tracks placed on A3..A9", () => {
    const t = three();
    t.tracks.A3 = { name: "Guest", items: [] };
    t.tracks.A4 = { name: "Sound", items: [] };
    t.sources.GUEST = { versionId: "GUEST", name: "guest.wav", fps: 30, tc: 0, dur: 900, w: 0, h: 0, mediaKind: "audio" };
    t.sources.SONG = { versionId: "SONG", name: "Theme Song.mp3", fps: 30, tc: 0, dur: 900, w: 0, h: 0, soundKind: "music" };
    t.sources.POP = { versionId: "POP", name: "pop.wav", fps: 30, tc: 0, dur: 15, w: 0, h: 0, soundKind: "effect" };

    const { edits } = sanitizeItemEdits(t, [
      { key: "A3:new1", label: "Guest", add: { track: "A3", src: "GUEST", in: 0, rec: 0, len: 300 } },
      { key: "A4:new2", label: "Theme Song", add: { track: "A4", src: "SONG", in: 0, rec: 0, len: 600 } },
      { key: "A4:new3", label: "Pop", add: { track: "A4", src: "POP", in: 0, rec: 30, len: 15 } },
    ]);

    expect(edits[0]!.gain).toBeUndefined(); // Guest voice untouched
    expect(edits[1]!.gain).toBeUndefined(); // Music on A4 untouched
    expect(edits[2]!.gain).toBe(-12); // Real SFX still gets default -12 dB
  });
});

describe("sanitizeItemEdits & universal framing clamp (T1)", () => {
  it("reroutes a short SFX added to A2 (rewriting both key and add.track), applies default gain, and passes applyEdits/refusals", () => {
    const t = three();
    t.sources.SFX = { versionId: "SFX", name: "Whoosh", fps: 30, tc: 0, dur: 90, w: 0, h: 0, mediaKind: "audio" };
    const input: ItemEdit[] = [
      edit({ key: "A2:whoosh1", label: "Whoosh", add: { track: "A2", src: "SFX", in: 0, rec: 15, len: 30 } }),
    ];

    const { edits, notes } = sanitizeItemEdits(t, input);
    // Input is never mutated
    expect(input[0]!.key).toBe("A2:whoosh1");
    expect(input[0]!.add!.track).toBe("A2");
    expect(input[0]!.gain).toBeUndefined();

    expect(edits).toHaveLength(1);
    expect(edits[0]!.key).toBe("A3:whoosh1");
    expect(edits[0]!.add!.track).toBe("A3");
    expect(edits[0]!.gain).toBe(-12);
    expect(notes.some((n) => n.includes("A2") && n.includes("A3"))).toBe(true);

    // Passes refusals() and addWhy() cleanly inside applyEdits
    const out = applyEdits(t, edits);
    expect(out.tracks.A2.items).toEqual([]);
    expect(out.tracks.A3.items).toEqual([{ src: "SFX", in: 0, len: 30, rec: 15, gainDb: -12 }]);
  });

  it("allocates A3, A4, A5 without overlap for 3 overlapping SFX added to A2 and respects pre-existing A3 clips", () => {
    const t = three();
    t.sources.SFX = { versionId: "SFX", name: "Hit", fps: 30, tc: 0, dur: 90, w: 0, h: 0, mediaKind: "audio" };
    const overlapping: ItemEdit[] = [
      edit({ key: "A2:hit1", label: "Hit 1", add: { track: "A2", src: "SFX", in: 0, rec: 10, len: 30 } }),
      edit({ key: "A2:hit2", label: "Hit 2", add: { track: "A2", src: "SFX", in: 0, rec: 20, len: 30 } }),
      edit({ key: "A2:hit3", label: "Hit 3", add: { track: "A2", src: "SFX", in: 0, rec: 25, len: 30 } }),
    ];

    const { edits, notes } = sanitizeItemEdits(t, overlapping, { defaultSfxGainDb: -15 });
    expect(edits.map((e) => [e.key, e.add!.track, e.gain])).toEqual([
      ["A3:hit1", "A3", -15],
      ["A4:hit2", "A4", -15],
      ["A5:hit3", "A5", -15],
    ]);
    expect(notes.filter((n) => n.startsWith("Rerouted SFX"))).toHaveLength(3);

    const out = applyEdits(t, edits);
    expect(out.tracks.A3.items).toEqual([{ src: "SFX", in: 0, len: 30, rec: 10, gainDb: -15 }]);
    expect(out.tracks.A4?.items).toEqual([{ src: "SFX", in: 0, len: 30, rec: 20, gainDb: -15 }]);
    expect(out.tracks.A5?.items).toEqual([{ src: "SFX", in: 0, len: 30, rec: 25, gainDb: -15 }]);

    // Existing A3 clip on timeline forces overlapping A2 SFX straight to A4
    const withExisting = three();
    withExisting.sources.SFX = t.sources.SFX;
    withExisting.tracks.A3.items = [{ src: "SFX", in: 0, len: 40, rec: 0, gainDb: -12 }];
    const rerouted = sanitizeItemEdits(withExisting, [
      edit({ key: "A2:whoosh2", label: "Whoosh", add: { track: "A2", src: "SFX", in: 0, rec: 10, len: 20 } }),
    ]);
    expect(rerouted.edits[0]!.key).toBe("A4:whoosh2");
    expect(rerouted.edits[0]!.add!.track).toBe("A4");
  });

  it("keeps music on A2, applies default SFX gain on explicit A3..A9 adds, preserves explicit 0 dB, and clamps audio gain to [-60, 12]", () => {
    const t = three();
    t.sources.MUS = { versionId: "MUS", name: "Background Music", fps: 30, tc: 0, dur: 900, w: 0, h: 0, mediaKind: "audio" };
    t.sources.SFX = { versionId: "SFX", name: "Pop", fps: 30, tc: 0, dur: 90, w: 0, h: 0, mediaKind: "audio" };
    const batch: ItemEdit[] = [
      // Music stays on A2 without forced -12 dB SFX default (even if short clip is explicitly named Music)
      edit({ key: "A2:bgm1", label: "Background Music", add: { track: "A2", src: "MUS", in: 0, rec: 0, len: 60 } }),
      // Explicit A3 SFX without gain gets default -12 dB
      edit({ key: "A3:pop1", label: "Pop", add: { track: "A3", src: "SFX", in: 0, rec: 10, len: 15 } }),
      // Explicit A4 SFX with gain: 0 keeps 0 dB
      edit({ key: "A4:pop2", label: "Pop 0", add: { track: "A4", src: "SFX", in: 0, rec: 10, len: 15 }, gain: 0 }),
      // Over-limit gain +24 clamps to 12; under-limit -90 clamps to -60
      edit({ key: "A5:loud", label: "Loud", add: { track: "A5", src: "SFX", in: 0, rec: 10, len: 15 }, gain: 24 }),
      edit({ key: "A1:0", label: "Voice", gain: -90 }),
    ];

    const { edits, notes } = sanitizeItemEdits(t, batch);
    expect(edits[0]).toMatchObject({ key: "A2:bgm1", add: { track: "A2" } });
    expect(edits[0]!.gain).toBeUndefined();
    expect(edits[1]).toMatchObject({ key: "A3:pop1", add: { track: "A3" }, gain: -12 });
    expect(edits[2]).toMatchObject({ key: "A4:pop2", add: { track: "A4" }, gain: 0 });
    expect(edits[3]).toMatchObject({ key: "A5:loud", add: { track: "A5" }, gain: 12 });
    expect(edits[4]).toMatchObject({ key: "A1:0", gain: -60 });
    expect(notes.some((n) => n.includes("24 dB") && n.includes("12 dB"))).toBe(true);
    expect(notes.some((n) => n.includes("-90 dB") && n.includes("-60 dB"))).toBe(true);

    const out = applyEdits(t, edits);
    expect(out.tracks.A2.items).toEqual([{ src: "MUS", in: 0, len: 60, rec: 0 }]);
    expect(out.tracks.A3.items).toEqual([{ src: "SFX", in: 0, len: 15, rec: 10, gainDb: -12 }]);
    expect(out.tracks.A4?.items).toEqual([{ src: "SFX", in: 0, len: 15, rec: 10 }]);
    expect(out.tracks.A5?.items).toEqual([{ src: "SFX", in: 0, len: 15, rec: 10, gainDb: 12 }]);
    expect(out.tracks.A1.items[0]!.gainDb).toBe(-60);
  });

  it("clamps standalone pan/tilt (without zoom) and out-of-bounds zoom/pan/tilt on V1 and V2..V9 overlays", () => {
    // Standalone pan/tilt on unzoomed V1 & V2 (same-aspect 1080x1920 -> limit is 0) clamps to 0 (omitted)
    const unzoomed = make(
      three(),
      { key: "V1:0", pan: 500, tilt: -400 },
      { key: "V2:40", pan: 300, tilt: 250 },
    );
    expect(unzoomed.tracks.V1.items[0]!.pan).toBeUndefined();
    expect(unzoomed.tracks.V1.items[0]!.tilt).toBeUndefined();
    expect(unzoomed.tracks.V2.items[0]!.pan).toBeUndefined();
    expect(unzoomed.tracks.V2.items[0]!.tilt).toBeUndefined();

    // Standalone pan/tilt on already-zoomed V1 (1.2x -> pan<=108, tilt<=192) and V2 (1.5x -> pan<=270, tilt<=480)
    const zoomedBase = three();
    zoomedBase.tracks.V1.items[0]!.zoom = 1.2;
    zoomedBase.tracks.V2.items[0]!.zoom = 1.5;
    const clampedStandalone = make(
      zoomedBase,
      { key: "V1:0", pan: 999, tilt: -400 },
      { key: "V2:40", pan: -999, tilt: 999 },
    );
    expect(clampedStandalone.tracks.V1.items[0]).toMatchObject({ zoom: 1.2, pan: 108, tilt: -192 });
    expect(clampedStandalone.tracks.V2.items[0]).toMatchObject({ zoom: 1.5, pan: -270, tilt: 480 });

    // V2 PiP (zoom 0.5 -> pan<=270, tilt<=480) clamps out-of-bounds pan/tilt to frame edges
    const pipClamped = make(three(), { key: "V2:40", zoom: 0.5, pan: 999, tilt: -999 });
    expect(pipClamped.tracks.V2.items[0]).toMatchObject({ zoom: 0.5, pan: 270, tilt: -480 });

    // Direct applyEdits (bypassing cleanEdits) clamps extreme zoom into [0.05, 10] and pan/tilt to resulting bounds
    const extremeZoom = applyEdits(three(), [
      edit({ key: "V2:40", zoom: 25, pan: 99999, tilt: -99999 }),
      edit({ key: "V1:0", zoom: 0.01, pan: 9999 }),
    ]);
    // zoom=10 on 1080x1920 -> panLimit=4860, tiltLimit=8640
    expect(extremeZoom.tracks.V2.items[0]).toMatchObject({ zoom: 10, pan: 4860, tilt: -8640 });
    // zoom=0.05 on 1080x1920 -> panLimit = |0.05*1080 - 1080|/2 = 513
    expect(extremeZoom.tracks.V1.items[0]).toMatchObject({ zoom: 0.05, pan: 513 });
  });

  it("exempts all SFX tracks A3..A9 (including A4/A5) from layInto overlap-slicing (REM-17)", () => {
    const t = three();
    t.sources.SFX = { versionId: "SFX", name: "Pop", fps: 30, tc: 0, dur: 90, w: 0, h: 0, mediaKind: "audio" };
    const out = applyEdits(t, [
      edit({ key: "A4:s1", label: "S1", add: { track: "A4", src: "SFX", in: 0, rec: 10, len: 30 }, gain: -12 }),
      edit({ key: "A4:s2", label: "S2", add: { track: "A4", src: "SFX", in: 0, rec: 20, len: 30 }, gain: -10 }),
      edit({ key: "A5:s3", label: "S3", add: { track: "A5", src: "SFX", in: 0, rec: 5, len: 40 }, gain: -14 }),
      edit({ key: "A5:s4", label: "S4", add: { track: "A5", src: "SFX", in: 0, rec: 15, len: 40 }, gain: -9 }),
    ]);
    expect(out.tracks.A4?.items).toEqual([
      { src: "SFX", in: 0, len: 30, rec: 10, gainDb: -12 },
      { src: "SFX", in: 0, len: 30, rec: 20, gainDb: -10 },
    ]);
    expect(out.tracks.A5?.items).toEqual([
      { src: "SFX", in: 0, len: 40, rec: 5, gainDb: -14 },
      { src: "SFX", in: 0, len: 40, rec: 15, gainDb: -9 },
    ]);
  });

  it("keeps explicit A2 5s music stings (music/jingle word, Music folder, or explicit A2 gain) on A2 (REM-17)", () => {
    const t = three();
    t.sources.STING_WORD = { versionId: "STING_WORD", name: "Holiday Jingle 5s", fps: 30, tc: 0, dur: 150, w: 0, h: 0, mediaKind: "audio" };
    t.sources.STING_DIR = {
      versionId: "STING_DIR",
      name: "Outro Button",
      fps: 30,
      tc: 0,
      dur: 150,
      w: 0,
      h: 0,
      mediaKind: "audio",
      localPath: "/Media/Music/outro_button.wav",
    };
    t.sources.STING_GAIN = { versionId: "STING_GAIN", name: "Warm Pad Short", fps: 30, tc: 0, dur: 150, w: 0, h: 0, mediaKind: "audio" };
    const { edits } = sanitizeItemEdits(t, [
      edit({ key: "A2:j1", label: "Holiday Jingle 5s", add: { track: "A2", src: "STING_WORD", in: 0, rec: 0, len: 150 } }),
      edit({ key: "A2:j2", label: "Outro Button", add: { track: "A2", src: "STING_DIR", in: 0, rec: 150, len: 150 } }),
      edit({ key: "A2:j3", label: "Warm Pad Short", add: { track: "A2", src: "STING_GAIN", in: 0, rec: 0, len: 150 }, gain: -16 }),
    ]);
    expect(edits.map((e) => e.add?.track)).toEqual(["A2", "A2", "A2"]);
    expect(edits[0]!.gain).toBeUndefined();
    expect(edits[1]!.gain).toBeUndefined();
    expect(edits[2]!.gain).toBe(-16);
  });

  it("remaps attached V2 overlay, A3 SFX, markers, and speakers in sync on V1 reorder while keeping continuous A2 bed intact (REM-17)", () => {
    const t = three();
    // three() has V1 shots: [0..30) in=100, [30..60) in=200, [60..90) in=300
    t.sources.SFX = { versionId: "SFX", name: "Whoosh", fps: 30, tc: 0, dur: 60, w: 0, h: 0, mediaKind: "audio" };
    t.sources.MUS = { versionId: "MUS", name: "Background Music", fps: 30, tc: 0, dur: 900, w: 0, h: 0, mediaKind: "audio" };
    t.tracks.V2.items = [{ src: "R", in: 0, len: 15, rec: 35 }]; // inside shot 2 [30..60), offset +5
    t.tracks.A3.items = [{ src: "SFX", in: 0, len: 10, rec: 45, gainDb: -12 }]; // inside shot 2 [30..60), offset +15
    t.tracks.A2.items = [{ src: "MUS", in: 0, len: 90, rec: 0, gainDb: -18 }]; // continuous bed across all 3 shots
    t.markers = [
      { rec: 0, name: "Shot 1", color: "BLUE", note: "" },
      { rec: 35, name: "Shot 2 Beat", color: "GREEN", note: "" },
      { rec: 60, name: "Shot 3", color: "RED", note: "" },
    ];
    t.speakers = [
      { rec: 0, len: 30, speaker: 0 },
      { rec: 30, len: 30, speaker: 1 },
      { rec: 60, len: 30, speaker: 0 },
    ];

    // Reorder shot 2 (V1:30) to index 0 -> new layout: shot 2 [0..30), shot 1 [30..60), shot 3 [60..90)
    const out = make(t, { key: "V1:30", reorder: 0 });
    expect(out.tracks.V1.items.map((i) => [i.in, i.rec, i.len])).toEqual([
      [200, 0, 30],
      [100, 30, 30],
      [300, 60, 30],
    ]);
    // V2 overlay and A3 SFX moved by -30 with shot 2
    expect(out.tracks.V2.items).toEqual([{ src: "R", in: 0, len: 15, rec: 5 }]);
    expect(out.tracks.A3.items).toEqual([{ src: "SFX", in: 0, len: 10, rec: 15, gainDb: -12 }]);
    // Continuous A2 music bed stayed intact
    expect(out.tracks.A2.items).toEqual([{ src: "MUS", in: 0, len: 90, rec: 0, gainDb: -18 }]);
    // Markers and speakers moved in lockstep
    expect(out.markers.map((m) => [m.name, m.rec])).toEqual([
      ["Shot 2 Beat", 5],
      ["Shot 1", 30],
      ["Shot 3", 60],
    ]);
    expect(out.speakers).toEqual([
      { rec: 0, len: 30, speaker: 1 },
      { rec: 30, len: 30, speaker: 0 },
      { rec: 60, len: 30, speaker: 0 },
    ]);
  });

  it("scales reframed overlay pathIn by item speed when V1 reorder splits a speed-adjusted overlay and keeps soundKind: 'music' on A2", () => {
    const t = three();
    // three() has V1 shots: [0..30) in=100, [30..60) in=200, [60..90) in=300 at 30 fps
    t.sources.R.dur = 300;
    t.sources.TAGGED_MUS = {
      versionId: "TAGGED_MUS",
      name: "Short Button",
      fps: 30,
      tc: 0,
      dur: 90,
      w: 0,
      h: 0,
      mediaKind: "audio",
      soundKind: "music",
    };
    // 2x speed overlay spanning [0..60) timeline frames -> 4.0s of source time ([0..4s])
    t.tracks.V2.items = [
      {
        src: "R",
        in: 0,
        len: 60,
        rec: 0,
        speed: 2,
        path: [
          { t: 0, x: 0.2 },
          { t: 2, x: 0.6 },
          { t: 4, x: 0.8 },
        ],
      },
    ];

    // Reorder shot 2 (V1:30) to index 0 -> splits V2 overlay at rec=30 (offsetFrames=30, spd=2 -> 2.0s source time)
    const out = make(t, { key: "V1:30", reorder: 0 });
    const pieces = [...out.tracks.V2.items].sort((a, b) => a.rec - b.rec);
    expect(pieces).toHaveLength(2);
    // Piece from shot 2 [30..60) moved to rec=0: source offset = (30 * 2) / 30 = 2.0s, piece dur = 2.0s -> path starts at x=0.6 and ends at x=0.8
    expect(pieces[0]).toMatchObject({ rec: 0, len: 30, in: 60, speed: 2 });
    expect(pieces[0]!.path?.[0]).toEqual({ t: 0, x: 0.6 });
    expect(pieces[0]!.path?.at(-1)).toEqual({ t: 2, x: 0.8 });
    // Piece from shot 1 [0..30) moved to rec=30: source offset = 0s, piece dur = 2.0s -> path starts at x=0.2 and ends at x=0.6
    expect(pieces[1]).toMatchObject({ rec: 30, len: 30, in: 0, speed: 2 });
    expect(pieces[1]!.path?.[0]).toEqual({ t: 0, x: 0.2 });
    expect(pieces[1]!.path?.at(-1)).toEqual({ t: 2, x: 0.6 });

    // A short clip explicitly tagged soundKind: "music" stays on A2 even without music words or explicit gain
    const { edits } = sanitizeItemEdits(t, [
      edit({ key: "A2:m1", label: "Short Button", add: { track: "A2", src: "TAGGED_MUS", in: 0, rec: 0, len: 90 } }),
    ]);
    expect(edits[0]!.add?.track).toBe("A2");
  });
});


