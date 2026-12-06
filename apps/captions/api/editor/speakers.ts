import { spawn } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { ffmpegCommand } from "../ffmpeg-runtime";
import { env } from "../lib/env";
import type { TimedWord } from "../library/transcribe";
import { ffmpegSlot } from "../library/media/run";
import { faceModel, facesOf, idModel, SFACE, SIZE, YUNET } from "./eyeline";

/**
 * Who talks when in a stretch of footage with several people in it: the faces in it (YuNet, eyeline.ts) looked at
 * LOOK_FPS times a second, each followed from frame to frame, and how much its mouth moves (a small patch under the
 * face's mouth points, set by its eyes so a turned or nodding head moves it along); then, for each run of words in the
 * transcript, the face whose mouth moves most while they are said, or nobody on screen when no mouth moves clearly
 * (someone off camera; a microphone held over the mouth reads the same). Turns change only where the words pause, and only when the next face moves its mouth clearly more
 * (SWITCH): no flicker between two people on a word or a nod. The people are Speaker 1, 2, … in the order they first
 * talk; a name is only ever the person's own (the AI never names anyone). One person keeps one number across camera
 * cuts and faces lost for a while: each track's face is read by a second model (SFace) when it is near, sharp and turned
 * to the camera, and tracks that read alike are one person (samePeople); a face seen only small or in profile keeps a
 * number of its own.
 *
 * Runs where the footage is read: the edit's draft step (engine.ts places it on a computer first). Looked at once per
 * stretch and kept (editor/cache), so a turn found again with other words reads no video.
 */

export const LOOK_FPS = 10;
/**
 * A mouth's movement over the footage's floor that counts as talking (the patch's mean change a frame, in deviations):
 * measured on interviews, people talking 0.3-0.8, listening 0.0-0.2.
 */
export const TALKING = 0.15;
/** What it costs to hand a turn to another face, in score × seconds: about a second of clearly more movement. */
export const SWITCH = 0.3;
/** Words closer than this are one run (a turn changes only between runs). */
export const RUN_GAP = 0.35;
const PATCH_W = 24;
const PATCH_H = 16;
const KEPT_V = 2;
/**
 * Two tracks are one person when their faces are this alike (SFace's cosine; OpenCV gives 0.363 as its line for one
 * person). Set above it: two people taken for one would swap the picture between them, one person kept as two only
 * numbers them twice, as before. Measured on a three-person talk show cut between close-ups and a wide shot: one
 * person's tracks 0.60-0.80, two people's at most 0.45 (both in profile; profiles are not read, frontal()).
 */
export const SAME = 0.55;
/**
 * A face is told apart only with its eyes this far apart, in px of the picture read, and found this surely: a smaller or
 * less sure one (a face across a wide shot, a microphone taken for a face) reads alike for anything.
 */
const MIN_EYES = 28;
const MIN_SURE = 0.8;
/** Each track is told apart from its face this often (s), at most ID_LOOKS times, the looks averaged. */
const ID_EVERY = 2;
const ID_LOOKS = 5;

/** A face in one frame: box as fractions of the picture, and its mouth's movement since the frame before (none: first seen). */
export interface SeenFace {
  x: number;
  y: number;
  w: number;
  h: number;
  /** the track it belongs to: one person while the camera holds */
  id: number;
  /** the person, when an earlier track is theirs too (a camera cut, a face lost for a while): that track's id */
  who?: number;
  mouth?: number;
}

export interface SeenFrame {
  /** seconds in the source */
  t: number;
  faces: SeenFace[];
}

export interface Turn {
  /** seconds in the source */
  s: number;
  e: number;
  /** 1, 2, … in the order they first talk; 0 = nobody on screen (someone off camera) */
  speaker: number;
}

export interface Speakers {
  turns: Turn[];
  /** each speaker's track ids: speaker n's face is a face of one of these */
  tracks: Record<number, number[]>;
}

type Face = { x: number; y: number; w: number; h: number; kps?: number[] };
type Track = { t: number; f: Face; kps?: number[]; patch?: Float32Array };
/** How much of a face's new landmarks a track takes each frame: the rest is where they were, so the patch holds still. */
const STEADY = 0.3;

/**
 * Faces of one frame put on the tracks of the frames before: each to the nearest track's last place within 60 % of its
 * width, seen in the last second. Each track's landmarks are smoothed over its frames (STEADY): the detector's points
 * jitter by a pixel or two, and a patch read where they jitter to changes all over though the mouth did not. The
 * mouth's movement is the mean change of its patch (`read`, at the smoothed points) since its track's frame before,
 * when that was the frame just before. Changes `tracks` in place.
 */
export function follow(
  t: number,
  faces: Face[],
  tracks: Map<number, Track>,
  next: { id: number },
  read?: (kps: number[]) => Float32Array,
): SeenFace[] {
  const out: SeenFace[] = [];
  const free = new Set(tracks.keys());
  const pairs: { d: number; i: number; id: number }[] = [];
  faces.forEach((f, i) => {
    for (const [id, tr] of tracks) {
      if (t - tr.t > 1) continue;
      const d = Math.hypot(f.x + f.w / 2 - tr.f.x - tr.f.w / 2, f.y + f.h / 2 - tr.f.y - tr.f.h / 2);
      if (d < 0.6 * Math.max(f.w, tr.f.w)) pairs.push({ d, i, id });
    }
  });
  const taken = new Map<number, number>();
  for (const p of pairs.sort((a, b) => a.d - b.d)) if (!taken.has(p.i) && free.has(p.id)) (taken.set(p.i, p.id), free.delete(p.id));
  faces.forEach((f, i) => {
    const id = taken.get(i) ?? next.id++;
    const before = tracks.get(id);
    const going = !!before && t - before.t < 1.5 / LOOK_FPS;
    const kps = f.kps && (going && before.kps ? f.kps.map((v, k) => before.kps![k]! + STEADY * (v - before.kps![k]!)) : f.kps);
    const patch = kps && read?.(kps);
    let mouth: number | undefined;
    if (going && patch && before.patch) {
      let d = 0;
      for (let k = 0; k < patch.length; k++) d += Math.abs(patch[k]! - before.patch[k]!);
      mouth = d / patch.length;
    }
    tracks.set(id, { t, f, kps, patch });
    out.push({ x: f.x, y: f.y, w: f.w, h: f.h, id, ...(mouth !== undefined ? { mouth } : {}) });
  });
  return out;
}

const quantile = (xs: number[], q: number) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length * q)] ?? 0;

/** Runs of words with no pause of RUN_GAP in them, as [start, end] seconds. */
export function runsOf(words: Pick<TimedWord, "s" | "e">[]): [number, number][] {
  const runs: [number, number][] = [];
  for (const w of [...words].sort((a, b) => a.s - b.s)) {
    const last = runs.at(-1);
    if (last && w.s - last[1] < RUN_GAP) last[1] = Math.max(last[1], w.e);
    else runs.push([w.s, w.e]);
  }
  return runs;
}

/** A transcript word with optional audio diarization speaker label (e.g. Deepgram `diarize=true` `word.speaker`). */
export type SpeakerWord = Pick<TimedWord, "s" | "e"> & { speaker?: number | string | null };

const hasSpeakerLabel = (w: SpeakerWord): boolean => w.speaker !== undefined && w.speaker !== null && w.speaker !== "";

/**
 * Builds 1-based speaker turns directly from audio diarization labels (`word.speaker`), numbered in the order each
 * speaker first talks. Returns null when no diarization labels are present so callers fall back to visual mouth-diff.
 */
export function diarizedTurns(words: readonly SpeakerWord[]): Turn[] | null {
  if (!words.some(hasSpeakerLabel)) return null;
  const sorted = [...words].sort((a, b) => a.s - b.s);
  const labelToSpeaker = new Map<string, number>();
  const turns: Turn[] = [];
  for (const w of sorted) {
    let speaker = 0;
    if (hasSpeakerLabel(w)) {
      const key = String(w.speaker);
      let id = labelToSpeaker.get(key);
      if (id === undefined) {
        id = labelToSpeaker.size + 1;
        labelToSpeaker.set(key, id);
      }
      speaker = id;
    } else {
      const prev = turns.at(-1);
      if (prev && w.s - prev.e < RUN_GAP) speaker = prev.speaker;
    }
    const last = turns.at(-1);
    if (last && last.speaker === speaker) last.e = Math.max(last.e, w.e);
    else turns.push({ s: w.s, e: w.e, speaker });
  }
  return turns;
}

/**
 * The turns: when audio diarization labels (`word.speaker`) are present on `words`, those turns are used as the primary
 * speaker-switch signal (and matched against any available visual face tracks for reframing). When diarization is
 * absent, falls back to visual mouth movement: per run of words, each track seen through at least half of it scores its
 * mouth's mean movement over the footage's floor (10th percentile); nobody on screen scores TALKING. The cheapest path
 * through the runs (score × seconds, SWITCH per change of face) is who said each; runs of one person in a row are one turn.
 */
export function turnsOf(frames: SeenFrame[], words: readonly SpeakerWord[]): Speakers {
  // one person's tracks as one (SeenFace.who), and the tracks each person has
  const byTrack = new Map<number, { t: number; m: number }[]>();
  const theirs = new Map<number, Set<number>>();
  for (const fr of frames)
    for (const f of fr.faces) {
      const p = f.who ?? f.id;
      (theirs.get(p) ?? theirs.set(p, new Set()).get(p)!).add(f.id);
      if (f.mouth !== undefined) (byTrack.get(p) ?? byTrack.set(p, []).get(p)!).push({ t: fr.t, m: f.mouth });
    }
  // the footage's own floor: how much a still mouth seems to move in it (the detector's jitter, the compression)
  const floor = quantile([...byTrack.values()].flat().map((x) => x.m), 0.1);

  // Primary signal: audio diarization (`word.speaker`), when available.
  const diarized = diarizedTurns(words);
  if (diarized !== null) {
    const tracks: Record<number, number[]> = {};
    if (byTrack.size > 0) {
      // Associate each diarized speaker with the visual person whose mouth moves most during their turns.
      const speakers = [...new Set(diarized.map((t) => t.speaker).filter((sp) => sp > 0))];
      const candidates: { sp: number; person: number; score: number }[] = [];
      for (const sp of speakers) {
        const spTurns = diarized.filter((t) => t.speaker === sp);
        for (const [person, samples] of byTrack) {
          let sum = 0;
          let count = 0;
          for (const turn of spTurns) {
            for (const x of samples) {
              if (x.t >= turn.s && x.t <= turn.e) {
                sum += x.m - floor;
                count++;
              }
            }
          }
          if (count > 0) {
            const mean = sum / count;
            if (mean >= TALKING) candidates.push({ sp, person, score: mean });
          }
        }
      }
      const assignedSp = new Set<number>();
      const assignedPerson = new Set<number>();
      for (const c of candidates.sort((a, b) => b.score - a.score)) {
        if (assignedSp.has(c.sp) || assignedPerson.has(c.person)) continue;
        assignedSp.add(c.sp);
        assignedPerson.add(c.person);
        tracks[c.sp] = [...(theirs.get(c.person) ?? [c.person])].sort((a, b) => a - b);
      }
    }
    return { turns: diarized, tracks };
  }

  const runs = runsOf([...words]);
  // per run: state → score (0 = nobody on screen)
  const scores = runs.map(([s, e]) => {
    const out = new Map<number, number>([[0, TALKING]]);
    const want = Math.max(1, (e - s) * LOOK_FPS * 0.5);
    for (const [id, xs] of byTrack) {
      const inRun = xs.filter((x) => x.t >= s && x.t <= e);
      if (inRun.length >= want) out.set(id, inRun.reduce((n, x) => n + x.m, 0) / inRun.length - floor);
    }
    return out;
  });
  // the cheapest path: cost = -score × seconds, SWITCH per change
  type Step = { cost: number; from: number | null };
  const table: Map<number, Step>[] = [];
  scores.forEach((sc, i) => {
    const dur = Math.max(0.2, runs[i]![1] - runs[i]![0]);
    const row = new Map<number, Step>();
    for (const [k, v] of sc) {
      let best: Step = { cost: -v * dur, from: null };
      if (i > 0)
        for (const [j, p] of table[i - 1]!) {
          const c = p.cost + (j === k ? 0 : SWITCH) - v * dur;
          if (best.from === null || c < best.cost) best = { cost: c, from: j };
        }
      row.set(k, best);
    }
    table.push(row);
  });
  const who: number[] = [];
  let k: number | undefined = [...(table.at(-1) ?? new Map<number, Step>())].sort((a, b) => a[1].cost - b[1].cost)[0]?.[0];
  for (let i = table.length - 1; i >= 0 && k !== undefined; i--) {
    who[i] = k;
    k = table[i]!.get(k)!.from ?? undefined;
  }
  // tracks → Speaker n, in the order they first talk
  const number = new Map<number, number>();
  const turns: Turn[] = [];
  runs.forEach(([s, e], i) => {
    const id = who[i] ?? 0;
    if (id && !number.has(id)) number.set(id, number.size + 1);
    const speaker = id ? number.get(id)! : 0;
    const last = turns.at(-1);
    if (last && last.speaker === speaker) last.e = e;
    else turns.push({ s, e, speaker });
  });
  const tracks: Record<number, number[]> = {};
  for (const [id, n] of number) (tracks[n] ??= []).push(...[...(theirs.get(id) ?? [id])].sort((a, b) => a - b));
  return { turns, tracks };
}

/** Options for mapping distinct speakers onto 2, 3, or more camera angles. */
export interface AngleMapOptions {
  /** Explicit speaker number (1-based) → camera angle id assignments. */
  speakerAngles?: Record<number, string>;
  /** Optional wide/group angle id used for off-camera / speaker 0 moments (kept separate from speaker close-ups when enough angles exist). */
  wideAngle?: string;
}

/** One camera-angle segment produced from speaker turns across 2..N camera angles. */
export interface AngleSwitch {
  s: number;
  e: number;
  speaker: number;
  angle: string;
  angleIndex: number;
}

/**
 * Maps distinct speakers (1, 2, 3, …) cleanly onto 2, 3, or more camera angles instead of hardcoded 2-angle alternation.
 * Explicit `speakerAngles` are honored first; remaining speakers receive distinct unassigned angles (reserving `wideAngle`
 * for speaker 0 / group shots whenever dedicated angles are available).
 */
export function mapSpeakersToAngles(turns: readonly Turn[], angles: readonly string[], opts?: AngleMapOptions): Record<number, string> {
  if (!angles.length) return {};
  const valid = new Set(angles);
  const wide = opts?.wideAngle && valid.has(opts.wideAngle) ? opts.wideAngle : undefined;
  const dedicated = wide && angles.length > 1 ? angles.filter((a) => a !== wide) : [...angles];
  const out: Record<number, string> = {};
  const used = new Set<string>();
  const speakers: number[] = [];
  for (const t of turns) if (t.speaker > 0 && !speakers.includes(t.speaker)) speakers.push(t.speaker);

  // Honor explicit assignments first
  for (const sp of speakers) {
    const explicit = opts?.speakerAngles?.[sp];
    if (explicit && valid.has(explicit)) {
      out[sp] = explicit;
      used.add(explicit);
    }
  }
  // Assign remaining distinct speakers to unused angles first, cycling only if speakers exceed angles
  let cycle = 0;
  for (const sp of speakers) {
    if (out[sp]) continue;
    const free = dedicated.find((a) => !used.has(a)) ?? angles.find((a) => !used.has(a));
    if (free) {
      out[sp] = free;
      used.add(free);
    } else {
      out[sp] = dedicated[cycle % dedicated.length]!;
      cycle++;
    }
  }
  if (wide) out[0] = wide;
  else if (turns.some((t) => t.speaker === 0)) out[0] = angles.find((a) => !used.has(a)) ?? angles[0]!;
  return out;
}

/** Picks the camera angle for `speaker` from `angles` (supporting 3+ angles via `mapping` or modulo over dedicated angles). */
export function angleForSpeaker(speaker: number, angles: readonly string[], mapping?: Record<number, string>, wideAngle?: string): string | null {
  if (!angles.length) return null;
  if (mapping?.[speaker]) return mapping[speaker]!;
  const wide = wideAngle && angles.includes(wideAngle) ? wideAngle : undefined;
  if (speaker <= 0) return wide ?? angles[0]!;
  const dedicated = wide && angles.length > 1 ? angles.filter((a) => a !== wide) : angles;
  return dedicated[(speaker - 1) % dedicated.length]!;
}

/**
 * Converts speaker turns into multi-camera angle switches across 3+ (or any N) angles, merging adjacent turns that
 * resolve to the same angle and optionally absorbing micro-turns shorter than `minHoldS` into the active angle.
 */
export function angleSwitches(
  turns: readonly Turn[],
  angles: readonly string[],
  opts?: AngleMapOptions & { minHoldS?: number },
): AngleSwitch[] {
  if (!turns.length || !angles.length) return [];
  const mapping = mapSpeakersToAngles(turns, angles, opts);
  const minHoldS = opts?.minHoldS ?? 0;
  const out: AngleSwitch[] = [];
  for (const t of turns) {
    let angle = angleForSpeaker(t.speaker, angles, mapping, opts?.wideAngle);
    if (!angle) continue;
    const last = out.at(-1);
    if (last && minHoldS > 0 && t.e - t.s < minHoldS) {
      angle = last.angle;
    }
    if (last && last.angle === angle) {
      last.e = Math.max(last.e, t.e);
    } else {
      out.push({ s: t.s, e: t.e, speaker: t.speaker, angle, angleIndex: angles.indexOf(angle) });
    }
  }
  return out;
}

/**
 * The mouth patch of a face: PATCH_W × PATCH_H grey samples around the mouth's corners, as wide as the eyes are apart
 * and turned with them, normalised (mean 0, deviation 1) so light changes don't read as talking. `px`: BGR, w × h.
 */
export function mouthPatch(px: Uint8Array, w: number, h: number, kps: number[]): Float32Array {
  const [ex, ey] = [kps[2]! - kps[0]!, kps[3]! - kps[1]!];
  const eye = Math.hypot(ex, ey) || 1;
  const [ux, uy] = [ex / eye, ey / eye];
  const [vx, vy] = [-uy, ux];
  const cx = (kps[6]! + kps[8]!) / 2 + vx * 0.1 * eye;
  const cy = (kps[7]! + kps[9]!) / 2 + vy * 0.1 * eye;
  const out = new Float32Array(PATCH_W * PATCH_H);
  const grey = (x: number, y: number) => {
    const [xi, yi] = [Math.min(w - 1, Math.max(0, Math.round(x))), Math.min(h - 1, Math.max(0, Math.round(y)))];
    const o = (yi * w + xi) * 3;
    return 0.114 * px[o]! + 0.587 * px[o + 1]! + 0.299 * px[o + 2]!;
  };
  let sum = 0;
  for (let j = 0; j < PATCH_H; j++)
    for (let i = 0; i < PATCH_W; i++) {
      const a = (i / (PATCH_W - 1) - 0.5) * 1.1 * eye;
      const b = (j / (PATCH_H - 1) - 0.5) * 0.75 * eye;
      sum += out[j * PATCH_W + i] = grey(cx + ux * a + vx * b, cy + uy * a + vy * b);
    }
  const mean = sum / out.length;
  let v = 0;
  for (let k = 0; k < out.length; k++) v += (out[k]! - mean) ** 2;
  const sd = Math.sqrt(v / out.length) || 1;
  for (let k = 0; k < out.length; k++) out[k] = (out[k]! - mean) / sd;
  return out;
}

/** Where a face's five points sit in the 112 × 112 picture SFace reads (its alignment template). */
const TEMPLATE = [38.2946, 51.6963, 73.5318, 51.5014, 56.0252, 71.7366, 41.5493, 92.3655, 70.7299, 92.2041];

/**
 * A face turned, scaled and moved so its five points land on SFace's template (the closest fit that keeps its shape),
 * as SFace's input: 112 × 112, RGB planes, 0..255. `px`: BGR, w × h; `kps`: its points in px.
 */
export function alignFace(px: Uint8Array, w: number, h: number, kps: number[]): Float32Array {
  // the similarity from the template to the face: x_face = a·u − b·v + tx, y_face = b·u + a·v + ty
  let [mu, mv, mx, my] = [0, 0, 0, 0];
  for (let k = 0; k < 5; k++) (mu += TEMPLATE[2 * k]! / 5), (mv += TEMPLATE[2 * k + 1]! / 5), (mx += kps[2 * k]! / 5), (my += kps[2 * k + 1]! / 5);
  let [sa, sb, n] = [0, 0, 0];
  for (let k = 0; k < 5; k++) {
    const [u, v, x, y] = [TEMPLATE[2 * k]! - mu, TEMPLATE[2 * k + 1]! - mv, kps[2 * k]! - mx, kps[2 * k + 1]! - my];
    sa += u * x + v * y;
    sb += u * y - v * x;
    n += u * u + v * v;
  }
  const [a, b] = [sa / n, sb / n];
  const out = new Float32Array(3 * 112 * 112);
  for (let v = 0; v < 112; v++)
    for (let u = 0; u < 112; u++) {
      const x = a * (u - mu) - b * (v - mv) + mx;
      const y = b * (u - mu) + a * (v - mv) + my;
      const [x0, y0] = [Math.floor(x), Math.floor(y)];
      const [fx, fy] = [x - x0, y - y0];
      for (let c = 0; c < 3; c++) {
        const at = (xx: number, yy: number) => (xx < 0 || yy < 0 || xx >= w || yy >= h ? 0 : px[(yy * w + xx) * 3 + c]!);
        const val = (at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) + (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy;
        out[(2 - c) * 112 * 112 + v * 112 + u] = val; // BGR in, RGB planes out
      }
    }
  return out;
}

const unit = (x: Float32Array) => {
  const n = Math.hypot(...x) || 1;
  return x.map((v) => v / n);
};
/** A face turned to the camera: its nose between its eyes, along the line through them (a profile reads alike for anyone). */
export const frontal = (kps: number[]) => {
  const [ex, ey] = [kps[2]! - kps[0]!, kps[3]! - kps[1]!];
  const r = ((kps[4]! - kps[0]!) * ex + (kps[5]! - kps[1]!) * ey) / (ex * ex + ey * ey || 1);
  return r > 0.25 && r < 0.75;
};
const cosine = (a: Float32Array, b: Float32Array) => a.reduce((n, v, i) => n + v * b[i]!, 0);

/**
 * Which tracks are one person: the most alike pair first, joined while they are at least SAME alike, never two that are
 * on screen together (`apart`: "a-b", the smaller id first) and never their people. Answers each track's person: the
 * first track of theirs (the smallest id).
 */
export function samePeople(looks: Map<number, Float32Array>, apart: Set<string>, same = SAME): Map<number, number> {
  const ids = [...looks.keys()].sort((a, b) => a - b);
  const group = new Map(ids.map((id) => [id, [id]]));
  const of = new Map(ids.map((id) => [id, id]));
  const pairs: [number, number, number][] = [];
  for (let i = 0; i < ids.length; i++)
    for (let j = i + 1; j < ids.length; j++) {
      const c = cosine(looks.get(ids[i]!)!, looks.get(ids[j]!)!);
      if (c >= same) pairs.push([c, ids[i]!, ids[j]!]);
    }
  for (const [, x, y] of pairs.sort((p, q) => q[0] - p[0])) {
    const [gx, gy] = [of.get(x)!, of.get(y)!];
    if (gx === gy) continue;
    const [keep, gone] = gx < gy ? [gx, gy] : [gy, gx];
    const [A, B] = [group.get(keep)!, group.get(gone)!];
    if (A.some((p) => B.some((q) => apart.has(p < q ? `${p}-${q}` : `${q}-${p}`)))) continue;
    A.push(...B);
    for (const q of B) of.set(q, keep);
    group.delete(gone);
  }
  return of;
}

/**
 * The faces in `src` from `a` to `b` seconds, LOOK_FPS frames a second: decoded at twice the model's picture (the
 * mouths are read there), halved into its 640 × 640 canvas. `dims`: the picture as shown.
 */
export function watchFaces(src: string, a: number, b: number, dims: { w: number; h: number }, signal?: AbortSignal): Promise<SeenFrame[]> {
  return ffmpegSlot(async () => {
    const model = await faceModel();
    const ort = await import("onnxruntime-node");
    const k = SIZE / Math.max(dims.w, dims.h);
    const [pw, ph] = [Math.max(2, Math.round((dims.w * k) / 2) * 2), Math.max(2, Math.round((dims.h * k) / 2) * 2)];
    const [W, H] = [pw * 2, ph * 2];
    const args = ["-hide_banner", "-loglevel", "error", "-nostdin", "-ss", String(a), "-i", src, "-t", String(Math.max(0.1, b - a)), "-an", "-vf", `fps=${LOOK_FPS},scale=${W}:${H}`, "-f", "rawvideo", "-pix_fmt", "bgr24", "pipe:1"];
    const p = spawn(ffmpegCommand(), args, { signal, stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err = (err + d.toString()).slice(-2000)));
    const done = new Promise<number | null>((res, rej) => (p.on("error", rej), p.on("close", res)));
    const size = W * H * 3;
    const n = SIZE * SIZE;
    const canvas = new Float32Array(n * 3);
    const tracks = new Map<number, Track>();
    const next = { id: 1 };
    const frames: SeenFrame[] = [];
    const px = new Uint8Array(size);
    const looks = new Map<number, { t: number; n: number; sum: Float32Array }>();
    const apart = new Set<string>();
    let ids: Awaited<ReturnType<typeof idModel>> | undefined;
    let have = 0;
    for await (const chunk of p.stdout as AsyncIterable<Buffer>) {
      for (let at = 0; at < chunk.length; ) {
        const take = Math.min(size - have, chunk.length - at);
        px.set(chunk.subarray(at, at + take), have);
        (have += take), (at += take);
        if (have < size) break;
        have = 0;
        canvas.fill(0);
        for (let y = 0; y < ph; y++)
          for (let x = 0; x < pw; x++) {
            const o = (2 * y * W + 2 * x) * 3;
            for (let c = 0; c < 3; c++) canvas[c * n + y * SIZE + x] = (px[o + c]! + px[o + 3 + c]! + px[o + W * 3 + c]! + px[o + W * 3 + 3 + c]!) / 4;
          }
        const found = facesOf(await model.run({ input: new ort.Tensor("float32", canvas, [1, 3, SIZE, SIZE]) }));
        const t = a + frames.length / LOOK_FPS;
        const faces = found.map((f) => ({ x: f.x / pw, y: f.y / ph, w: f.w / pw, h: f.h / ph, kps: f.kps.map((v) => v * 2) }));
        const seen = follow(t, faces, tracks, next, (kps) => mouthPatch(px, W, H, kps));
        frames.push({ t: Math.round(t * 1000) / 1000, faces: seen });
        // who each track is: its face read every ID_EVERY s while it is big enough; tracks on screen together are two people
        for (let i = 0; i < seen.length; i++) {
          for (let j = i + 1; j < seen.length; j++) apart.add(seen[i]!.id < seen[j]!.id ? `${seen[i]!.id}-${seen[j]!.id}` : `${seen[j]!.id}-${seen[i]!.id}`);
          const k = faces[i]!.kps;
          const look = looks.get(seen[i]!.id);
          if (found[i]!.score < MIN_SURE || Math.hypot(k[2]! - k[0]!, k[3]! - k[1]!) < MIN_EYES || !frontal(k) || (look && (look.n >= ID_LOOKS || t - look.t < ID_EVERY))) continue;
          ids ??= await idModel();
          const got = await ids.run({ [ids.inputNames[0]!]: new ort.Tensor("float32", alignFace(px, W, H, k), [1, 3, 112, 112]) });
          const f = unit(got[ids.outputNames[0]!]!.data as Float32Array);
          looks.set(seen[i]!.id, { t, n: (look?.n ?? 0) + 1, sum: look ? look.sum.map((v, d) => v + f[d]!) : f });
        }
      }
    }
    const code = await done;
    if (code !== 0) throw new Error(err.trim() || `ffmpeg exited ${code}`);
    const person = samePeople(new Map([...looks].map(([id, l]) => [id, unit(l.sum)])), apart);
    return frames.map((fr) => ({ ...fr, faces: fr.faces.map((f) => (person.get(f.id) ?? f.id) !== f.id ? { ...f, who: person.get(f.id)! } : f) }));
  });
}

const r3 = (x: number) => Math.round(x * 1000) / 1000;
/** What a kept file was read with: read again when a model changes. */
const models = () => `${YUNET.sha256.slice(0, 16)}+${SFACE.sha256.slice(0, 16)}`;
export const speakersFile = (versionId: string, a: number, b: number) => path.join(env.dataDir, "editor", "cache", `${versionId}.faces${KEPT_V}.${a.toFixed(2)}-${b.toFixed(2)}.json`);

/** The faces of a source's stretch a..b s, from the cache or looked at once and kept. */
export async function facesIn(versionId: string, src: () => Promise<string>, a: number, b: number, dims: { w: number; h: number }, signal?: AbortSignal, watch = watchFaces): Promise<SeenFrame[]> {
  const file = speakersFile(versionId, a, b);
  const kept = JSON.parse(await readFile(file, "utf8").catch(() => "null")) as { v: number; model: string; frames: SeenFrame[] } | null;
  if (kept?.v === KEPT_V && kept.model === models()) return kept.frames;
  const frames = (await watch(await src(), a, b, dims, signal)).map((fr) => ({
    t: fr.t,
    faces: fr.faces.map((f) => ({ x: r3(f.x), y: r3(f.y), w: r3(f.w), h: r3(f.h), id: f.id, ...(f.who ? { who: f.who } : {}), ...(f.mouth !== undefined ? { mouth: r3(f.mouth) } : {}) })),
  }));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.part`, JSON.stringify({ v: KEPT_V, model: models(), frames }));
  await rename(`${file}.part`, file);
  return frames;
}
