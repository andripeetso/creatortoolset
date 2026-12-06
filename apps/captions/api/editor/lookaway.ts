import { readFileSync } from "node:fs";
import path from "node:path";
import type { Timeline } from "../../contracts/editor";
import type { EditPolicy } from "../../contracts/editor-policy";
import { env } from "../lib/env";
import { LOOKAWAY_KIND } from "../../contracts/devices";
import { libraryDb } from "../library/db";
import { heldBy } from "../library/jobs";
import { writeJsonAtomic } from "../library/media/run";
import { readDraft } from "./store";

/**
 * Where the speaker's eyes leave the lens (reading notes, looking off): the stretches B-roll must cover, edge to edge
 * (broll.ts coverAways). Only applies to talking-head takes where a face is actually present in at least
 * `MIN_FACE_PRESENCE` (60%) of samples and the active `EditPolicy` enables `lookawayCover`. Non-talking-head clips
 * (POV, walking vlogs, screen demos, B-roll, off-axis interviews) return no look-aways so missing-face frames are
 * never misclassified as looking away.
 */

/** A sample: head turn and tilt in degrees, and the eyes' place across the eye (0 one corner, 1 the other); null = no face. */
export type GazeSample = [yaw: number, pitch: number, iris: number] | null;

/** One take's samples: `step` source frames apart, from frame 0, at the take's `fps`. */
export interface Gaze {
  fps: number;
  step: number;
  samples: GazeSample[];
}

export const YAW = 12;
export const PITCH = 8;
export const IRIS = 0.15;
/** Minimum share of samples containing a detected face before a take is treated as talking-head for look-away detection. */
export const MIN_FACE_PRESENCE = 0.6;
/** Absolute head-pose bounds for trusting a take's own median as straight-ahead (Vision 0° = camera axis, 0.5 = centered iris). */
const STRAIGHT: [number, number, number] = [0, 0, 0.5];
const ABS_YAW = 25;
const ABS_PITCH = 20;
export const MIN_SAMPLES = 4;
/** The most samples one take may send (four a second for three hours). */
export const MAX_SAMPLES = 4 * 3 * 3600;

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** Share of samples with a detected face (0..1); 0 for empty sample lists. */
export function facePresenceRatio(samples: GazeSample[]): number {
  if (!samples.length) return 0;
  let seen = 0;
  for (const s of samples) if (s) seen++;
  return seen / samples.length;
}

/** The take's straight-ahead pose: the median turn, tilt and eye place over its samples with a face, or null for none. */
export function baseline(samples: GazeSample[]): [number, number, number] | null {
  const rows = samples.filter((s): s is [number, number, number] => !!s);
  return rows.length ? [median(rows.map((r) => r[0])), median(rows.map((r) => r[1])), median(rows.map((r) => r[2]))] : null;
}

const isStraight = (b: [number, number, number]): boolean =>
  Math.abs(b[0]) < ABS_YAW && Math.abs(b[1]) < ABS_PITCH && Math.abs(b[2] - STRAIGHT[2]) < IRIS;

/**
 * Whether a sample looks away from the pose. Tilt counts either way: which way a face finder signs it varies.
 * Missing-face samples (`null`) are only treated as looking away when `opts.treatMissingAsAway !== false` (i.e., on a
 * verified talking-head take).
 * shortcut: the retired engine counted only a head going down (reading); count one direction once the Mac's sign is checked on a real shoot.
 */
export const away = (s: GazeSample, base: [number, number, number], opts?: { treatMissingAsAway?: boolean }): boolean => {
  if (!s) return opts?.treatMissingAsAway !== false;
  return Math.abs(s[0] - base[0]) >= YAW || Math.abs(s[1] - base[1]) >= PITCH || Math.abs(s[2] - base[2]) >= IRIS;
};

/**
 * The take's look-aways, [a, b) in its own frames: runs of MIN_SAMPLES away samples or more, each ending just past its last.
 * Returns `[]` immediately when:
 * - `policy?.lookawayCover === false` (interviews, POV vlogs, podcasts, screen demos, etc.),
 * - `g.samples` is empty, or
 * - fewer than `MIN_FACE_PRESENCE` (60%) of samples contain a detected face (non-talking-head shot).
 * When a talking-head take's own median is clearly turned or pitched away from the lens (e.g. reading off a phone for
 * most or all of the take), compares against Vision's straight-ahead `[0, 0, 0.5]`.
 */
export function stretches(g: Gaze, policy?: Pick<EditPolicy, "lookawayCover">): [number, number][] {
  if (policy?.lookawayCover === false) return [];
  if (!g.samples.length) return [];
  if (facePresenceRatio(g.samples) < MIN_FACE_PRESENCE) return [];
  const own = baseline(g.samples);
  if (!own) return [];
  const base = isStraight(own) ? own : STRAIGHT;
  const out: [number, number][] = [];
  let run = -1;
  const close = (k: number) => {
    if (run >= 0 && k - run >= MIN_SAMPLES) out.push([run * g.step, (k - 1) * g.step + 1]);
    run = -1;
  };
  g.samples.forEach((s, k) => (away(s, base) ? run < 0 && (run = k) : close(k)));
  close(g.samples.length);
  return out;
}

/** The parts of `spans` outside every one of `holes` ([a, b) frames). */
export function subtract(spans: [number, number][], holes: [number, number][]): [number, number][] {
  let out = spans;
  for (const [c, d] of holes) out = out.flatMap(([a, b]): [number, number][] => (d <= a || c >= b ? [[a, b]] : [...(a < c ? [[a, c] as [number, number]] : []), ...(d < b ? [[d, b] as [number, number]] : [])]));
  return out.filter(([a, b]) => b > a);
}

/** Where the cut's speaker track (V1) shows a look-away, [a, b) in timeline frames, from each take's stretches. */
export function onScreen(tl: Timeline, aways: Record<string, [number, number][]>, policy?: Pick<EditPolicy, "lookawayCover">): [number, number][] {
  if (policy?.lookawayCover === false) return [];
  const out: [number, number][] = [];
  for (const i of tl.tracks.V1.items) {
    const sfps = tl.sources[i.src]?.fps || tl.fps;
    const k = tl.fps / (sfps * (i.speed ?? 1)); // timeline frames per source frame
    const lo = i.in;
    const hi = i.in + i.len / k;
    for (const [a, b] of aways[i.src] ?? []) {
      const x = Math.max(a, lo);
      const y = Math.min(b, hi);
      if (y > x) out.push([i.rec + Math.round((x - lo) * k), i.rec + Math.round((y - lo) * k)]);
    }
  }
  return out.sort((p, q) => p[0] - q[0]);
}

export const gazeFile = (versionId: string) => path.join(env.dataDir, "editor", "cache", `${versionId}.gaze.json`);

/** A take's kept samples, or null when it was never measured. */
export function readGaze(versionId: string): Gaze | null {
  try {
    return JSON.parse(readFileSync(gazeFile(versionId), "utf8")) as Gaze;
  } catch {
    return null;
  }
}

/** The samples a computer sent for one take, checked, or null when they are not samples. */
export function parseGaze(b: unknown): Gaze | null {
  const o = b as Partial<Gaze> | null;
  const ok = (n: unknown) => typeof n === "number" && Number.isFinite(n);
  if (!o || !ok(o.fps) || o.fps! <= 0 || o.fps! > 240 || !Number.isInteger(o.step) || o.step! < 1 || o.step! > 240) return null;
  if (!Array.isArray(o.samples) || o.samples.length > MAX_SAMPLES) return null;
  if (!o.samples.every((s) => s === null || (Array.isArray(s) && s.length === 3 && s.every(ok)))) return null;
  return { fps: o.fps!, step: o.step!, samples: o.samples };
}

export const saveGaze = (versionId: string, g: Gaze) => writeJsonAtomic(gazeFile(versionId), g);

/** The camera takes a version's cut shows on its speaker track that were never measured: what its `lookaway` step reads. */
export function gazeWanted(tl: Timeline, policy?: Pick<EditPolicy, "lookawayCover">): string[] {
  if (policy?.lookawayCover === false) return [];
  return [...new Set(tl.tracks.V1.items.map((i) => i.src))].filter((id) => !!tl.sources[id]?.w && !tl.sources[id]?.file && !readGaze(id));
}

/**
 * POST …/editor/job/:id/gaze/:version: one take's samples from the device that holds the version's `lookaway` step, for
 * a take that step reads. Returns why not, or null when they are kept.
 */
export async function gazeFromDevice(device: string, job: number, version: string, body: unknown): Promise<string | null> {
  const row = heldBy(libraryDb(), job, device);
  if (!row || row.kind !== LOOKAWAY_KIND || !row.version_id) return "Not found";
  const cut = row.version_id.indexOf(":");
  const d = readDraft(row.version_id.slice(0, cut), row.version_id.slice(cut + 1));
  if (!d || !d.timeline.tracks.V1.items.some((i) => i.src === version)) return "Not found";
  const g = parseGaze(body);
  if (!g) return "Send { fps, step, samples: [[yaw, pitch, iris] or null, …] }";
  await saveGaze(version, g);
  return null;
}
