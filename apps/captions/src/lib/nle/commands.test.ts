import { describe, expect, it } from "vitest";
import { handCheck } from "./check";
import { COMMANDS, activeVideoClipRefsAt, clipOfRef, commandLines, nleCommandSummary, runAll, stateView, type NleState } from "./commands";
import { commandOf, KEYS, RESOLVE_KEYS, type KeyAction } from "./keys";
import { blade, clipsFrom, closeGap, copyOf, endOf, find, lengthOf, move, NO_MARKS, paste, remove, rippleToPlayhead, setItems, setMark, setTrack, toSaved, withKeys, type NleTimeline } from "./model";

// A reel: two talking shots on V1 with their voice on A1 (linked), a B-roll clip on V2 and a song on A2.
const reel = (): NleTimeline =>
  withKeys({
    timeline: { fps: 25, name: "Tiny Acrobatics reel" },
    sources: { cam: { path: "/m/cam.mp4", fps: 25, dur: 1000 }, b: { path: "/m/roll.mp4", fps: 50, dur: 400 }, song: { path: "/m/song.m4a", fps: 25 } },
    tracks: {
      V1: { items: [{ src: "cam", rec: 0, len: 75, in: 100, link: 1 }, { src: "cam", rec: 75, len: 75, in: 400, link: 2 }] },
      A1: { items: [{ src: "cam", rec: 0, len: 75, in: 100, link: 1 }, { src: "cam", rec: 75, len: 75, in: 400, link: 2 }] },
      V2: { items: [{ src: "b", rec: 90, len: 40, in: 0, name: "Rolls" }] },
      A2: { items: [{ src: "song", rec: 0, len: 150, in: 0 }] },
    },
  });
const key = (tl: NleTimeline, track: string, rec: number) => tl.tracks[track].items.find((i) => i.rec === rec)!._k!;
const stateOf = (tl: NleTimeline, o: Partial<NleState> = {}): NleState => ({ tl, sel: [], playhead: 0, marks: NO_MARKS, ...o });
const press = (a: KeyAction, s: NleState) => {
  const k = commandOf(a);
  return COMMANDS[k.id].run(s, k.params);
};

// every KeyAction, so tsc fails here when keys.ts gains one
const ACTIONS: Record<Exclude<KeyAction, `lock:${string}`>, true> = {
  play: true, stop: true, forward: true, reverse: true, save: true, undo: true, redo: true, split: true, copy: true, cut: true, paste: true,
  duplicate: true, selectAll: true, deselect: true, selectForward: true, selectBack: true, rippleStart: true, rippleEnd: true, delete: true,
  rippleDelete: true, enable: true, markIn: true, markOut: true, clearMarks: true, toolSelect: true, toolTrim: true, toolBlade: true, toolStretch: true, snap: true,
  linkedSelection: true, nudgeBack: true, nudgeBack5: true, nudgeOn: true, nudgeOn5: true, frameBack: true, frameOn: true, secondBack: true,
  secondOn: true, prevEdit: true, nextEdit: true, start: true, end: true, zoomIn: true, zoomOut: true, zoomFit: true, mediaPool: true, findInMediaPool: true,
  inspector: true, clearIn: true, clearOut: true, insertEdit: true, overwriteEdit: true, loop: true,
  addMarker: true, prevMarker: true, nextMarker: true, addDissolve: true, keyboard: true,
};

describe("nle commands", () => {
  it("has a command for every key", () => {
    for (const a of [...Object.keys(ACTIONS), ...Object.values(KEYS), ...Object.values(RESOLVE_KEYS)] as KeyAction[]) expect(COMMANDS[commandOf(a).id], a).toBeDefined();
    expect(commandOf("lock:V3")).toEqual({ id: "lock", params: { track: 3 } });
  });

  it("runs each key as the editor did", () => {
    const tl = reel();
    const v1b = key(tl, "V1", 75);
    const b = key(tl, "V2", 90);
    // W: the picked clip under the playhead, or every clip under it
    // (a cut's right part gets a new handle each time: compared as saved)
    expect(toSaved(press("split", stateOf(tl, { playhead: 100 })).tl)).toEqual(toSaved(blade(tl, 100)));
    expect(toSaved(press("split", stateOf(tl, { playhead: 100, sel: [b] })).tl)).toEqual(toSaved(blade(tl, 100, [b])));
    // Q: ripple to the playhead, which goes to the cut
    const q = press("rippleStart", stateOf(tl, { playhead: 100, sel: [v1b] }));
    expect(q.tl).toEqual(rippleToPlayhead(tl, 100, "head", [v1b]));
    expect(q.playhead).toBe(75);
    expect(press("rippleEnd", stateOf(tl, { playhead: 100 })).tl).toEqual(rippleToPlayhead(tl, 100, "tail", []));
    // delete, ripple delete, and a picked gap closed
    expect(press("delete", stateOf(tl, { sel: [b] })).tl).toEqual(remove(tl, [b]));
    expect(press("rippleDelete", stateOf(tl, { sel: [b] })).tl).toEqual(remove(tl, [b], true));
    const gap = { track: "V2", from: 0, to: 90 };
    expect(press("rippleDelete", stateOf(tl, { gap })).tl).toEqual(closeGap(tl, gap));
    // nudges move the picked clips and their linked ones
    expect(press("nudgeOn5", stateOf(tl, { sel: [v1b] })).tl).toEqual(move(tl, [v1b], 5));
    expect(press("nudgeBack", stateOf(tl, { sel: [b] })).tl).toEqual(move(tl, [b], -1));
    expect(press("enable", stateOf(tl, { sel: [b] })).tl).toEqual(setItems(tl, [b], { enabled: false }));
    // copy, then paste at the playhead (overwrite) picks what it laid
    const copied = press("copy", stateOf(tl, { sel: [b] }));
    expect(copied.clipboard).toEqual(copyOf(tl, [b]));
    const pasted = press("paste", { ...copied, playhead: 10 });
    expect(pasted.tl.tracks.V2.items.map((i) => [i.rec, i.len])).toEqual(paste(tl, copyOf(tl, [b]), 10).tl.tracks.V2.items.map((i) => [i.rec, i.len]));
    expect(pasted.sel).toHaveLength(1);
    expect(press("cut", stateOf(tl, { sel: [b] })).tl).toEqual(remove(tl, [b]));
    expect(press("selectForward", stateOf(tl, { playhead: 100 })).sel).toEqual(clipsFrom(tl, 100, 1));
    expect(press("selectAll", stateOf(tl)).sel).toHaveLength(6);
    // marks at the playhead
    expect(press("markIn", stateOf(tl, { playhead: 20 })).marks).toEqual(setMark(NO_MARKS, "in", 20));
    expect(press("clearMarks", stateOf(tl, { marks: [1, 5] })).marks).toEqual(NO_MARKS);
    // the playhead
    expect(press("nextEdit", stateOf(tl, { playhead: 80 })).playhead).toBe(90);
    expect(press("prevEdit", stateOf(tl, { playhead: 80 })).playhead).toBe(75);
    expect(press("secondOn", stateOf(tl)).playhead).toBe(25);
    expect(press("frameBack", stateOf(tl)).playhead).toBe(0);
    expect(press("end", stateOf(tl)).playhead).toBe(lengthOf(tl) - 1);
    expect(press("lock:V2", stateOf(tl)).tl).toEqual(setTrack(tl, "V2", { locked: true }));
    // the keys the page test does not press
    const dup = press("duplicate", stateOf(tl, { sel: [b] }));
    expect(dup.tl.tracks.V2.items).toHaveLength(2);
    expect(dup.sel).toHaveLength(1);
    expect(press("deselect", stateOf(tl, { sel: [b] })).sel).toEqual([]);
    expect(press("selectBack", stateOf(tl, { playhead: 100 })).sel).toEqual(clipsFrom(tl, 100, -1));
    expect(press("markOut", stateOf(tl, { playhead: 30 })).marks).toEqual(setMark(NO_MARKS, "out", 30));
    expect(press("clearIn", stateOf(tl, { marks: [1, 5] })).marks).toEqual([null, 5]);
    expect(press("clearOut", stateOf(tl, { marks: [1, 5] })).marks).toEqual([1, null]);
    expect(press("frameOn", stateOf(tl)).playhead).toBe(1);
    expect(press("secondBack", stateOf(tl, { playhead: 30 })).playhead).toBe(5);
    expect(press("start", stateOf(tl, { playhead: 30 })).playhead).toBe(0);
    // what the page does itself changes nothing here
    for (const a of ["play", "save", "undo", "zoomIn", "insertEdit", "loop"] as const) expect(press(a, stateOf(tl))).toEqual(stateOf(tl));
  });

  it("makes it 26 s: V1's last shot and its voice run on; shorter cuts every track", () => {
    const tl = reel();
    const longer = runAll(stateOf(tl), [{ id: "setLength", params: { seconds: 8 } }]).tl;
    expect(endOf(longer.tracks.V1.items[1])).toBe(200);
    expect(endOf(longer.tracks.A1.items[1])).toBe(200);
    expect(longer.tracks.A2.items[0].len).toBe(150);
    const shorter = runAll(stateOf(tl), [{ id: "setLength", params: { seconds: 4 } }]).tl;
    expect(lengthOf(shorter)).toBe(100);
    expect(Object.values(shorter.tracks).flatMap((t) => t.items).every((i) => endOf(i) <= 100)).toBe(true);
    expect(shorter.tracks.V2.items.map((i) => [i.rec, i.len])).toEqual([[90, 10]]);
  });

  it("runs the chat's list as one edit, refs read before it, all or none", () => {
    const tl = reel();
    expect(clipOfRef(tl, "V1:2")).toBe(key(tl, "V1", 75));
    expect(clipOfRef(tl, "V9:1")).toBeNull();
    // "move the B-roll two frames later", then lock V2
    const s = runAll(stateOf(tl), [{ id: "move", params: { frames: 2 }, ref: "V2:1" }, { id: "lock", params: { track: 2 } }]);
    expect(s.tl.tracks.V2.items[0].rec).toBe(92);
    expect(s.tl.tracks.V2.locked).toBe(true);
    expect(runAll(stateOf(tl), [{ id: "seek", params: { seconds: 2 } }]).playhead).toBe(50);
    expect(() => runAll(stateOf(tl), [{ id: "seek", params: { seconds: 2 } }, { id: "nudgeOn" }])).toThrow("Command 2 (nudgeOn): nothing to do it on");
    expect(() => runAll(stateOf(tl), [{ id: "save" }])).toThrow("not a command here");
    expect(() => runAll(stateOf(tl), [{ id: "setLength" }])).toThrow("needs seconds");
    expect(() => runAll(stateOf(tl), [{ id: "move", ref: "V7:1", params: { frames: 1 } }])).toThrow("no clip V7:1");
    expect(() => runAll(stateOf(tl), [{ id: "move", ref: "V2:1" }])).toThrow("give frames or seconds");
    expect(find(tl, key(tl, "V2", 90))!.item.rec).toBe(90); // nothing changed the timeline it was given
  });

  it("shows the timeline to the chat as refs and seconds, and lists only its own commands", () => {
    const tl = reel();
    const v = stateView(stateOf(tl, { sel: [key(tl, "V2", 90)], playhead: 50, marks: [25, null] }));
    expect(v).toMatchObject({ fps: 25, length: 6, playhead: 2, in: 1, out: null, selection: ["V2:1"] });
    expect(v.tracks.V2.clips).toEqual([{ ref: "V2:1", rec: 3.6, len: 1.6, name: "Rolls", src: "roll.mp4", src_key: "b" }]);
    expect(JSON.stringify(v)).not.toContain('"_k"');
    const lines = commandLines();
    expect(lines).toContain("setLength(seconds: the new length in seconds)");
    expect(lines).not.toMatch(/^save\b|^play\b|^undo\b/m);
  });
});

describe("lowerUnderVoice from the chat", () => {
  it("refuses with no speech known, on A1 and on an empty track; never touches the keys", async () => {
    const { spoken, measured } = await import("./loudness");
    const tl = reel();
    const k = key(tl, "A2", 0);
    tl.tracks.A2.items[0]!.keys = { gain_db: [[10, -3, "linear"]] };
    expect(() => runAll(stateOf(tl), [{ id: "lowerUnderVoice", params: { track: 2 } }])).toThrow("Command 1 (lowerUnderVoice): No speech on A1 is known yet");
    expect(() => runAll(stateOf(tl), [{ id: "lowerUnderVoice", params: { track: 1 } }])).toThrow("A1 is the voice");
    expect(() => runAll(stateOf(tl), [{ id: "lowerUnderVoice", params: { track: 3 } }])).toThrow("A3 has no clips");
    expect(find(tl, k)!.item.keys!.gain_db).toEqual([[10, -3, "linear"]]);
    // once the track menu has read the words: A2 comes down where A1 speaks (source seconds 4.2–5 = frames 5–25; 150 ms down, 400 ms up)
    spoken.set("cam", [[4.2, 5]]);
    try {
      const out = runAll(stateOf(tl), [{ id: "lowerUnderVoice", params: { track: 2 } }]).tl;
      expect(find(out, k)!.item.keys!.gain_db!.map((x) => [x[0], x[1]])).toEqual([[1.25, 0], [5, -12], [25, -12], [35, 0]]);
    } finally {
      spoken.clear();
      measured.clear();
    }
  });
});

describe("nle commands: markers, lift and extract, split all, gaps, transitions", () => {
  it("M adds a marker at the playhead (not on one already there); ⇧↑ ⇧↓ go from marker to marker", () => {
    let s = press("addMarker", stateOf(reel(), { playhead: 40 }));
    s = press("addMarker", { ...s, playhead: 100 });
    expect(s.tl.markers).toEqual([{ frame: 40, name: "Marker 1", color: "Blue" }, { frame: 100, name: "Marker 2", color: "Blue" }]);
    expect(COMMANDS.addMarker.enabled({ ...s, playhead: 40 })).toBe(false);
    expect(press("nextMarker", { ...s, playhead: 0 }).playhead).toBe(40);
    expect(press("nextMarker", { ...s, playhead: 40 }).playhead).toBe(100);
    expect(press("nextMarker", { ...s, playhead: 120 }).playhead).toBe(120);
    expect(press("prevMarker", { ...s, playhead: 100 }).playhead).toBe(40);
    expect(COMMANDS.deleteMarker.run({ ...s, playhead: 100 }, {}).tl.markers).toEqual([{ frame: 40, name: "Marker 1", color: "Blue" }]);
  });

  it("the chat names a marker, colours it from the eight and gives it a note and a duration", () => {
    const s = runAll(stateOf(reel(), { playhead: 25 }), [
      { id: "addMarker", params: { name: "Hook ends", color: "Green" } },
      { id: "editMarker", params: { color: "Lavender", note: "breath", frames: 12 } },
    ]);
    expect(s.tl.markers).toEqual([{ frame: 25, name: "Hook ends", color: "Lavender", note: "breath", dur: 12 }]);
    expect(() => runAll(s, [{ id: "editMarker", params: { color: "Orange" } }])).toThrow("color is one of Red, Yellow, Green, Cyan, Blue, Purple, Pink, Lavender");
    expect(commandLines()).toContain("editMarker(name?: its name, color?: its colour (Red | Yellow | Green | Cyan | Blue | Purple | Pink | Lavender), note?: a note, frames?: its duration in frames)");
  });

  it("nothing picked, In and Out marked: Delete lifts the range on the unlocked tracks, ripple delete extracts it", () => {
    const tl = setTrack(reel(), "A2", { locked: true });
    const s = stateOf(tl, { marks: [50, 99] });
    const lifted = press("delete", s).tl;
    expect(lifted.tracks.V1.items.map((i) => [i.rec, i.len])).toEqual([[0, 50], [100, 50]]);
    expect(lifted.tracks.A2.items[0].len).toBe(150);
    const pulled = press("rippleDelete", s).tl;
    expect(pulled.tracks.V1.items.map((i) => [i.rec, i.len])).toEqual([[0, 50], [50, 50]]);
    // a picked clip wins over the range; no range and nothing picked: nothing to do
    expect(press("delete", { ...s, sel: [key(tl, "V2", 90)] }).tl.tracks.V2.items).toEqual([]);
    expect(COMMANDS.delete.enabled(stateOf(tl, { marks: [50, null] }))).toBe(false);
  });

  it("W with nothing picked splits every unlocked track at the playhead", () => {
    const tl = setTrack(reel(), "A2", { locked: true });
    const out = press("split", stateOf(tl, { playhead: 30 })).tl;
    expect(out.tracks.V1.items.map((i) => i.rec)).toEqual([0, 30, 75]);
    expect(out.tracks.A1.items.map((i) => i.rec)).toEqual([0, 30, 75]);
    expect(out.tracks.A2.items).toHaveLength(1);
  });

  it("Close Gap closes the picked gap", () => {
    const tl = remove(reel(), [key(reel(), "V2", 90)]);
    const cut = remove(tl, [key(tl, "V1", 0)]);
    const s = stateOf(cut, { gap: { track: "V1", from: 0, to: 75 } });
    expect(COMMANDS.closeGap.enabled(stateOf(cut))).toBe(false);
    expect(COMMANDS.closeGap.run(s, {}).tl.tracks.V1.items[0].rec).toBe(0);
  });

  it("⌘T: a 1 s cross dissolve at the cut nearest the playhead, the linked voice a crossfade; a dip from the menu; Delete takes a picked one off", () => {
    const s = stateOf(reel(), { playhead: 60 });
    const out = press("addDissolve", s).tl;
    expect(out.tracks.V1.items[1].trans).toEqual({ type: "dissolve", len: 25, at: "center" });
    expect(out.tracks.A1.items[1].trans).toEqual({ type: "crossfade", len: 25, at: "center" });
    // B-roll picked: its track has no cut, nothing changes
    expect(press("addDissolve", { ...s, sel: [key(s.tl, "V2", 90)] }).tl).toBe(s.tl);
    const dip = COMMANDS.addDipToBlack.run(s, {}).tl;
    expect(dip.tracks.V1.items[1].trans?.type).toBe("dip_black");
    expect(dip.tracks.A1.items[1].trans?.type).toBe("crossfade");
    const k = out.tracks.V1.items[1]._k!;
    const off = press("delete", stateOf(out, { trans: k })).tl;
    expect(off.tracks.V1.items[1].trans).toBeUndefined();
    expect(off.tracks.V1.items).toHaveLength(2);
  });
});

describe("Step 1 NLE parity: stateView window/include, surgical commands, resolvedSources, audioContext", () => {
  it("supports from_s/to_s windowing with global 1-based refs and include sections without leaking paths or color grading", () => {
    const tl = reel();
    tl.timeline.width = 1080;
    tl.timeline.height = 1920;
    tl.tracks.V1.items[1]!.zoom = 1.25;
    tl.tracks.V1.items[1]!.pan = 12;
    tl.tracks.A1.items[1]!.gain_db = -4;
    tl.tracks.A1.items[1]!.fade_in = 5;
    (tl.tracks.V1.items[1] as Record<string, unknown>).grade = { exposure: 0.5 };
    tl.markers = [{ frame: 25, name: "M1", color: "Blue" }, { frame: 100, name: "M2", color: "Green" }];

    // Default call includes markers, omits sources and speech_clips
    const base = stateView(stateOf(tl));
    expect(base.markers).toHaveLength(2);
    expect(base.sources).toBeUndefined();
    expect(base.speech_clips).toBeUndefined();
    expect(base.counts).toMatchObject({ clips: 6, markers: 2 });

    // Window [3.0, 5.5] keeps V1:2 (global 1-based ref, NOT V1:1), V2:1, A1:2, A2:1, and marker M2
    const win = stateView(stateOf(tl), { from_s: 3.0, to_s: 5.5, include: ["details", "markers", "sources", "words"] });
    expect(win.window).toEqual({ from_s: 3, to_s: 5.5 });
    expect(win.tracks.V1.clips.map((c) => c.ref)).toEqual(["V1:2"]);
    expect(win.tracks.V1.clips[0]).toMatchObject({
      ref: "V1:2",
      in: 16,
      before: 16,
      after: 21,
      zoom: 1.25,
      pan: 12,
    });
    expect(JSON.stringify(win.tracks.V1.clips[0])).not.toContain("exposure");
    expect(win.tracks.A1.clips[0]).toMatchObject({ ref: "A1:2", gain_db: -4, fade_in: 0.2 });
    expect(win.markers).toEqual([{ t: 4, name: "M2", color: "green" }]);
    // Sources strip raw local paths
    expect(win.sources).toBeDefined();
    expect(win.sources!.cam).toMatchObject({ name: "cam.mp4", fps: 25, dur: 40 });
    expect((win.sources!.cam as Record<string, unknown>).path).toBeUndefined();
    // Speech clips emitted only when "words" requested (windowed to [3.0, 5.5])
    expect(win.speech_clips).toEqual([
      { ref: "A1:2", rec: 3, len: 3, in: 16, speed: 1, src_key: "cam" },
    ]);
    // Active video clips helper
    expect(activeVideoClipRefsAt(tl, 100)).toEqual(["V1:2", "V2:1"]);
    expect(activeVideoClipRefsAt(tl, 10)).toEqual(["V1:1"]);
  });

  it("omits camera and newText from nleCommandSummary and rejects camera in runAll", () => {
    const summary = nleCommandSummary();
    expect(summary).toContain("placeClip(");
    expect(summary).toContain("placeSfx(");
    expect(summary).toContain("swapTake(");
    expect(summary).toContain("trimClip(");
    expect(summary).toContain("slipClip(");
    expect(summary).toContain("moveClip(");
    expect(summary).toContain("setSpeed(");
    expect(summary).toContain("setAudio(");
    expect(summary).toContain("setFraming(");
    expect(summary).not.toMatch(/\bcamera\b/);
    expect(summary).not.toMatch(/\bnewText\b/);
    expect(() => runAll(stateOf(reel()), [{ id: "camera", ref: "V1:1", params: { exposure: 0.5 } }])).toThrow("not a command here");
  });

  it("placeClip places external resolvedSources with path stripped, coverZoom, and auto_track stacking", () => {
    const tl = reel();
    tl.timeline.width = 1080;
    tl.timeline.height = 1920;
    const out = runAll(
      stateOf(tl, { playhead: 95 }),
      [
        {
          id: "placeClip",
          params: { src: "ver_broll_1", track: "V2", at: 3.8, in: 0.5, len: 1.5, mode: "auto_track", coverZoom: true },
        },
        {
          id: "placeClip",
          params: { src: "ver_sfx_1", track: "A3", at: 1.0, len: 1.2, mode: "auto_track", gainDb: -9 },
        },
      ],
      {
        resolvedSources: {
          ver_broll_1: { versionId: "ver_broll_1", name: "Gym Roll", fps: 25, dur: 250, w: 1920, h: 1080, path: "/secret/disk/roll.mp4", sound: true },
          ver_sfx_1: { versionId: "ver_sfx_1", name: "Whoosh", fps: 25, dur: 100, w: 0, h: 0, mediaKind: "audio", sound: true },
        },
      },
    );
    // V2 was occupied at frame 95 (90..130), so auto_track bumped to V3
    expect(out.tl.tracks.V3?.items).toHaveLength(1);
    expect(out.tl.tracks.V3.items[0]).toMatchObject({ src: "ver_broll_1", rec: 95, len: 38 });
    expect(out.tl.tracks.V3.items[0].zoom).toBeGreaterThan(3);
    // Local disk directory path stripped to basename only
    expect(out.tl.sources.ver_broll_1.path).toBe("roll.mp4");
    expect(String(out.tl.sources.ver_broll_1.path)).not.toContain("/secret/disk");
    // SFX placed on A3 with gainDb
    expect(out.tl.tracks.A3?.items).toHaveLength(1);
    expect(out.tl.tracks.A3.items[0]).toMatchObject({ src: "ver_sfx_1", rec: 25, len: 30, gain_db: -9 });
  });

  it("swapTake replaces a V1 clip (single & multi-cut), ripples downstream, and syncs linked A1", () => {
    const tl = reel();
    const out = runAll(
      stateOf(tl),
      [{ id: "swapTake", ref: "V1:1", params: { src: "ver_alt", cuts: [[1.0, 2.0], [3.0, 4.5]] } }],
      { resolvedSources: { ver_alt: { versionId: "ver_alt", name: "Take 2", fps: 25, dur: 500, w: 1080, h: 1920, sound: true } } },
    );
    // Original V1:1 was 75f (3.0s). Two cuts = 25f + 38f = 63f (delta = -12f). V1:2 moves from 75 to 63.
    expect(out.tl.tracks.V1.items.map((i) => [i.src, i.rec, i.len])).toEqual([
      ["ver_alt", 0, 25],
      ["ver_alt", 25, 38],
      ["cam", 63, 75],
    ]);
    expect(out.tl.tracks.A1.items.map((i) => [i.src, i.rec, i.len])).toEqual([
      ["ver_alt", 0, 25],
      ["ver_alt", 25, 38],
      ["cam", 63, 75],
    ]);
    // Rejects non-V1 target
    expect(() => runAll(stateOf(tl), [{ id: "swapTake", ref: "V2:1", params: { src: "b", len: 1 } }])).toThrow("only works on V1");
  });

  it("trimClip, slipClip, moveClip, setSpeed, setAudio, setFraming work surgically and roll back atomically on error", () => {
    const tl = reel();
    // trimClip on V1:1 tail -0.4s (-10f) ripples V1:2 & A1:2 earlier by 10f
    const trimmed = runAll(stateOf(tl), [{ id: "trimClip", ref: "V1:1", params: { tail: -0.4 } }]).tl;
    expect(trimmed.tracks.V1.items.map((i) => [i.rec, i.len])).toEqual([[0, 65], [65, 75]]);
    expect(trimmed.tracks.A1.items.map((i) => [i.rec, i.len])).toEqual([[0, 65], [65, 75]]);

    // slipClip shifts source in-point without moving timeline rec
    const slipped = runAll(stateOf(tl), [{ id: "slipClip", ref: "V1:1", params: { delta: 0.4 } }]).tl;
    expect(slipped.tracks.V1.items[0]).toMatchObject({ rec: 0, len: 75, in: 110 });
    expect(slipped.tracks.A1.items[0]).toMatchObject({ rec: 0, len: 75, in: 110 });
    expect(() => runAll(stateOf(tl), [{ id: "slipClip", ref: "V2:1", params: { delta: -1 } }])).toThrow("head headroom");

    // moveClip moves overlay across time and track (V2 -> V3); refuses V1 or cross-kind move
    const moved = runAll(stateOf(tl), [{ id: "moveClip", ref: "V2:1", params: { at: 1.0, track: "V3" } }]).tl;
    expect(moved.tracks.V2.items).toHaveLength(0);
    expect(moved.tracks.V3?.items).toHaveLength(1);
    expect(moved.tracks.V3.items[0]).toMatchObject({ rec: 25, len: 40 });
    expect(() => runAll(stateOf(tl), [{ id: "moveClip", ref: "V1:1", params: { delta: 0.5 } }])).toThrow("overlay clips");
    expect(() => runAll(stateOf(tl), [{ id: "moveClip", ref: "V2:1", params: { track: "A3" } }])).toThrow("cannot move V2 clip to track A3");

    // setSpeed scales length and ripples V1 downstream
    const sped = runAll(stateOf(tl), [{ id: "setSpeed", ref: "V1:1", params: { speed: 1.5 } }]).tl;
    expect(sped.tracks.V1.items[0]).toMatchObject({ speed: 1.5, len: 50 });
    expect(sped.tracks.V1.items[1].rec).toBe(50);
    expect(sped.tracks.A1.items[0]).toMatchObject({ speed: 1.5, len: 50 });

    // setAudio sets gain/fades/mute on audio clip or via linked video clip
    const aud = runAll(stateOf(tl), [
      { id: "setAudio", ref: "V1:1", params: { gainDb: -3, fadeIn: 0.2, fadeOut: 0.4 } },
      { id: "setAudio", ref: "A2:1", params: { muted: true } },
    ]).tl;
    expect(aud.tracks.A1.items[0]).toMatchObject({ gain_db: -3, fade_in: 5, fade_out: 10 });
    expect(aud.tracks.A2.items[0].enabled).toBe(false);

    // setFraming sets zoom/pan/tilt on video clip and refuses audio clip
    const framed = runAll(stateOf(tl), [{ id: "setFraming", ref: "V1:1", params: { zoom: 1.4, pan: -20, tilt: 15 } }]).tl;
    expect(framed.tracks.V1.items[0]).toMatchObject({ zoom: 1.4, pan: -20, tilt: 15 });
    expect(() => runAll(stateOf(tl), [{ id: "setFraming", ref: "A1:1", params: { zoom: 1.2 } }])).toThrow("video clips");

    // Atomic rollback: second command throws, original timeline stays untouched
    expect(() =>
      runAll(stateOf(tl), [
        { id: "setFraming", ref: "V1:1", params: { zoom: 1.5 } },
        { id: "setSpeed", ref: "V1:1", params: { speed: 9 } },
      ]),
    ).toThrow("between 0.25 and 4.0");
    expect(tl.tracks.V1.items[0].zoom).toBeUndefined();
  });

  it("uses host audioContext for lowerUnderVoice (speechSpansS) and normalize (sourceLufs)", () => {
    const tl = reel();
    const out = runAll(
      stateOf(tl),
      [
        { id: "lowerUnderVoice", params: { track: 2, amount: 10 } },
        { id: "normalize", ref: "A1:1", params: { target: -15 } },
      ],
      {
        audioContext: {
          speechSpansS: [[0.5, 2.0]],
          sourceLufs: { cam: -21 },
        },
      },
    ).tl;
    expect(out.tracks.A2.items[0].keys?.gain_db?.length).toBeGreaterThan(0);
    expect(out.tracks.A1.items[0].norm_db).toBe(6);
  });

  it("handles negative ripple safely on overlays, closeGap at playhead, string lock track, volume alias, muted A1 speech, linked overlay move, and measuredBlocks", () => {
    // 1. Negative ripple clamps overlay V2 and keeps linked V2+A2 in sync
    const tlRipple = reel();
    tlRipple.tracks.V2.items = [
      { src: "b", rec: 10, len: 50, in: 0, _k: "v2a" },
      { src: "b", rec: 90, len: 40, in: 0, link: 77, _k: "v2b" },
    ];
    tlRipple.tracks.A2.items = [{ src: "b", rec: 90, len: 40, in: 0, link: 77, _k: "a2b" }];
    // Shrink V1:1 by 40 frames (1.6s) -> V2:2 clamps from 90 to 60 (delta -30) and linked A2:1 must also move to 60
    const afterTrim = runAll(stateOf(tlRipple), [{ id: "trimClip", ref: "V1:1", params: { tail: -1.6 } }]).tl;
    expect(afterTrim.tracks.V2.items[0]).toMatchObject({ rec: 10, len: 50 });
    expect(afterTrim.tracks.V2.items[1].rec).toBe(60);
    expect(afterTrim.tracks.A2.items[0].rec).toBe(60);

    // 2. closeGap resolves gap at playhead when s.gap is unset AND honors explicit track override over UI-selected gap
    const tlGap = reel();
    tlGap.tracks.V1.items[1].rec = 100;
    tlGap.tracks.A1.items[1].rec = 100;
    const closed = runAll(stateOf(tlGap, { playhead: 85 }), [{ id: "closeGap" }]).tl;
    expect(closed.tracks.V1.items[1].rec).toBe(75);
    expect(closed.tracks.A1.items[1].rec).toBe(75);

    const closedOverride = runAll(
      stateOf(tlGap, { playhead: 85, gap: { track: "V2", from: 0, to: 90 } }),
      [{ id: "closeGap", params: { track: "V1" } }],
    ).tl;
    expect(closedOverride.tracks.V1.items[1].rec).toBe(75);

    // 3. lock accepts string track IDs ("A1", "V3") and numbers (2 -> V2)
    const locked = runAll(stateOf(reel()), [{ id: "lock", params: { track: "A1" } }, { id: "lock", params: { track: 2 } }]).tl;
    expect(locked.tracks.A1.locked).toBe(true);
    expect(locked.tracks.V2.locked).toBe(true);
    expect(locked.tracks.A2.locked).toBeUndefined();

    // 4. key accepts "volume" alias writing to gain_db, and stateView emits "gain_db"
    const keyed = runAll(stateOf(reel(), { playhead: 10 }), [{ id: "key", ref: "A1:1", params: { prop: "volume", value: -4 } }]).tl;
    expect(keyed.tracks.A1.items[0].keys?.gain_db?.length).toBeGreaterThan(0);
    const view = stateView(stateOf(keyed), { include: ["details"] });
    const a1Clip = (view.tracks.A1.clips as Array<Record<string, unknown>>)[0];
    expect(Object.keys((a1Clip.keyframes as Record<string, unknown>) ?? {})).toContain("gain_db");

    // 5. muted A1 emits empty speech_clips instead of falling back to V1
    const tlMuted = reel();
    tlMuted.tracks.A1.mute = true;
    const mutedView = stateView(stateOf(tlMuted), { include: ["words"] });
    expect(mutedView.speech_clips).toEqual([]);

    // 6. moveClip moves linked overlay partner (V2 + A2) in sync, and rejects same-track collision or V1-linked overlay
    const tlLinked = reel();
    tlLinked.tracks.V2.items[0].link = 9;
    tlLinked.tracks.A2.items = [{ src: "b", rec: 90, len: 40, in: 0, link: 9, _k: "a2link" }];
    const moved = runAll(stateOf(tlLinked), [{ id: "moveClip", ref: "V2:1", params: { at: 2.0, track: "V3" } }]).tl;
    expect(moved.tracks.V3.items[0].rec).toBe(50);
    expect(moved.tracks.A2.items[0].rec).toBe(50);

    const tlSamePartner = reel();
    tlSamePartner.tracks.V2.items[0].link = 12;
    tlSamePartner.tracks.V3 = { name: "V3", items: [{ src: "b", rec: 90, len: 40, in: 0, link: 12, _k: "v3p" }] };
    expect(() => runAll(stateOf(tlSamePartner), [{ id: "moveClip", ref: "V2:1", params: { track: "V3" } }])).toThrow("linked partner");

    const tlMainLink = reel();
    tlMainLink.tracks.V2.items[0].link = 1; // linked to V1:1
    expect(() => runAll(stateOf(tlMainLink), [{ id: "moveClip", ref: "V2:1", params: { at: 2.0 } }])).toThrow("main track");

    // 7. setSpeed rounds speed before dur check so output always passes handCheck
    const tlEdge = withKeys({
      timeline: { fps: 25, width: 1080, height: 1920, name: "Edge" },
      sources: { s: { path: "/m/s.mp4", fps: 25, dur: 100 } },
      tracks: { V1: { items: [{ src: "s", rec: 0, len: 100, in: 0 }] } },
    });
    const spedEdge = runAll(stateOf(tlEdge), [{ id: "setSpeed", ref: "V1:1", params: { speed: 1.3336 } }]).tl;
    expect(spedEdge.tracks.V1.items[0].speed).toBe(1.334);
    expect(handCheck(spedEdge, { edj_version: 1, tracks: { V1: ["speed"] } })).toEqual([]);

    // 8. normalize decodes base64 measuredBlocks from host audioContext
    const blocks = new Float32Array(100).fill(0.01); // 10s @ 100ms blocks; -0.691 + 10*log10(0.01) = -20.691 LUFS
    const b64 = Buffer.from(blocks.buffer, blocks.byteOffset, blocks.byteLength).toString("base64");
    const normed = runAll(
      stateOf(reel()),
      [{ id: "normalize", ref: "A1:1", params: { target: -14 } }],
      { audioContext: { measuredBlocks: { cam: b64 } } },
    ).tl;
    expect(normed.tracks.A1.items[0].norm_db).toBeCloseTo(6.7, 0);

    // 9. stateView includes gain_db, norm_db, and gain_range by default without needing include: ["details"],
    //    and normalize defaults music on A3 to -30 LUFS (not -24 SFX target)
    const musicTl = reel();
    musicTl.sources.song = { name: "Theme Song.mp3", fps: 25, dur: 1500 };
    musicTl.tracks.A3 = {
      name: "Sound",
      items: [{ src: "song", rec: 0, len: 750, in: 0, gain_db: -10, norm_db: -4, keys: { gain_db: [[0, -10, "linear"], [50, -22, "linear"]] }, _k: "s3" }],
    };
    const defaultView = stateView(stateOf(musicTl));
    expect(defaultView.tracks.A3!.clips[0]).toMatchObject({ gain_db: -10, norm_db: -4, gain_range: [-22, -10] });

    const normedSong = runAll(
      stateOf(musicTl),
      [{ id: "normalize", ref: "A3:1" }],
      { audioContext: { sourceLufs: { song: -10 } } },
    ).tl;
    expect(normedSong.tracks.A3!.items[0]!.norm_db).toBe(-20); // -30 - (-10) = -20 dB (music target, not -24 SFX)

    // 10. Guest speech track on A3 normalizes to -16 LUFS (not -30 music), and muted track emits mute: true in stateView
    const guestTl = reel();
    guestTl.sources.guest = { name: "guest.wav", fps: 25, dur: 1500 };
    guestTl.tracks.A2.mute = true;
    guestTl.tracks.A3 = {
      name: "Guest",
      items: [{ src: "guest", rec: 0, len: 750, in: 0, _k: "g3" }],
    };
    expect(stateView(stateOf(guestTl)).tracks.A2).toMatchObject({ mute: true });
    const normedGuest = runAll(
      stateOf(guestTl),
      [{ id: "normalize", ref: "A3:1" }],
      { audioContext: { sourceLufs: { guest: -28 } } },
    ).tl;
    expect(normedGuest.tracks.A3!.items[0]!.norm_db).toBe(12); // -16 - (-28) = +12 dB (voice target!)
  });
});
