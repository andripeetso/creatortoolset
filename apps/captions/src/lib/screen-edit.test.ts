import { describe, expect, it } from "vitest";
import {
  defaultLook,
  layout,
  normalizeLook,
  outputSize,
  pointerPath,
  reframe,
  type ScreenEvents,
  type ScreenLook,
} from "./screen-recording";
import { cameraFor, pauses, quietTyping, sentences, styleOf, timing, typingParts } from "./screen-edit";
import { clearCorner, endingPoint, focusAt, stabilizePath } from "./screen-motion";
import { inputLabel } from "./screen-overlays";
import { guideSteps } from "./screen-guide";
import { visibleKeys } from "./screen-keys";
import { polishVoice } from "./screen-sound";
import { dragZoom } from "./screen-timeline";
const at = (t: number, x: number, y = 0.5): ScreenEvents["moves"][number] => [t, x, y];
const empty: ScreenEvents = { v: 1, width: 1920, height: 1080, moves: [], clicks: [] };
const keys = Array.from({ length: 8 }, (_, i) => ({ t: 2 + i * 0.2, typing: true, label: "A" }));

function frame(ev: ScreenEvents, look: ScreenLook, time: number) {
  const out = outputSize(look.shape, 1920, 1080, 1080);
  return layout(look, pointerPath(ev), time, 1920, 1080, out.width, out.height, null, ev.clicks).src;
}
describe("automatic camera", () => {
  it.each(["source", "9:16"] as const)("holds the button during a passing mouse detour in %s", (shape) => {
    const ev: ScreenEvents = {
      ...empty,
      clicks: [at(1.5, 0.24), at(4, 0.24)],
      releases: [at(1.55, 0.24), at(4.05, 0.24)],
      moves: [at(0, 0.24), at(2.3, 0.24), at(2.6, 0.81), at(2.85, 0.81), at(3.15, 0.24), at(6, 0.24)],
    };
    const look = { ...defaultLook(ev, 8), shape, fill: shape !== "source" };
    const mid = frame(ev, look, 2.75);
    expect(mid.x).toBeCloseTo(frame(ev, look, 2).x, 2);
    expect(mid.x).toBeLessThan(1920 * 0.24);
    expect(mid.x + mid.w).toBeGreaterThan(1920 * 0.24);
  });
  it.each(["auto", true] as const)("has arrived when the second distant click lands (%s)", (follow) => {
    const ev = {
      ...empty,
      clicks: [at(2, 0.12), at(2.4, 0.88)],
      releases: [at(2.05, 0.12), at(2.45, 0.88)],
      moves: [at(0, 0.12), at(2.37, 0.88)],
    };
    for (const shape of ["source", "9:16"] as const)
      for (const [t, x] of ev.clicks) {
        const crop = frame(ev, { ...defaultLook(ev, 8), follow, shape, fill: shape !== "source" }, t);
        expect(x * 1920).toBeGreaterThan(crop.x);
        expect(x * 1920).toBeLessThan(crop.x + crop.w);
      }
  });
  it("keeps the drag zoom through a release right before Stop", () => {
    const ev = {
      ...empty,
      clicks: [at(1, 0.1)],
      releases: [at(7, 0.9)],
      moves: Array.from({ length: 361 }, (_, i) => at(1 + i / 60, 0.1 + i / 450)),
    };
    const look = normalizeLook(defaultLook(ev, 7.3), ev, 7.3);
    expect(look.zooms[0].end).toBe(7.3);
    expect(frame(ev, look, 7).w).toBeCloseTo(frame(ev, look, 3).w);
    expect(frame(ev, look, 7).x).toBeGreaterThan(frame(ev, look, 3).x);
  });
  it("splits spaced tasks and removes a deleted click without destroying manual work", () => {
    const ev = { ...empty, clicks: Array.from({ length: 10 }, (_, i) => at(1 + 3 * i, 0.28)) };
    const look = defaultLook(ev, 30);
    expect(look.zooms.length).toBeGreaterThan(1);
    const manual = { start: 20, end: 23, scale: 3, x: 0.2, y: 0.2 };
    const next = reframe({ ...look, zooms: [...look.zooms, manual] }, { cuts: [{ start: 0, end: 3 }] }, ev, 30);
    expect(next.zooms).toContain(manual);
    expect(next.zooms[0].start).toBeGreaterThanOrEqual(3);
    expect(next.zooms.filter((z) => z.start < 23 && z.end > 20)).toHaveLength(1);
    expect(
      reframe(
        defaultLook({ ...empty, clicks: [at(2.2, 0.88)] }, 5),
        { cuts: [{ start: 2, end: 3 }] },
        { ...empty, clicks: [at(2.2, 0.88)] },
        5,
      ).zooms,
    ).toEqual([]);
  });
  it("changes portrait depth and frames a wider action more loosely", () => {
    const ev = { ...empty, clicks: [at(2, 0.1), at(3, 0.8)] };
    expect(defaultLook(ev, 7).zooms[0].scale).toBeLessThan(2);
    const single = { ...empty, clicks: [at(2, 0.1)] };
    expect(reframe(defaultLook(single, 7), { shape: "9:16", fill: true }, single, 7).zooms[0].scale).toBeLessThan(2);
  });
  it("interpolates keyframes, keeping their relative position when moved", () => {
    const z = { start: 1, end: 5, x: 0.2, y: 0.4, scale: 2, points: [{ t: 3, x: 0.8, y: 0.6, scale: 3 }] };
    expect(focusAt(z, 2)).toEqual({ t: 2, x: 0.5, y: 0.5, scale: 2.5 });
    expect(dragZoom([z], 0, "body", 1, 8)[0].points?.[0].t).toBe(4);
  });
  it("clears the camera corner for a click, then returns", () => {
    const r = { x: 800, y: 400, w: 120, h: 120 },
      hits = [at(1, 860, 450)];
    expect(clearCorner(r, 1, hits, 960).rect.x).toBe(40);
    expect(clearCorner(r, 3, hits, 960).rect.x).toBe(800);
    const look = {
      ...defaultLook(empty, 5),
      scenes: [
        { t: 2, camera: { layout: "hidden" as const, size: 0.3, corner: "br" as const, shape: "circle" as const, mirror: false } },
      ],
    };
    expect(cameraFor(look, 1)).toBeUndefined();
    expect(cameraFor(look, 2)?.layout).toBe("hidden");
  });
  it("suppresses shake but keeps a real click and a real final gesture", () => {
    const path = [at(0, 0.5), at(0.1, 0.5001), at(0.2, 0.5002)];
    expect(stabilizePath(path, [path[2]], [], 1920, 1080).map((p) => p[1])).toEqual([0.5, 0.5, 0.5002]);
    const look = { ...defaultLook(empty, 5), ending: "loop" as const };
    expect(endingPoint(4.99, look, path, [], [])?.k).toBe(1);
    expect(endingPoint(4.99, look, path, [at(4.8, 0.2)], [])).toBeNull();
  });
});
describe("screen editing", () => {
  it("uses the same clock for cuts, speed changes and guide timestamps", () => {
    const map = timing(
      [
        { start: 1, end: 4 },
        { start: 6, end: 10 },
      ],
      [{ start: 3, end: 8, rate: 2 }],
    );
    expect(map.duration).toBe(5.5);
    expect([1, 3, 4, 5, 6, 8, 10].map(map.outAt)).toEqual([0, 2, 2.5, 2.5, 2.5, 3.5, 5.5]);
  });
  it("identifies sustained typing and protects narration and clicks from automatic shortening", () => {
    const ev = { ...empty, keys };
    expect(typingParts(keys)).toHaveLength(1);
    expect(quietTyping(ev, [], 3)).toHaveLength(1);
    expect(quietTyping({ ...ev, words: [{ start: 1, end: 3, text: "Here" }] }, [], 3)).toHaveLength(0);
    const wave = [0.32, ...Array(64).fill(0), 0.32];
    expect(pauses(wave, empty)).toHaveLength(1);
    expect(pauses(wave, { ...ev, clicks: [at(1, 0.2)] })).toHaveLength(0);
    expect(pauses(Array(200).fill(0), empty)).toEqual([]);
  });
  it("distinguishes right clicks, double clicks and scroll direction", () => {
    const p = at(2, 0.4);
    expect(inputLabel({ rightClicks: [p] }, [p], 2.2, 0)).toBe("Right click");
    expect(inputLabel({}, [at(1.8, 0.4), p], 2.2, 0)).toBe("Double click");
    expect(inputLabel({ scrolls: [[1, 0.2, 0.2, 0, -4]] }, [], 1.1, 0)).toBe("Scroll ↓");
  });
  it("omits hidden keys, ordinary typing and deleted actions from an illustrated guide", () => {
    const ev = {
      ...empty,
      keys: [...keys, { t: 4, label: "⌘Z", typing: false }, { t: 5, label: "⌘K", typing: false }],
      clicks: [at(1, 0.2), at(6, 0.25)],
    };
    const look = { ...defaultLook(ev, 8), hiddenKeys: [8], cuts: [{ start: 0, end: 2 }] };
    expect(visibleKeys(ev.keys, look, 4.1)).not.toContainEqual(ev.keys[8]);
    expect(guideSteps(ev, look, 8).map((s) => [s.title, s.at])).toEqual([
      ["Press ⌘K", 3],
      ["Click the marked control", 4],
    ]);
    expect(styleOf(look)).not.toHaveProperty("cuts");
    expect(styleOf(look)).not.toHaveProperty("hiddenKeys");
  });
  it("keeps words in their own phrases and limits processed speech", () => {
    const words = [
      { start: 0, end: 0.3, text: "Tap" },
      { start: 0.4, end: 0.6, text: "here." },
      { start: 2, end: 3, text: "Done." },
    ];
    expect(sentences(words).map((p) => p.text)).toEqual(["Tap here.", "Done."]);
    const signal = new Float32Array([0.01, 0.5, 1]);
    const enhanced = polishVoice(signal, true);
    expect(enhanced[1]).toBeGreaterThan(0.5);
    expect(enhanced[2]).toBeLessThan(1);
  });
});
