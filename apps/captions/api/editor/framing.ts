import type { Focus } from "../../contracts/edit-plan";
import type { Item, Timeline, TimelineSource } from "../../contracts/editor";
import type { FramingMode } from "../../contracts/editor-policy";
import { pathAt } from "../../contracts/edit-timeline";

export { pathAt };

/**
 * Framing & punch-ins:
 * - Applies policy.framingMode ("fill" | "fit" | "blur_bg" | "letterbox") consistently across V1 and V2..V9.
 * - In "fill" mode, mixed-aspect clips always get fillZoom so V1 never flashes black bars or jumps aspect ratio.
 * - In "fit" / "blur_bg" / "letterbox" modes, full frame is preserved without center-cropping readable UI.
 * - Punch-ins (only when enabled) alternate scale (1.0 ↔ punch) while holding the speaker's eye line steady.
 * - 2D region focus ({ x, y, zoom }) and vertical pan support portrait-in-landscape and screen-demo zoom-to-region.
 */

/** A normalized 2D region target (x, y in [0, 1] of source, zoom >= 1 relative to fitted size). */
export interface RegionFocus {
  x: number;
  y: number;
  zoom: number;
}

/** The most a source may be punched in: 2.0 from 4K (a short side of 2160 px), else 1.5. */
export const maxPunch = (src: Pick<TimelineSource, "w" | "h">) => (Math.min(src.w, src.h) >= 2160 ? 2 : 1.5);

/** The source's size inside a W×H frame at zoom 1: scaled to fit, the whole picture showing. */
export function fitted(src: Pick<TimelineSource, "w" | "h">, W: number, H: number): { w: number; h: number } {
  if (!src.w || !src.h) return { w: W, h: H };
  const s = Math.min(W / src.w, H / src.h);
  return { w: src.w * s, h: src.h * s };
}

/**
 * How far (timeline px) the picture may move up or down at `zoom`: while it is taller than the frame, until an edge
 * would show; while it is shorter (a wide shot in a tall frame), until it would leave the frame.
 */
export const tiltLimit = (fittedH: number, H: number, zoom: number) => Math.abs(zoom * fittedH - H) / 2;

/** How far (timeline px) the picture may move left or right at `zoom` without exposing an edge (or leaving the frame). */
export const panLimit = (fittedW: number, W: number, zoom: number) => Math.abs(zoom * fittedW - W) / 2;

/**
 * The tilt (timeline px, positive = the picture moves up) that keeps an eye line at `eyeline` (a fraction of the
 * source's height from the top) at the same screen height at `zoom`, clamped by tiltLimit.
 */
export function tiltFor(src: Pick<TimelineSource, "w" | "h">, W: number, H: number, zoom: number, eyeline: number): number {
  const { h } = fitted(src, W, H);
  const above = (0.5 - eyeline) * h; // the eye line's height above the centre at zoom 1
  const t = -(zoom - 1) * above; // zooming moves it to zoom × above; move the picture back by the difference
  const lim = tiltLimit(h, H, zoom);
  return Math.round(Math.max(-lim, Math.min(lim, t)) * 100) / 100;
}

/**
 * Consistent base framing for any clip (V1 or V2..V9) under `mode`:
 * - "fill": fills the W×H canvas (fillZoom when aspect differs, omitted when aspect matches).
 * - "fit" / "blur_bg" / "letterbox": preserves full frame without center-cropping (zoom stays 1).
 */
export function frameForMode(
  src: Pick<TimelineSource, "w" | "h">,
  W: number,
  H: number,
  mode: FramingMode = "fill",
): Pick<Item, "zoom" | "frame"> {
  if (!src.w || !src.h || !W || !H) return {};
  if (mode === "fit") return { frame: "fit" };
  if (mode === "blur_bg") return { frame: "blur" };
  if (mode === "letterbox") return { frame: "letterbox" };
  const z = fillZoom(src, W, H);
  return z > 1.001 ? { zoom: Math.ceil(z * 1e4) / 1e4 } : {};
}

/**
 * Framing for the n-th speaker shot under `mode`:
 * - Applies `mode` consistently ("fill" computes fillZoom so mixed-aspect V1 clips never flash black bars).
 * - When `punch > 1` and `n` is odd, applies punch-in zoom while keeping `eyeline` steady.
 */
export function framingOf(
  n: number,
  src: TimelineSource,
  W: number,
  H: number,
  punch: number,
  eyeline: number,
  mode: FramingMode = "fill",
): Pick<Item, "zoom" | "tilt" | "frame"> {
  if (!src.w || !src.h || !W || !H) return {};
  if (mode !== "fill") {
    const base = frameForMode(src, W, H, mode);
    if (n % 2 === 0 || punch <= 1) return base;
    const zoom = Math.min(punch, maxPunch(src));
    if (zoom <= 1) return base;
    const tilt = tiltFor(src, W, H, zoom, eyeline);
    return { ...base, zoom, ...(tilt ? { tilt } : {}) };
  }
  const baseZ = fillZoom(src, W, H);
  const coverZ = baseZ > 1.001 ? Math.ceil(baseZ * 1e4) / 1e4 : 1;
  const punchFactor = n % 2 === 1 && punch > 1 ? Math.min(punch, maxPunch(src)) : 1;
  const zoom = coverZ > 1 ? Math.round(coverZ * punchFactor * 1e4) / 1e4 : punchFactor;
  if (zoom <= 1) return {};
  const tilt = tiltFor(src, W, H, zoom, eyeline);
  return tilt ? { zoom, tilt } : { zoom };
}

/**
 * 2D region focus (`{ x, y, zoom }`) as item transform (`zoom`, `pan`, `tilt`):
 * centers source point `(x, y)` inside the W×H frame at `zoom`, clamped so no empty edge shows
 * when the scaled picture covers that axis (and stays centered on any axis shorter than the frame).
 */
export function regionFraming(
  src: Pick<TimelineSource, "w" | "h">,
  W: number,
  H: number,
  region: RegionFocus,
): Pick<Item, "zoom" | "pan" | "tilt"> {
  if (!src.w || !src.h || !W || !H) return {};
  const zoom = Math.round(Math.max(1, region.zoom) * 1e4) / 1e4;
  const rx = Math.min(1, Math.max(0, region.x));
  const ry = Math.min(1, Math.max(0, region.y));
  const f = fitted(src, W, H);
  const sw = f.w * zoom;
  const sh = f.h * zoom;
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const panLim = sw > W ? (sw - W) / 2 : 0;
  const tiltLim = sh > H ? (sh - H) / 2 : 0;
  const pan = panLim > 0 ? r2(Math.max(-panLim, Math.min(panLim, (0.5 - rx) * sw))) : 0;
  const tilt = tiltLim > 0 ? r2(Math.max(-tiltLim, Math.min(tiltLim, (ry - 0.5) * sh))) : 0;
  return {
    ...(zoom > 1.0005 ? { zoom } : {}),
    ...(pan ? { pan } : {}),
    ...(tilt ? { tilt } : {}),
  };
}

/** Normalized crop-window `Focus` ({ x, y } in [0, 1]) placing `region` at the center as closely as the edges allow. */
export function focusForRegion(src: Pick<TimelineSource, "w" | "h">, W: number, H: number, region: RegionFocus): Focus {
  const zoom = Math.max(1, region.zoom);
  const rx = Math.min(1, Math.max(0, region.x));
  const ry = Math.min(1, Math.max(0, region.y));
  return {
    x: centreOn(rx, windowOf(src, W, H, zoom)),
    y: centreOn(ry, windowHeightOf(src, W, H, zoom)),
  };
}

/*
 * Reframing: a frame of another shape (9:16, 1:1, 4:5, or 16:9) cut from the picture, filled (fillZoom), its window
 * following the subject the way an editor moves it: held still while the subject stays near its middle (DEAD), moved
 * once it has been off for HOLD seconds, eased over a time that grows with the distance; cut at once to a new speaker
 * or a new shot (a jump). Horizontal paths move x (Focus.x: 0 = left, 1 = right); vertical paths move y (0 = top, 1 =
 * bottom) for portrait-in-landscape framing.
 */

/** A crop window's x (Focus.x) from `t` seconds; eased to the next key; two keys at one time are a cut. */
export interface PathKey {
  t: number;
  x: number;
}

/** A vertical crop window's y (Focus.y: 0 = top, 1 = bottom) from `t` seconds; eased to the next key. */
export interface VerticalPathKey {
  t: number;
  y: number;
}

/** How far the subject's middle may stray from the window's middle before it moves, as a share of the window's width. */
export const DEAD = 0.15;
/** How long the subject is off the middle before the window moves to it (s). */
export const HOLD = 0.5;

/** The shortest turn the window cuts to (s): a shorter one (a "yes", a laugh) stays on the one talking before. */
export const MIN_SHOT = 1.2;

/** The zoom that fills the W×H frame with the source (no bars). */
export function fillZoom(src: Pick<TimelineSource, "w" | "h">, W: number, H: number): number {
  const f = fitted(src, W, H);
  return Math.max(W / f.w, H / f.h);
}

/** The window's width as a share of the picture's at `zoom` (1 = it shows the whole width). */
export const windowOf = (src: Pick<TimelineSource, "w" | "h">, W: number, H: number, zoom: number) => Math.min(1, W / (fitted(src, W, H).w * zoom));

/** The window's height as a share of the picture's at `zoom` (1 = it shows the whole height). */
export const windowHeightOf = (src: Pick<TimelineSource, "w" | "h">, W: number, H: number, zoom: number) => Math.min(1, H / (fitted(src, W, H).h * zoom));


const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const r3 = (x: number) => Math.round(x * 1e3) / 1e3;

/** The window's x (Focus.x) that puts `c` (a share of the picture's width) in its middle, as near as the edges let it. */
export const centreOn = (c: number, win: number) => (win >= 0.999 ? 0.5 : r4(Math.min(1, Math.max(0, (c - win / 2) / (1 - win)))));

/** A subject clicked in Review (WindowCrop.subject) as Timeline.reframe's `picked` key. */
export const pickKey = (s: { t: number; x: number; y: number }) => `${s.t.toFixed(2)}:${s.x.toFixed(3)}:${s.y.toFixed(3)}`;

/**
 * The window's path over the subject's middle `c` (a share of the picture's width) sampled in time; `jump` marks a
 * sample where the subject is someone else (a new speaker, a new shot): the window cuts there when it has to move.
 * `win`: the window's width as a share of the picture's.
 */
export function followPath(targets: { t: number; c: number; jump?: boolean }[], win: number): PathKey[] {
  if (!targets.length || win >= 0.999) return [];
  const lo = win / 2;
  const hi = 1 - win / 2;
  const inside = (c: number) => Math.min(hi, Math.max(lo, c));
  const focus = (c: number) => centreOn(c, win);
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1]!;
  const t0 = targets[0]!.t;
  let cur = inside(median(targets.filter((s) => s.t <= t0 + HOLD && (s.t === t0 || !s.jump)).map((s) => s.c)));
  const keys: PathKey[] = [{ t: r3(t0), x: focus(cur) }];
  let off: number | null = null; // since when the subject has been off the middle
  let busy = -Infinity; // the end of a move under way
  let lastCut: { t: number; at: number } | null = null;
  for (let i = 0; i < targets.length; i++) {
    const s = targets[i]!;
    if (s.t < busy) continue;
    const c = inside(s.c);
    const far = Math.abs(c - cur) > DEAD * win;
    if (s.jump) {
      off = null;
      if (far) {
        // where the new subject stays, not where it was caught mid-move
        const next = inside(median(targets.slice(i).filter((x) => x.t <= s.t + HOLD).map((x) => x.c)));
        // a cut right after a cut (a shot change, then the turn that starts in it) is one cut, to where it ends up
        if (lastCut && s.t - lastCut.t < MIN_SHOT) keys[lastCut.at]!.x = focus(next);
        else {
          keys.push({ t: r3(s.t), x: focus(cur) }, { t: r3(s.t), x: focus(next) });
          lastCut = { t: s.t, at: keys.length - 1 };
        }
        cur = next;
      }
      continue;
    }
    if (!far) {
      off = null;
      continue;
    }
    off ??= s.t;
    if (s.t - off < HOLD) continue;
    const next = inside(median(targets.filter((x) => x.t >= off! && x.t <= s.t).map((x) => x.c)));
    const dur = Math.min(1.5, Math.max(0.5, 0.4 + (1.5 * Math.abs(next - cur)) / win));
    keys.push({ t: r3(s.t), x: focus(cur) }, { t: r3(s.t + dur), x: focus(next) });
    cur = next;
    busy = s.t + dur;
    off = null;
  }
  // a hold needs only its first key: drop a key between two of the same x
  return keys.filter((k, i) => !(i > 0 && i < keys.length - 1 && keys[i - 1]!.x === k.x && keys[i + 1]!.x === k.x && keys[i - 1]!.t !== k.t));
}

/**
 * `base` (a source's path; none: the middle) with `part` cut in from `s` to `e` seconds: a cut to it at `s` and back at
 * `e`. A subject clicked in one camera shot is followed there and nowhere else (subject.ts followPicked).
 */
export function splicePath(base: PathKey[], part: PathKey[], s: number, e: number): PathKey[] {
  const at = (keys: PathKey[], t: number) => r4(pathAt(keys, t));
  return [
    ...base.filter((k) => k.t < s),
    { t: r3(s), x: at(base, s) },
    { t: r3(s), x: at(part, s) },
    ...part.filter((k) => k.t > s && k.t < e),
    { t: r3(e), x: at(part, e) },
    { t: r3(e), x: at(base, e) },
    ...base.filter((k) => k.t > e),
  ];
}

/** The part of a source's path an item shows: from `inS` for `lenS` seconds, timed from the item's start. */
export function pathIn(keys: PathKey[], inS: number, lenS: number): PathKey[] {
  if (!keys.length) return [];
  const out: PathKey[] = [{ t: 0, x: r4(pathAt(keys, inS)) }];
  for (const k of keys) if (k.t > inS && k.t < inS + lenS) out.push({ t: r3(k.t - inS), x: k.x });
  const end = r4(pathAt(keys, inS + lenS));
  if (out.some((k) => k.x !== out[0]!.x) || end !== out[0]!.x) out.push({ t: r3(lenS), x: end });
  return out;
}

/**
 * Who to keep in the window at each looked-at frame: the face of the speaker whose turn it is (the last turn before,
 * between turns; the first, before any; a turn shorter than MIN_SHOT is not cut to); two or more speakers who fit in
 * the window together are framed together, so a conversation side by side holds still. With the speaker not in the picture (a cut to the other camera, someone
 * off screen talking), the biggest face. `jump` where the face kept changes.
 */
export function speakerTargets(
  frames: { t: number; faces: { x: number; w: number; id: number }[] }[],
  turns: { s: number; e: number; speaker: number }[],
  tracks: Record<number, number[]>,
  win: number,
): { t: number; c: number; jump?: boolean }[] {
  const talkers = new Set(Object.values(tracks).flat());
  const held = turns.filter((x) => x.e - x.s >= MIN_SHOT);
  if (!held.length && turns.length) held.push(turns.reduce((a, b) => (b.e - b.s > a.e - a.s ? b : a)));
  const out: { t: number; c: number; jump?: boolean }[] = [];
  let was: string | null = null;
  // where and when the kept face (or the faces framed together) was last found
  let last = { t: -9, c: 0 };
  for (const fr of frames) {
    if (!fr.faces.length) continue;
    const turn = [...held].reverse().find((x) => x.s <= fr.t + 1e-6) ?? held[0];
    const mine = new Set(turn?.speaker ? tracks[turn.speaker] : []);
    const together = fr.faces.filter((f) => talkers.has(f.id));
    const left = Math.min(...together.map((f) => f.x));
    const right = Math.max(...together.map((f) => f.x + f.w));
    let pick: { key: string; c: number };
    let missed = false;
    if (together.length > 1 && right - left <= 0.85 * win) pick = { key: together.map((f) => f.id).sort().join("+"), c: (left + right) / 2 };
    else {
      const f = fr.faces.find((x) => mine.has(x.id));
      // a face missed for a moment is held where it was (alone, or framed with another), not swapped for another one
      const prev = was ? was.split("+").map(Number) : [];
      const pairDrop = prev.length > 1 && prev.some((id) => !fr.faces.some((x) => x.id === id));
      missed = (!f || pairDrop) && !!was && prev.some((id) => mine.has(id)) && fr.t - last.t <= 1;
      const g = f ?? [...fr.faces].sort((a, b) => b.w - a.w)[0]!;
      pick = missed ? { key: was!, c: last.c } : { key: String(g.id), c: g.x + g.w / 2 };
    }
    if (!missed) last = { t: fr.t, c: pick.c };
    out.push({ t: fr.t, c: pick.c, ...(was !== null && pick.key !== was ? { jump: true } : {}) });
    was = pick.key;
  }
  return out;
}

/**
 * The window following one person alone (`ids`: their face's tracks, speakers.ts Speakers.tracks): their face wherever
 * it is seen, held where it was last seen while it is not, a cut where it is found on a new track (a new shot).
 */
export function speakerPath(frames: { t: number; faces: { x: number; w: number; id: number }[] }[], ids: number[], win: number): PathKey[] {
  const mine = new Set(ids);
  const out: { t: number; c: number; jump?: boolean }[] = [];
  let was: number | null = null;
  for (const fr of frames) {
    const f = fr.faces.find((x) => mine.has(x.id));
    if (!f) continue;
    out.push({ t: fr.t, c: f.x + f.w / 2, ...(was !== null && f.id !== was ? { jump: true } : {}) });
    was = f.id;
  }
  return followPath(out, win);
}

/**
 * Exact linear-time O(N) greedy line simplification within `eps` vertical error: maintains the feasible slope
 * wedge `[loSlope, hiSlope]` from the current anchor across all intermediate points, equivalent to checking
 * every intermediate point against the chord from anchor to `j` in O(1) per frame.
 */
function simplifyLinear<T>(all: readonly T[], valueOf: (item: T) => number, eps = 0.5): T[] {
  if (all.length <= 2) return [...all];
  const out: T[] = [all[0]!];
  let anchorIdx = 0;
  let anchorVal = valueOf(all[0]!);
  let loSlope = -Infinity;
  let hiSlope = Infinity;
  for (let i = 1; i < all.length; i++) {
    if (i + 1 < all.length) {
      const di = i - anchorIdx;
      const vi = valueOf(all[i]!);
      const lo = (vi - eps - anchorVal) / di;
      const hi = (vi + eps - anchorVal) / di;
      if (lo > loSlope) loSlope = lo;
      if (hi < hiSlope) hiSlope = hi;
      if (loSlope <= hiSlope + 1e-12) {
        const slope = (valueOf(all[i + 1]!) - anchorVal) / (i + 1 - anchorIdx);
        if (slope >= loSlope - 1e-12 && slope <= hiSlope + 1e-12) continue;
      }
    }
    out.push(all[i]!);
    anchorIdx = i;
    anchorVal = valueOf(all[i]!);
    loSlope = -Infinity;
    hiSlope = Infinity;
  }
  return out;
}

/**
 * A reframed shot's window as the picture's offset (timeline px, + = right; the render's `pan`) at frames from its
 * first, for an editor that eases linearly from key to key (otio.ts, fcpxml.ts): its path sampled each frame, the keys
 * that a straight line between their neighbours already gives (within half a pixel) left out. A cut is two keys a
 * frame apart. One key for a window held still; none for one held in the middle.
 */
export function panKeys(item: Pick<Item, "path" | "len" | "zoom" | "speed">, src: Pick<TimelineSource, "w" | "h">, W: number, H: number, fps: number): { f: number; pan: number }[] {
  const room = fitted(src, W, H).w * (item.zoom ?? 1) - W;
  if (!item.path?.length || room <= 0) return [];
  const speed = typeof item.speed === "number" && Number.isFinite(item.speed) && item.speed > 0 ? item.speed : 1;
  const all = Array.from({ length: Math.max(1, item.len) }, (_, f) => ({ f, pan: Math.round(room * (0.5 - pathAt(item.path!, (f / fps) * speed)) * 100) / 100 }));
  if (all.every((k) => k.pan === 0)) return [];
  if (all.every((k) => k.pan === all[0]!.pan)) return [all[0]!];
  return simplifyLinear(all, (k) => k.pan, 0.5);
}

/**
 * Vertical follow path for portrait-in-landscape framing: `c` is the subject's vertical middle (0 = top, 1 = bottom)
 * and `winH` is the window's height as a share of the picture's (`windowHeightOf`).
 */
export function verticalFollowPath(targets: { t: number; c: number; jump?: boolean }[], winH: number): VerticalPathKey[] {
  return followPath(targets, winH).map(({ t, x }) => ({ t, y: x }));
}

/**
 * Vertical equivalent of `panKeys`: converts a vertical follow path (`VerticalPathKey[]`) into timeline-px `tilt`
 * keyframes (+ = picture moves up, revealing lower y) for portrait-in-landscape shots.
 */
export function tiltKeys(
  keys: VerticalPathKey[],
  item: Pick<Item, "len" | "zoom" | "speed">,
  src: Pick<TimelineSource, "w" | "h">,
  W: number,
  H: number,
  fps: number,
): { f: number; tilt: number }[] {
  const room = fitted(src, W, H).h * (item.zoom ?? 1) - H;
  if (!keys.length || room <= 0) return [];
  const asPath: PathKey[] = keys.map(({ t, y }) => ({ t, x: y }));
  const speed = typeof item.speed === "number" && Number.isFinite(item.speed) && item.speed > 0 ? item.speed : 1;
  const all = Array.from({ length: Math.max(1, item.len) }, (_, f) => ({
    f,
    tilt: Math.round(room * (pathAt(asPath, (f / fps) * speed) - 0.5) * 100) / 100,
  }));
  if (all.every((k) => k.tilt === 0)) return [];
  if (all.every((k) => k.tilt === all[0]!.tilt)) return [all[0]!];
  return simplifyLinear(all, (k) => k.tilt, 0.5);
}

/**
 * A cut reframed to its own frame under `mode` (default `"fill"`):
 * - In `"fill"` mode: every speaker shot (V1) of a source with a picture fills the frame (`fillZoom`), its window
 *   following `follow[src].keys` horizontally and `follow[src].yKeys` vertically (portrait-in-landscape).
 * - In `"fit" | "blur_bg" | "letterbox"` modes: preserves the full frame without center-cropping.
 * Speaker turns (`turns`, source seconds) always map onto timeline frames.
 */
export function reframeTimeline(
  tl: Timeline,
  follow: Record<string, { keys: PathKey[]; yKeys?: VerticalPathKey[]; turns?: { s: number; e: number; speaker: number }[]; speakers?: Record<number, PathKey[]> }>,
  mode: FramingMode = "fill",
): Timeline {
  const speakers: NonNullable<Timeline["speakers"]> = [];
  const items = tl.tracks.V1.items.map((it) => {
    const src = tl.sources[it.src];
    if (!src?.w) return it;
    const inS = it.in / src.fps;
    const spd = typeof it.speed === "number" && Number.isFinite(it.speed) && it.speed > 0 ? it.speed : 1;
    const lenS = (it.len / tl.fps) * spd;
    const f = follow[it.src];
    for (const t of f?.turns ?? []) {
      const [s, e] = [Math.max(t.s, inS), Math.min(t.e, inS + lenS)];
      if (e > s) speakers.push({ rec: it.rec + Math.round(((s - inS) / spd) * tl.fps), len: Math.max(1, Math.round(((e - s) / spd) * tl.fps)), speaker: t.speaker });
    }
    const { tilt: _tilt, focus: _focus, path: _path, zoom: _zoom, frame: _frame, ...rest } = it;
    if (mode !== "fill") {
      return { ...rest, ...frameForMode(src, tl.width, tl.height, mode) };
    }
    const zoom = Math.round(fillZoom(src, tl.width, tl.height) * 1e4) / 1e4;
    const path = f ? pathIn(f.keys, inS, lenS) : [];
    let tilt: number | undefined;
    if (f?.yKeys?.length) {
      const roomH = fitted(src, tl.width, tl.height).h * zoom - tl.height;
      if (roomH > 0) {
        const yPath: PathKey[] = f.yKeys.map(({ t, y }) => ({ t, x: y }));
        const yMid = pathAt(yPath, inS + lenS / 2);
        const tVal = Math.round(roomH * (yMid - 0.5) * 100) / 100;
        if (tVal) tilt = tVal;
      }
    }
    return { ...rest, zoom, ...(path.length ? { path } : {}), ...(tilt !== undefined ? { tilt } : {}) };
  });
  // turns that run on across a cut are one stretch on the timeline
  const joined = speakers.sort((a, b) => a.rec - b.rec).reduce<typeof speakers>((out, x) => {
    const last = out.at(-1);
    if (last && last.speaker === x.speaker && x.rec <= last.rec + last.len + 1) last.len = Math.max(last.len, x.rec + x.len - last.rec);
    else out.push({ ...x });
    return out;
  }, []);
  // each source's paths, so Review can follow someone else or go back to who talks (edits.ts)
  const reframe =
    mode === "fill"
      ? Object.fromEntries(Object.entries(follow).filter(([, f]) => f.keys.length).map(([k, f]) => [k, { auto: f.keys, speakers: f.speakers ?? {} }]))
      : {};
  return {
    ...tl,
    tracks: { ...tl.tracks, V1: { ...tl.tracks.V1, items } },
    ...(joined.length ? { speakers: joined } : {}),
    ...(Object.keys(reframe).length ? { reframe } : {}),
  };
}
