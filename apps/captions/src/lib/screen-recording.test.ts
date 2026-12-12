import { timing } from "./screen-edit";
import { describe, expect, it } from "vitest";
import { cursorAt, deadEdges, drags, cameraCut, cameraPlace, splitLook, faceFollower, zoomFloor, zoomView, alphaFileName, alphaPacking, autoZooms, backgroundStops, bubbleRect, defaultCamera, defaultLook, drawFrame, layout, normalizeLook, opaqueLook, outputSize, pointerAt, pointerPath, pointerPress, trackingOf, shadowOf, smoothPointer, sideRects, trimOf, keptParts, piecesOf, togglePiece, joinAt, type ScreenEvents, type ScreenLook } from "./screen-recording";

const events: ScreenEvents = {
  v: 1,
  width: 3840,
  height: 2160,
  moves: [[0, 0.1, 0.1], [0.4, 0.2, 0.2], [0.8, 0.3, 0.3]],
  clicks: [[5, 0.8, 0.2], [6, 0.9, 0.3], [20, 0.5, 0.5], [21, 1.4, 0.5]],
};

describe("screen recording", () => {

  it("holds a zoom through a drag: the release counts, and the next press is measured from it", () => {
    const press = (t: number): [number, number, number] => [t, 0.4, 0.4];
    // a press at 10 s held until 14.7 s, the next press at 15.75 s: 5.75 s after the press, 1 s after the release
    const dragged = autoZooms({ clicks: [press(10), press(15.75)], releases: [[14.7, 0.6, 0.6], [15.9, 0.4, 0.4]], moves: [] }, 60);
    expect(dragged.map((z) => [z.start, z.end])).toEqual([[9.4, 18.4]]);
    expect(dragged[0].x).toBeCloseTo(0.4); // aimed by the presses
    // the same presses from an app that logs no releases: two zooms
    expect(autoZooms({ clicks: [press(10), press(15.75)], moves: [] }, 60)).toHaveLength(2);
    // a release with no press near it starts nothing
    expect(autoZooms({ clicks: [press(10)], releases: [[30, 0.5, 0.5]], moves: [] }, 60)).toHaveLength(1);
  });

  it("with no click in the picture, zooms where the pointer was at work", () => {
    const line = (from: number, to: number, x0: number, x1: number, y = 0.5) =>
      Array.from({ length: Math.round((to - from) * 10) + 1 }, (_, i) => {
        const k = i / Math.round((to - from) * 10);
        return [from + (to - from) * k, x0 + (x1 - x0) * k, y] as [number, number, number];
      });
    // 5 s of moving across the picture: one zoom, from half a second before to a second after, aimed at its middle
    const worked = autoZooms({ clicks: [], moves: line(2, 7, 0.2, 0.6) }, 20);
    expect(worked.map((z) => [z.start, z.end])).toEqual([[1.5, 8]]);
    expect(worked[0].x).toBeCloseTo(0.4);
    // a pointer left lying makes none, however long
    expect(autoZooms({ clicks: [], moves: line(2, 12, 0.5, 0.5) }, 20)).toEqual([]);
    // nor does one outside the recorded window (his 3.5 s recording: the pointer sat on the recorder's own bar)
    expect(autoZooms({ clicks: [], moves: line(0.2, 3.3, 1.02, 1.04, 0.04) }, 3.485)).toEqual([]);
    // a 2 s pause ends a stretch; two stretches far enough apart are two zooms
    expect(autoZooms({ clicks: [], moves: [...line(1, 4, 0.2, 0.5), ...line(9, 13, 0.6, 0.9)] }, 20)).toHaveLength(2);
    // a click in the picture decides alone: movement elsewhere adds nothing
    expect(autoZooms({ clicks: [[15, 0.5, 0.5]], moves: line(2, 7, 0.2, 0.6) }, 20).map((z) => [z.start, z.end])).toEqual([[14.4, 17.5]]);
  });

  it("reads a look saved before the newer fields existed as it was", () => {
    // what the editor saved on 2026-11-10, before shadowAmount, trim, colors and pointerHidden
    const old = { zooms: [], follow: true, pointer: 2, smooth: 0.2, hideIdle: true, clickRings: true, background: "violet", padding: 0.065, radius: 0.018, shadow: true, shape: "source", fill: false } as ScreenLook;
    const look = normalizeLook(old, events, 30);
    expect(look).toMatchObject(old);
    expect(shadowOf(look)).toBe(0.45); // the shadow it always had
    expect(look.zoomFit).toBe("inside"); // and a zoom keeps its window as it was
    expect(shadowOf({ shadow: false })).toBe(0);
    expect(backgroundStops(look)).toEqual(["#7c3aed", "#db2777"]);
    expect(trimOf(look, 30)).toEqual({ start: 0, end: 30 });
    expect(normalizeLook(null, events, 30)).toEqual(defaultLook(events, 30));
  });

  it("puts a broken look's zooms in order, apart and inside the recording", () => {
    const z = (start: number, end: number) => ({ start, end, x: 0.5, y: 0.5, scale: 2 });
    const look = normalizeLook({ zooms: [z(8, 12), z(1, 4), z(3, 6), z(28, 40), z(20, 20.2), { ...z(14, 16), x: Number.NaN }], padding: 9, pointer: -1 }, events, 30);
    expect(look.zooms.map((o) => [o.start, o.end])).toEqual([[1, 4], [4, 6], [8, 12], [28, 30]]);
    expect(look.padding).toBe(0.15);
    expect(look.pointer).toBe(0.8);
  });

  it("takes the background from a preset, one color or your own two", () => {
    expect(backgroundStops({ background: "color", color: "#112233" })).toEqual(["#112233", "#112233"]);
    expect(backgroundStops({ background: "custom", stops: ["#000000", "#ffffff"] })).toEqual(["#000000", "#ffffff"]);
    expect(backgroundStops({ background: "custom", stops: ["red", "#ffffff"] as [string, string] })).toEqual(["#7c3aed", "#db2777"]);
    expect(backgroundStops({ background: "gone" })).toEqual(["#7c3aed", "#db2777"]);
  });

  it("lets a zoom's window grow into the space beside it before it crops, or zooms the whole frame", () => {
    // a square recording in a wide frame, no padding: at rest a 1080 square in the middle of 1920×1080
    const base = { ...defaultLook(events, 30), shape: "16:9" as const, padding: 0, follow: false };
    const at = (zoomFit: "inside" | "space" | "frame", scale: number, x = 0.5, y = 0.5) =>
      layout({ ...base, zoomFit, zooms: [{ start: -10, end: 10, x, y, scale }] }, [], 0, 2000, 2000, 1920, 1080);
    // inside: the window stays 1080 wide and half of each side is cut off at 2×
    expect(at("inside", 2)).toMatchObject({ box: { x: 420, y: 0, w: 1080, h: 1080 }, src: { w: 1000, h: 1000 } });
    // space at 1.5×: the window is 1620 wide and shows the recording's whole width; only the height is cut
    const grown = at("space", 1.5);
    expect(grown.box).toEqual({ x: 150, y: 0, w: 1620, h: 1080 });
    expect(grown.src.w).toBeCloseTo(2000);
    expect(grown.src.h).toBeCloseTo(2000 / 1.5);
    // space at 2×: it has reached the frame's sides and shows 1920 of 2160, not 1080
    const full = at("space", 2);
    expect(full.box).toEqual({ x: 0, y: 0, w: 1920, h: 1080 });
    expect(full.src.w).toBeCloseTo((1920 / 2160) * 2000);
    // looking at the left edge: no gap opens on the left
    expect(at("space", 2, 0, 0.5).src.x).toBeCloseTo(0);
    expect(at("space", 2, 0, 0.5).box.x).toBe(0);
    // with padding, space stops at the padding and frame goes past it, growing its corners
    const padded = (zoomFit: "space" | "frame") =>
      layout({ ...base, padding: 0.1, zoomFit, zooms: [{ start: -10, end: 10, x: 0.5, y: 0.5, scale: 3 }] }, [], 0, 2000, 2000, 1920, 1080);
    expect(padded("space").box).toEqual({ x: 108, y: 108, w: 1704, h: 864 });
    expect(padded("space").grown).toBe(1);
    expect(padded("frame").box).toEqual({ x: 0, y: 0, w: 1920, h: 1080 });
    expect(padded("frame").grown).toBe(3);
    // a frame that is filled has no window to grow: as before
    expect(layout({ ...base, fill: true, zoomFit: "frame", zooms: [{ start: -10, end: 10, x: 0.5, y: 0.5, scale: 2 }] }, [], 0, 2000, 2000, 1920, 1080).box).toEqual({ x: 0, y: 0, w: 1920, h: 1080 });
    // the aim pad's box is the part shown
    expect(zoomView({ ...base, zoomFit: "space" }, { start: 1, end: 5, x: 0.5, y: 0.5, scale: 1.5 }, 2000, 2000, 1920, 1080)).toMatchObject({ x: 0, w: 1 });
  });

  it("fills the whole frame with a zoom, however shallow, where that is chosen", () => {
    // a square recording in a wide frame with padding: at rest an 864 square, so 1920 / 864 covers the frame
    const base = { ...defaultLook(events, 30), shape: "16:9" as const, padding: 0.1, follow: false };
    expect(base.zoomFit).toBe("frame"); // what a new recording starts with
    const cover = 1920 / 864;
    const at = (t: number, scale: number) => layout({ ...base, zooms: [{ start: 0, end: 20, x: 0.5, y: 0.5, scale }] }, [], t, 2000, 2000, 1920, 1080);
    // a 1.3× zoom all the way in: the picture covers the frame, the window has grown by what that takes
    const shallow = at(10, 1.3);
    expect(shallow.box).toEqual({ x: 0, y: 0, w: 1920, h: 1080 });
    expect(shallow.grown).toBeCloseTo(cover);
    expect(shallow.src.w).toBeCloseTo(2000);
    expect(shallow.corners).toBeCloseTo(0); // no rounded corner of the background in a filled frame
    // on its way in it is in between, and at rest nothing has moved
    const half = at(0.35, 1.3);
    expect(half.grown).toBeGreaterThan(1);
    expect(half.grown).toBeLessThan(cover);
    expect(half.corners).toBeGreaterThan(0);
    expect(at(0, 1.3).corners).toBe(1);
    expect(at(0, 1.3).box).toEqual({ x: 528, y: 108, w: 864, h: 864 });
    // a deeper zoom keeps its own depth
    expect(at(10, 3).grown).toBe(3);
    expect(at(10, 3).corners).toBe(0);
    // the least depth, for the panel: only where zooms fill the frame
    expect(zoomFloor(base, 1)).toBeCloseTo(cover);
    expect(zoomFloor({ ...base, zoomFit: "space" }, 1)).toBe(1);
    expect(zoomFloor({ ...base, zoomFit: "inside" }, 1)).toBe(1);
    expect(zoomFloor({ ...base, fill: true }, 1)).toBe(1);
    expect(zoomFloor(base, 1, { ...defaultCamera(), layout: "side" })).toBe(1);
  });

  it("keeps the trim inside the recording", () => {
    expect(trimOf({ trim: { start: 2, end: 9 } }, 15)).toEqual({ start: 2, end: 9 });
    expect(trimOf({ trim: { start: -3, end: 99 } }, 15)).toEqual({ start: 0, end: 15 });
    expect(trimOf({ trim: { start: 14.95, end: 15 } }, 15)).toEqual({ start: 14.8, end: 15 });
  });

  it("slices the recording, takes a part out and puts it back", () => {
    const look: Pick<ScreenLook, "trim" | "splits" | "cuts"> = { trim: { start: 1, end: 10 }, splits: [3, 6, 12] };
    const pieces = piecesOf(look, 15);
    expect(pieces.map((p) => [p.start, p.end, p.cut])).toEqual([[1, 3, false], [3, 6, false], [6, 10, false]]);
    const cuts = togglePiece(look, pieces[1]);
    expect(keptParts({ ...look, cuts }, 15)).toEqual([{ start: 1, end: 3 }, { start: 6, end: 10 }]);
    expect(timing(keptParts({ ...look, cuts }, 15)).outAt(7)).toBe(3);
    const cut = piecesOf({ ...look, cuts }, 15)[1];
    expect(cut.cut).toBe(true);
    expect(togglePiece({ cuts }, cut)).toEqual([]);
    // a part out from under one of two cut slices leaves the other out
    expect(togglePiece({ cuts: [{ start: 3, end: 10 }] }, { start: 6, end: 10, cut: true })).toEqual([{ start: 3, end: 6 }]);
    // a split taken away: two kept parts are one again, and two parts taken out that met there are one
    expect(piecesOf({ ...look, ...joinAt(look, 3) }, 15).map((p) => [p.start, p.end])).toEqual([[1, 6], [6, 10]]);
    expect(joinAt({ cuts: [{ start: 3, end: 6 }, { start: 6, end: 8 }], splits: [3, 6, 8] }, 6)).toEqual({ cuts: [{ start: 3, end: 8 }], splits: [3, 8] });
    // both ends dragged inside a part taken out: all between them plays, and the timeline shows it kept
    const inside = { trim: { start: 3.5, end: 5.5 }, cuts: [{ start: 3, end: 6 }] };
    expect(keptParts(inside, 15)).toEqual([{ start: 3.5, end: 5.5 }]);
    expect(piecesOf(inside, 15)).toEqual([{ start: 3.5, end: 5.5, cut: false }]);
  });

  it("zooms in fully inside a zoom and not at all outside", () => {
    const look = { ...defaultLook(events, 30), follow: false, zoomFit: "inside" as const };
    const path = pointerPath(events);
    const whole = layout(look, path, 1, 3840, 2160, 1920, 1080);
    expect(whole.src).toEqual({ x: 0, y: 0, w: 3840, h: 2160 });
    const mid = layout(look, path, 5.75, 3840, 2160, 1920, 1080); // the zoom runs 4.4–8.5 s
    expect(mid.src.w).toBe(1920);
    expect(mid.box).toEqual(whole.box);
  });

  // one press at 2 s in the middle of a 2000×1000 picture: a zoom from 1.4 to 4.5 s
  const one: ScreenEvents = { v: 1, width: 2000, height: 1000, moves: [], clicks: [[2, 0.3, 0.6]] };
  // where a point of the picture is drawn at t, for a look
  const drawnAt = (look: ScreenLook, ev: ScreenEvents, t: number, x: number, y: number) => {
    const { box, src } = layout(look, pointerPath(ev), t, 2000, 1000, 1920, 960, null, ev.clicks);
    const k = box.w / src.w;
    return { x: box.x + (x * 2000 - src.x) * k, y: box.y + (y * 1000 - src.y) * k, k };
  };

  it("is back at rest at the end of a zoom too short for a whole way in and out, also at the recording's end", () => {
    for (const zoomFit of ["inside", "frame"] as const) {
      for (const [start, end] of [[1, 1.6], [1, 2.5], [8.8, 10]]) {
        const look = { ...defaultLook(one, 10), zoomFit, zooms: [{ start, end, x: 0.3, y: 0.6, scale: 3 }] };
        const rest = drawnAt(look, one, 0, 0.5, 0.5);
        expect(drawnAt(look, one, end, 0.5, 0.5)).toEqual(rest);
        expect(drawnAt(look, one, (start + end) / 2, 0.5, 0.5).k).toBeGreaterThan(rest.k * 1.5); // and it did go in
      }
    }
    // two short zooms back to back, the second with a press outside its aim: one smooth path, no jump
    const ev: ScreenEvents = { ...one, clicks: [[3.4, 0.9, 0.1]] };
    const look = { ...defaultLook(ev, 10), zoomFit: "inside" as const, zooms: [{ start: 2, end: 3, x: 0.2, y: 0.8, scale: 3 }, { start: 3, end: 4.2, x: 0.8, y: 0.2, scale: 3 }] };
    let was = drawnAt(look, ev, 1.9, 0.5, 0.5);
    const speeds = [0];
    for (let t = 1.9 + 1 / 120; t < 4.4; t += 1 / 120) {
      const now = drawnAt(look, ev, t, 0.5, 0.5);
      expect(Number.isFinite(now.x) && Number.isFinite(now.y)).toBe(true);
      speeds.push(Math.hypot(now.x - was.x, now.y - was.y) * 120);
      was = now;
    }
    expect(drawnAt(look, ev, 4.2, 0.5, 0.5)).toEqual(drawnAt(look, ev, 0, 0.5, 0.5));
  });

  it("follows a long drag through release, holds on small moves and ignores trips outside the window", () => {
    const moves: ScreenEvents["moves"] = [[0, 0.2, 0.5], [3, 0.21, 0.51], [4, 0.2, 0.5]];
    for (let i = 1; i < 240; i++) moves.push([4 + i / 60, 0.2 + 0.6 * i / 240, 0.5]);
    moves.push([8.4, -0.5, 0.2]);
    const ev: ScreenEvents = { ...one, clicks: [[2, 0.2, 0.5]], moves, releases: [[8, 0.81, 0.5]] };
    const path = pointerPath(ev);
    const look = defaultLook(ev, 12);
    expect(trackingOf(look)).toBe("auto");
    expect(look.zooms[0].end).toBe(10.5);
    expect(pointerAt(path, 8)?.x).toBe(0.81);
    const view = (t: number, size = 1920) => layout(look, path, t, 2000, 1000, size, size / 2, null, ev.clicks).src;
    expect(view(3.8)).toEqual(view(2.8));
    expect(view(6).x).toBeGreaterThan(view(4).x);
    expect(view(8.9).x).toBeCloseTo(view(9.4).x);
    for (let i = 0; i <= 240; i++) {
      const t = 4 + i / 60;
      const point = pointerAt(path, t)!;
      const crop = view(t);
      expect((point.x * 2000 - crop.x) / crop.w).toBeGreaterThan(0.1);
      expect((point.x * 2000 - crop.x) / crop.w).toBeLessThan(0.9);
    }
    // Seek backwards and change output resolution. Framing is independent of playback history and canvas size.
    expect(view(5.75, 3840)).toEqual(view(5.75));
    const fixed = { ...look, zooms: [{ ...look.zooms[0], tracking: "fixed" as const }] };
    const saved = normalizeLook(JSON.parse(JSON.stringify(fixed)), ev, 12);
    expect(trackingOf(saved, saved.zooms[0])).toBe("fixed");
    expect(layout(saved, path, 8, 2000, 1000, 1920, 960, null, ev.clicks).src.x).toBe(0);
  });

  it.each(["source", "9:16"] as const)("keeps a fast sweep and its click on screen in %s", (shape) => {
    const moves: ScreenEvents["moves"] = Array.from({ length: 300 }, (_, i) => {
      const k = Math.max(0, Math.min(1, (i - 174) / 6));
      return [i / 60, 0.05 + 0.9 * Math.sin(k * Math.PI / 2) ** 2, 0.5];
    });
    const ev: ScreenEvents = { ...one, moves, clicks: [[1, 0.05, 0.5], [3, 0.95, 0.5]], releases: [[1.1, 0.05, 0.5], [3.15, 0.95, 0.5]] };
    const path = pointerPath(ev);
    const look = { ...defaultLook(ev, 6), shape, fill: shape === "9:16" };
    const out = outputSize(shape, 1920, 1080, 1080);
    for (let frame = 150; frame <= 210; frame++) {
      const t = frame / 60;
      const point = smoothPointer(path, t, look.smooth, ev.clicks, ev.releases)!;
      const crop = layout(look, path, t, 1920, 1080, out.width, out.height, null, ev.clicks, point).src;
      expect(point.x * 1920).toBeGreaterThan(crop.x);
      expect(point.x * 1920).toBeLessThan(crop.x + crop.w);
      expect(point.x).toBeLessThanOrEqual(0.950001);
      if (frame === 180) expect(point.x).toBeCloseTo(0.95, 5);
    }
  });

  it("pans before a distant click in a sparse log, and can change the zoom transition time", () => {
    const ev: ScreenEvents = { ...one, clicks: [[2, 0.1, 0.4], [5, 0.9, 0.4]] };
    const look = { ...defaultLook(ev, 10), zoomFit: "inside" as const };
    const path = pointerPath(ev);
    const view = (t: number, zoomDuration = 1) => layout({ ...look, zoomDuration }, path, t, 2000, 1000, 1920, 960, null, ev.clicks).src;
    expect(view(1.8, 0.25).w).toBeLessThan(view(1.8).w);
    expect(view(4.8).x).toBeGreaterThan(view(4).x);
    expect(view(5).x + view(5).w).toBeGreaterThan(1800);
    expect(trackingOf(normalizeLook({ follow: true }, ev, 10))).toBe("clicks");
    expect(trackingOf(normalizeLook({ follow: false }, ev, 10))).toBe("fixed");
  });

  it("keeps the pointer visible on a stationary press and eases back after the button comes up", () => {
    const at = (t: number) => pointerPress(t, [[3, 0.5, 0.5]], [[7, 0.5, 0.5]]);
    expect(at(1).scale).toBe(1);
    expect(at(3).idle).toBe(0);
    expect(at(3.03).scale).toBeGreaterThan(at(3.1).scale);
    expect(at(6.5)).toEqual({ scale: 0.85, idle: 0 });
    expect(at(7.1).scale).toBeGreaterThan(at(7).scale);
    expect(at(8)).toEqual({ scale: 1, idle: 1 });
  });

  it("in click mode holds a zoomed view still while the presses land in it and moves on for one that would not", () => {
    // the pointer wanders all over between the presses
    const wander: [number, number, number][] = Array.from({ length: 400 }, (_, i) => [i / 20, 0.5 + 0.45 * Math.sin(i / 7), 0.5 + 0.45 * Math.cos(i / 11)]);
    const ev: ScreenEvents = { v: 1, width: 2000, height: 1000, moves: wander, clicks: [[2, 0.2, 0.3], [4, 0.3, 0.2], [6, 0.25, 0.35], [10, 0.8, 0.7], [11, 0.75, 0.8], [13, 0.85, 0.75]] };
    const look = { ...defaultLook(ev, 30), zooms: autoZooms(ev, 30), follow: true, zoomFit: "inside" as const };
    expect(look.zooms).toHaveLength(1);
    const view = (t: number) => layout(look, pointerPath(ev), t, 2000, 1000, 1920, 960, null, ev.clicks).src;
    // the three presses top left are one view: nothing moves between them, wherever the pointer goes
    expect(view(5)).toEqual(view(2.5));
    expect(view(8.9)).toEqual(view(2.5));
    // for the press bottom right it sets off 0.8 s before it and is there, aimed at the middle of that run, when it lands
    expect(view(9.3).x).toBeGreaterThan(view(8.9).x);
    expect(view(10).x + view(10).w / 2).toBeGreaterThan(0.73 * 2000);
    expect(view(10.2)).toEqual(view(14));
    expect(view(14).x + view(14).w / 2).toBeCloseTo(0.75 * 2000); // 0.8, in a view a half wide: as far right as it goes
    // every press is well inside the view when it lands
    for (const [t, x, y] of ev.clicks) {
      const v = view(t);
      expect(x * 2000).toBeGreaterThan(v.x + v.w * 0.05);
      expect(x * 2000).toBeLessThan(v.x + v.w * 0.95);
      expect(y * 1000).toBeGreaterThan(v.y + v.h * 0.05);
      expect(y * 1000).toBeLessThan(v.y + v.h * 0.95);
    }
    // a move cut short by the next one carries on without a jump: presses in opposite corners half a second apart
    const quick: ScreenEvents = { ...ev, moves: [], clicks: [[2, 0.2, 0.2], [2.5, 0.8, 0.8], [3, 0.2, 0.2], [3.5, 0.8, 0.8]] };
    const hurried = { ...defaultLook(quick, 30), zooms: autoZooms(quick, 30), follow: true, zoomFit: "inside" as const };
    let was = drawnAt(hurried, quick, 1, 0.5, 0.5);
    const speeds = [0];
    for (let t = 1 + 1 / 120; t < 8; t += 1 / 120) {
      const now = drawnAt(hurried, quick, t, 0.5, 0.5);
      speeds.push(Math.hypot(now.x - was.x, now.y - was.y) * 120);
      was = now;
    }
    expect(Math.max(...speeds.slice(1).map((v, i) => Math.abs(v - speeds[i])))).toBeLessThan(Math.max(...speeds) / 5);
    // and each of those presses is in the view when it lands, though the view had under half a second to get there
    for (const [t, x] of quick.clicks) {
      const v = layout(hurried, pointerPath(quick), t, 2000, 1000, 1920, 960, null, quick.clicks).src;
      expect(x * 2000).toBeGreaterThan(v.x + v.w * 0.05);
      expect(x * 2000).toBeLessThan(v.x + v.w * 0.95);
    }
    // with the switch off the view stays where the zoom is aimed
    const fixed = { ...look, follow: false };
    expect(layout(fixed, pointerPath(ev), 12, 2000, 1000, 1920, 960, null, ev.clicks).src).toEqual(layout(fixed, pointerPath(ev), 3, 2000, 1000, 1920, 960, null, ev.clicks).src);
  });

  it("draws the smoothed pointer on the press when one lands, and smoothly between", () => {
    // across the picture in 0.3 s, a press on arrival, straight off again
    const moves: [number, number, number][] = [[0, 0.1, 0.5]];
    for (let i = 0; i <= 9; i++) moves.push([1 + i / 30, 0.1 + 0.08 * i, 0.5]);
    for (let i = 1; i <= 9; i++) moves.push([1.3 + i / 30, 0.82 - 0.08 * i, 0.5]);
    const ev: ScreenEvents = { v: 1, width: 2000, height: 1000, moves, clicks: [[1.3, 0.82, 0.5]] };
    const path = pointerPath(ev);
    for (const smooth of [0.15, 0.4, 0.8]) {
      const on = smoothPointer(path, 1.3, smooth, ev.clicks);
      expect(on?.x).toBeCloseTo(0.82, 2);
      expect(smoothPointer(path, 1.3, smooth)?.x).toBeLessThan(0.8); // without the press it is told about, it cuts the corner
      let last = smoothPointer(path, 0.9, smooth, ev.clicks)?.x ?? 0;
      let speed = 0;
      for (let t = 0.9 + 1 / 120; t < 1.8; t += 1 / 120) {
        const x = smoothPointer(path, t, smooth, ev.clicks)?.x ?? 0;
        const next = (x - last) * 120;
        expect(Math.abs(next - speed)).toBeLessThan(1); // of the picture's width a second, per frame: the hand itself turns by 4.8 in one
        speed = next;
        last = x;
      }
    }
    expect(smoothPointer(path, 1.1, 0)).toEqual(pointerAt(path, 1.1)); // 0 = as logged
  });

  it("sizes output frames", () => {
    expect(outputSize("9:16", 3840, 2160, 1080)).toEqual({ width: 1080, height: 1920 });
    expect(outputSize("source", 3024, 1964, 1080)).toEqual({ width: 1662, height: 1080 });
    expect(outputSize("16:9", 0, 0, 2160)).toEqual({ width: 3840, height: 2160 });
    expect(outputSize("9:16", 3840, 2160, 720)).toEqual({ width: 720, height: 1280 });
  });

  it("can shrink or hide the camera bubble with the zoom and returns it to the same corner", () => {
    const look = defaultLook(one, 6);
    const cam = { ...defaultCamera(), zoomSize: 0.5 };
    const at = (t: number) => cameraPlace(look, cam, 2000, 1000, 2, t)!.r;
    expect(at(3).w).toBe(120);
    expect(at(3).x + at(3).w).toBe(at(0).x + at(0).w);
    expect(at(1.6).w).toBeGreaterThan(at(3).w);
    expect(at(1.6).w).toBeLessThan(at(0).w);
    expect(at(5)).toEqual(at(0));
    expect(cameraPlace(look, { ...cam, zoomSize: 0 }, 2000, 1000, 2, 3)).toBeNull();
  });

  it("places the camera bubble in each corner with a 4% margin", () => {
    const cam = { ...defaultCamera(), size: 0.24 };
    const d = 0.24 * 1080;
    const m = 0.04 * 1080;
    expect(bubbleRect({ ...cam, corner: "tl" }, 1920, 1080)).toEqual({ x: m, y: m, w: d, h: d });
    expect(bubbleRect({ ...cam, corner: "tr" }, 1920, 1080)).toEqual({ x: 1920 - m - d, y: m, w: d, h: d });
    expect(bubbleRect({ ...cam, corner: "bl" }, 1920, 1080)).toEqual({ x: m, y: 1080 - m - d, w: d, h: d });
    expect(bubbleRect({ ...cam, corner: "br" }, 1920, 1080)).toEqual({ x: 1920 - m - d, y: 1080 - m - d, w: d, h: d });
  });

  it("puts a narrow window right beside the camera, the pair centred, the camera as tall as the window", () => {
    const { screen, camera } = sideRects(1920, 1080, 54, { split: 0.38 }, 1);
    expect(screen.w).toBeCloseTo(1080 - 108);
    expect(camera.x - (screen.x + screen.w)).toBeCloseTo(54);
    expect(screen.x - 0).toBeCloseTo(1920 - (camera.x + camera.w));
    expect(camera.h).toBeCloseTo(screen.h);
    // a wider camera takes more of the width
    expect(sideRects(1920, 1080, 54, { split: 0.5 }, 1).camera.w).toBeGreaterThan(camera.w);
    // closer, and the camera on the left
    const near = sideRects(1920, 1080, 54, { gap: 0.01, left: true }, 1);
    expect(near.screen.x - (near.camera.x + near.camera.w)).toBeCloseTo(10.8);
    expect(near.camera.x).toBeLessThan(near.screen.x);
  });

  it("follows the face: still for small moves, a smooth move with no overshoot for a big one", () => {
    expect(faceFollower(null)).toBeNull();
    expect(faceFollower({ v: 1, samples: [] })).toBeNull();
    // five looks a second: the face wobbles by 3% for 4 s, then is 40% further right from then on
    const samples: [number, number, number, number][] = [];
    for (let t = 0; t <= 10; t += 0.2) samples.push([t, t < 4 ? 0.3 + (Math.round(t * 5) % 2) * 0.03 : 0.7, 0.4, 0.2]);
    const aim = faceFollower({ v: 1, samples })!;
    // the wobble moves nothing
    expect(aim(1).x).toBeCloseTo(aim(2.2).x, 6);
    // the face sits a little above the middle
    expect(aim(1).y).toBeCloseTo(0.43, 6);
    // the move eases in and out around the jump, starts before it, and never passes the face
    const xs = Array.from({ length: 101 }, (_, i) => aim(i * 0.1).x);
    for (let i = 1; i < xs.length; i++) expect(xs[i]).toBeGreaterThanOrEqual(xs[i - 1] - 1e-9);
    expect(Math.max(...xs)).toBeLessThanOrEqual(0.7 + 1e-9);
    expect(aim(3.5).x).toBeGreaterThan(aim(1).x + 0.01);
    expect(aim(4).x).toBeCloseTo(0.5, 1);
    expect(aim(8).x).toBeCloseTo(0.7, 3);
  });

  it("splits the frame edge to edge: the screen whole at full height, the camera the rest, nothing around them", () => {
    const look = { ...defaultLook(events, 30), shape: "16:9" as const, padding: 0.08, radius: 0.03, fill: false };
    const cam = { ...defaultCamera(), layout: "split" as const };
    expect(cameraPlace(look, cam, 1920, 1080, 1)).toEqual({ r: { x: 1080, y: 0, w: 840, h: 1080 }, radius: 0 });
    const s = splitLook(look, cam, 1920, 1080, 1);
    expect(layout(s.look, [], 0, 1000, 1000, 1920, 1080, s.cam).box).toEqual({ x: 0, y: 0, w: 1080, h: 1080 });
    // the camera on the left, and Beside as it was
    expect(cameraPlace(look, { ...cam, left: true }, 1920, 1080, 1)?.r).toEqual({ x: 0, y: 0, w: 840, h: 1080 });
    expect(splitLook(look, { ...cam, layout: "side" }, 1920, 1080, 1).look).toBe(look);
  });

  it("draws a drag exactly as the hand went, and the cursor the recording showed", () => {
    // a selection: pressed at 1 s, dragged in a zigzag to 2 s, let go; smoothing would cut the corners
    const path: [number, number, number][] = [];
    for (let t = 0; t <= 3; t += 1 / 30) path.push([t, t < 1 ? 0.2 : t > 2 ? 0.6 : 0.2 + (t - 1) * 0.4, t > 1 && t < 2 ? 0.5 + (Math.round(t * 10) % 2) * 0.05 : 0.5]);
    const presses: [number, number, number][] = [[1, 0.2, 0.5]];
    const releases: [number, number, number][] = [[2, 0.6, 0.5]];
    expect(drags(presses, releases)).toEqual([[1, 2]]);
    expect(drags(presses, [])).toEqual([]);
    for (const t of [1.25, 1.5, 1.75]) {
      const exact = pointerAt(path, t)!;
      const drawn = smoothPointer(path, t, 0.4, presses, releases)!;
      expect(Math.abs(drawn.x - exact.x)).toBeLessThan(0.002);
      expect(Math.abs(drawn.y - exact.y)).toBeLessThan(0.002);
    }
    // without the release it is told about, the zigzag is smoothed away
    expect(Math.abs(smoothPointer(path, 1.5, 0.4, presses)!.y - pointerAt(path, 1.5)!.y)).toBeGreaterThan(0.01);
    const cursors = { cursors: [[28, 40, 5, 5], [23, 22, 12, 11]] as [number, number, number, number][], cursorAt: [[0, 0], [1.2, 1], [2.5, 0]] as [number, number][] };
    expect([0.5, 1.2, 2, 3].map((t) => cursorAt(cursors, t))).toEqual([0, 1, 1, 0]);
    expect(cursorAt({}, 1)).toBeNull();
  });

  it("cuts the camera where it is aimed, inside the picture, mirrored as seen", () => {
    const tall = { x: 0, y: 0, w: 500, h: 1000 };
    const cam = { ...defaultCamera(), x: 0 };
    expect(cameraCut(1920, 1080, tall, cam, false).sx).toBe(0);
    expect(cameraCut(1920, 1080, tall, cam, true).sx).toBeCloseTo(1920 - 540);
    const close = cameraCut(1920, 1080, tall, { ...cam, x: 0.5, zoom: 2 }, false);
    expect(close.sw).toBeCloseTo(270);
    expect(close.sx).toBeCloseTo(960 - 135);
  });

  it("draws no camera when the layout is hidden", () => {
    const calls: unknown[][] = [];
    const ctx = fakeContext(1920, 1080, calls);
    const screen = { screen: true };
    const look = { ...defaultLook(events, 30), camera: { ...defaultCamera(), layout: "hidden" as const } };
    drawFrame(ctx, screen as unknown as CanvasImageSource, 3840, 2160, 1, look, pointerPath(events), events.clicks, { image: { cam: true } as unknown as CanvasImageSource, width: 640, height: 480 });
    const drawn = calls.filter((c) => c[0] === "drawImage").map((c) => c[1]);
    expect(drawn).toEqual([screen]);
  });

  it("paints nothing behind the window with no background, and a saved look keeps that kind", () => {
    const filled = (background: string) => {
      const calls: unknown[][] = [];
      const look = { ...defaultLook(events, 30), background };
      drawFrame(fakeContext(1920, 1080, calls), {} as CanvasImageSource, 3840, 2160, 1, look, pointerPath(events), events.clicks);
      return calls.filter((c) => c[0] === "fillRect");
    };
    expect(filled("violet")).toEqual([["fillRect", 0, 0, 1920, 1080]]);
    expect(filled("none")).toEqual([]);
    expect(normalizeLook({ background: "none" }, events, 30).background).toBe("none");
    // where no see-through video can be made it is the first gradient again; any other look is left as it is
    expect(opaqueLook({ ...defaultLook(events, 30), background: "none" }).background).toBe("violet");
    const sky = { ...defaultLook(events, 30), background: "sky" };
    expect(opaqueLook(sky)).toBe(sky);
  });

  it("packs a see-through frame's colours and matte: stacked when wide, side by side when tall", () => {
    // the same cases as the Mac app's AlphaVideoTests, which takes the halves apart again
    const cases: [number, number, "stacked" | "beside", number, number][] = [
      [1920, 1080, "stacked", 1920, 2160],
      [1080, 1920, "beside", 2160, 1920],
      [1080, 1080, "stacked", 1080, 2160],
      [1080, 1124, "beside", 2160, 1124],
      [1080, 1350, "beside", 2160, 1350],
      [2160, 1080, "stacked", 2160, 2160],
      [1080, 2160, "beside", 2160, 2160],
    ];
    for (const [w, h, layout, pw, ph] of cases) expect(alphaPacking(w, h)).toEqual({ layout, width: pw, height: ph });
    // the name says which, for the app: two of the cases above pack to the same 2160×2160
    expect(alphaFileName("Demo (transparent)", 1920, 1080)).toBe("Demo (transparent).stacked.ctalpha.mp4");
    expect(alphaFileName("Demo (transparent)", 1080, 1920)).toBe("Demo (transparent).beside.ctalpha.mp4");
  });

  it("finds a window's black corners and edge line, and nothing in a display", () => {
    const w = 3664;
    const h = 2262;
    // a window as macOS records it: corners of radius 29 black with a soft (grey) edge, the last column black
    const R = 29;
    const window = (x: number, y: number) => {
      if (x === w - 1) return 0;
      const cx = Math.min(Math.max(x + 0.5, R), w - 1 - R);
      const cy = Math.min(Math.max(y + 0.5, R), h - R);
      return 250 * Math.min(1, Math.max(0, R + 0.5 - Math.hypot(x + 0.5 - cx, y + 0.5 - cy)));
    };
    const dead = deadEdges(window, w, h)!;
    expect(dead.inset).toEqual([1, 1, 2, 1]);
    expect(dead.radius).toBeLessThanOrEqual(R + 6);
    // nothing dark is left inside what is drawn, the curve's grey pixels included (they made a dark line round each corner)
    const [l, t, r, b] = dead.inset;
    const drawn = (x: number, y: number) => {
      const qx = Math.max(l + dead.radius - (x + 0.5), x + 0.5 - (w - r - dead.radius), 0);
      const qy = Math.max(t + dead.radius - (y + 0.5), y + 0.5 - (h - b - dead.radius), 0);
      const out = Math.max(Math.hypot(qx, qy) - dead.radius, l - (x + 0.5), x + 0.5 - (w - r), t - (y + 0.5), y + 0.5 - (h - b));
      return out < 0.5;
    };
    for (const [ox, oy] of [[0, 0], [w - 45, 0], [0, h - 45], [w - 45, h - 45]])
      for (let y = oy; y < oy + 45; y++) for (let x = ox; x < ox + 45; x++) if (drawn(x, y)) expect(window(x, y)).toBeGreaterThan(200);
    // a display: bright corners, or dark everywhere near them
    expect(deadEdges(() => 250, w, h)).toBeNull();
    expect(deadEdges(() => 0, w, h)).toBeNull();
    // one dark corner alone (a dark app in it) is not a window's
    expect(deadEdges((x, y) => (x < 10 && y < 10 ? 0 : 250), w, h)).toBeNull();
    // four square black corners (not circular arcs) are rejected
    expect(deadEdges((x, y) => ((x < 12 || x >= w - 12) && (y < 12 || y >= h - 12) ? 0 : 250), w, h)).toBeNull();
    // letterbox (top/bottom black bars) and pillarbox (left/right black bars) are rejected
    expect(deadEdges((_x, y) => (y < 40 || y >= h - 40 ? 0 : 250), w, h)).toBeNull();
    expect(deadEdges((x, _y) => (x < 40 || x >= w - 40 ? 0 : 250), w, h)).toBeNull();
    // dark-bordered wallpaper (thin dark border all around, bright center) is rejected
    expect(deadEdges((x, y) => (x < 8 || x >= w - 8 || y < 8 || y >= h - 8 ? 10 : 250), w, h)).toBeNull();
    // tiny frames are ignored
    expect(deadEdges(() => 0, 12, 12)).toBeNull();
  });

  it("draws a window's dead corners see-through", () => {
    const calls: unknown[][] = [];
    const look: ScreenLook = { ...defaultLook(events, 30), zooms: [], padding: 0, radius: 0, shadow: false };
    const dead = { inset: [0, 0, 1, 0] as [number, number, number, number], radius: 20 };
    drawFrame(fakeContext(1000, 500, calls), {} as CanvasImageSource, 2000, 1000, 0, look, [], [], null, { pointer: { events: { dead } } });
    // the window's own (square) clip, then the recording's live part, round (2000 → 1000: half size)
    const rounds = calls.filter((c) => c[0] === "roundRect");
    expect(rounds.slice(0, 2)).toEqual([
      ["roundRect", 0, 0, 1000, 500, 0],
      ["roundRect", 0, 0, 999.5, 500, 10],
    ]);
    // square corners: the dead corners take the colour just inside each, from the frame itself
    const ctx = fakeContext(1000, 500, []);
    const own: unknown[] = [];
    ctx.drawImage = ((image: unknown) => void own.push(image)) as typeof ctx.drawImage;
    drawFrame(ctx, {} as CanvasImageSource, 2000, 1000, 0, look, [], [], null, { pointer: { events: { dead } } });
    expect(own.filter((image) => image === ctx.canvas)).toHaveLength(4);
    // rounded on purpose: the background shows there, nothing is painted
    const round = fakeContext(1000, 500, []);
    const roundOwn: unknown[] = [];
    round.drawImage = ((image: unknown) => void roundOwn.push(image)) as typeof round.drawImage;
    drawFrame(round, {} as CanvasImageSource, 2000, 1000, 0, { ...look, radius: 0.02 }, [], [], null, { pointer: { events: { dead } } });
    expect(roundOwn.filter((image) => image === round.canvas)).toHaveLength(0);
  });
});

/** A canvas context that records drawImage calls and ignores everything else. */
function fakeContext(width: number, height: number, calls: unknown[][]): CanvasRenderingContext2D {
  const noop = (...args: unknown[]) => {
    calls.push(args);
    return grad;
  };
  const grad = { addColorStop: () => {} };
  const target: Record<string, unknown> = { canvas: { width, height } };
  return new Proxy(target, {
    get(t, key: string) {
      if (key in t) return t[key];
      if (key === "drawImage") return (...args: unknown[]) => calls.push(["drawImage", args[0]]);
      return (...args: unknown[]) => noop(key, ...args);
    },
    set(t, key: string, value) {
      t[key] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}
