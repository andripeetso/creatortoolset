import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { Critique, EditPlan, IndexShot } from "../../contracts/edit-plan";
import { isStillSource, resolveEditPolicy, timelineTrackIds, trackIdsOf, type AnyTrackId, type EditFeedback, type EditPolicy, type Item, type Key, type KeyProp, type Timeline } from "../../contracts/editor";
import { isLimitLine } from "../../contracts/plans";
import { AiProviderError, aiFor } from "../ai-complete";
import { completeVisionWithFallback } from "../ai-vision";
import { parseJsonObject } from "../lib/instagram/vision";
import { MacClaudeError } from "../lib/mac-claude";
import { libraryDb } from "../library/db";
import { whoFor } from "../library/describe";
import { enqueueJob, MAX_ATTEMPTS } from "../library/jobs";
import { clock, COLS, ROWS, RULE } from "../library/look";
import { ffmpeg, ffmpegSlot } from "../library/media/run";
import { ffmpegCommand } from "../ffmpeg-runtime";
import { NeedsKey, wordsOf } from "../library/transcribe";
import { sourcePath } from "../review";
import { ask, onComputer } from "../work/on-computer";
import { AUDIO_QC_THRESHOLDS, analyzeAudioQc, type AudioQcIssue, type AudioQcReport } from "./audio-qc";
import { audioBalanceFindings } from "./audio-view";
import { isSpeechTrack } from "./bed";
import { blackAtEnd, cutsOf, hasPictureToEnd, oddAt, probeFrameSize, TAIL_S, wordSlips, withFound, type Found } from "./checks";
import { Waiting } from "./analyze";
import type { StepContext } from "./engine";
import { knownShots } from "./index";
import { noteLines, sourceSpan, workspaceSetup } from "./plan";
import { fixPlannedCut } from "./plan-fix";
import { fileInReview, previewFile, saidOf } from "./preview";
import { saidUnder } from "./broll";
import { macAway } from "./script";
import { editDir, markDraft, plainWhy, readDraft, readStep, saveDraft, saveStep, type DraftFile, type EditMeta } from "./store";
import { styleBlock } from "./styles";
import { isAnimatedGraphicSource, rhythmReport } from "./rhythm";
import { buildPlanClosedManifest, draftManifestPath, writeClosedManifest } from "./symbolic";
import { soundDue } from "./voice-mix";

/**
 * The look at a planned cut before the person sees it (tasks/flywheel/PLAN.md stage 4). Two frames of every shot, from
 * the rendered preview, on numbered sheets go to the person's own AI with the brief, their notes word for word, the
 * editing style and each shot's line, for a judgement of both shot quality and narrative flow (a shot whose footage is
 * measured as blurry, too dark or shaky fails for that too: withFlaws). When round 1 fails on a planned cut, one silent
 * pre-Review self-fix (plan-fix.ts) updates shots.json with round: 2 and re-queues draft before anything is filed, so
 * only ONE version (v1) is ever filed in Review (never a second unasked draft). A cut is never held back (PLAN.md D7):
 * a look or fix that can't be made (usage limit, no AI connected, footage still being read, or a failure after its last
 * try) files the cut as it is, at once, with one line on its Review version saying why.
 */

const LABEL = "Editor check";
/** Shots on one sheet: two tiles each */
const PER_SHEET = (COLS * ROWS) / 2;
/** Hard upper bound on contact sheets sent in one Vision critique call (<= 4 sheets = <= 32 shots). */
export const MAX_VISION_SHEETS = 4;
/** Maximum shots inspected per Vision critique call (<= 32 shots). */
export const MAX_VISION_SHOTS = MAX_VISION_SHEETS * PER_SHEET;
/** Max coalesced cut windows decoded for flash-frame detection on very long edits. */
const MAX_FLASH_WINDOWS = 120;
/** Bounded parallel ffmpeg seeks for flash-frame windows. */
const FLASH_CONCURRENCY = 4;
/** A failing shot's reason, in characters */
const WHY_MAX = 120;
/** Optional narrative flow note, in characters */
const FLOW_MAX = 200;
/** Optional replacement/adjustment hint per failed shot, in characters */
const WANT_MAX = 120;
/** What a shot's footage is described as, in characters (as the plan reads it) */
const LINE_TEXT = 100;
/** Why a look or a fix could not be made, in characters */
const CANT_MAX = 200;

type ReviewShot = { at: number; dur: number; animated?: boolean; src?: string | EditPlan["shots"][number]["src"] };

// Timeline shots carry a source ID directly. Plan shots wrap it with a source time.
function sameSourceCut(left: ReviewShot | undefined, right: ReviewShot | undefined, fps: number) {
  if (!left || !right || Math.round((left.at + left.dur) * fps) !== Math.round(right.at * fps)) return false;
  const id = ({ src }: ReviewShot) => typeof src === "string" ? src : src && "source" in src ? src.source : undefined;
  return !!id(left) && id(left) === id(right);
}

/**
 * Selects which 0-based shot indices to inspect visually when a long cut exceeds MAX_VISION_SHOTS (32 shots / 4 sheets):
 * preserves opening (first 3), closing (last 3), flagged anomalies (measured flaws, render checks, micro-clips),
 * and evenly stratified checkpoints across the full timeline. Returns all indices unchanged for short cuts.
 */
export function selectCritiqueShots(
  shots: ReviewShot[],
  opts?: { shown?: (IndexShot | undefined)[]; found?: Found[]; fps?: number; policy?: EditPolicy; maxShots?: number },
): number[] {
  const maxShots = Math.max(1, opts?.maxShots ?? MAX_VISION_SHOTS);
  const n = shots.length;
  if (n <= maxShots) return Array.from({ length: n }, (_, k) => k);

  const picked = new Set<number>();
  // 1. Opening & closing shots
  for (let k = 0; k < Math.min(3, n); k++) picked.add(k);
  for (let k = Math.max(0, n - 3); k < n; k++) picked.add(k);

  // 2. Flagged anomalies: measured non-exempt flaws, render check hits, micro-clips below policy minClipS
  const anomalies: number[] = [];
  const anomalySet = new Set<number>();
  const addAnomaly = (k: number) => {
    if (k >= 0 && k < n && !picked.has(k) && !anomalySet.has(k)) {
      anomalySet.add(k);
      anomalies.push(k);
    }
  };
  if (opts?.found?.length && opts.fps) {
    for (const f of opts.found) {
      const t = f.rec / opts.fps;
      const k = Math.max(0, shots.findIndex((s, i) => t < s.at + s.dur || i === n - 1));
      addAnomaly(k);
    }
  }
  const minClipS = opts?.policy?.qaRules.minClipS ?? 0.35;
  for (let k = 0; k < n; k++) {
    const shownFlaws = opts?.shown?.[k]?.flaws?.filter((fl) => !exemptFlaw(fl, opts.policy));
    if (shownFlaws?.length || shots[k]!.dur < minClipS) addAnomaly(k);
  }

  const anomalyBudget = Math.max(0, maxShots - picked.size);
  if (anomalies.length <= anomalyBudget) {
    for (const k of anomalies) picked.add(k);
  } else if (anomalyBudget > 0) {
    for (let i = 0; i < anomalyBudget; i++) {
      const idx = Math.floor((i * (anomalies.length - 1)) / Math.max(1, anomalyBudget - 1));
      picked.add(anomalies[idx]!);
    }
  }

  // A sparse sample can skip both sides of every cut in a sequence of page details.
  // Keep a pair from the longest such run without displacing measured problems.
  if (opts?.policy?.format === "documentary" && opts.fps && picked.size + 2 <= maxShots) {
    let run = 0, longest = 0, middle = 0;
    for (let k = 1; k < n; k++) {
      run = sameSourceCut(shots[k - 1], shots[k], opts.fps) ? run + 1 : 0;
      if (run > longest) {
        longest = run;
        middle = k - Math.floor(run / 2);
      }
    }
    if (longest) {
      picked.add(middle - 1);
      picked.add(middle);
    }
  }

  // 3. Evenly stratify remaining budget across the full timeline
  const remaining = Array.from({ length: n }, (_, k) => k).filter((k) => !picked.has(k));
  const need = maxShots - picked.size;
  if (need > 0 && remaining.length) {
    if (remaining.length <= need) {
      for (const k of remaining) picked.add(k);
    } else {
      for (let i = 0; i < need; i++) {
        const idx = Math.round((i * (remaining.length - 1)) / Math.max(1, need - 1));
        picked.add(remaining[idx]!);
      }
    }
  }

  return [...picked].sort((a, b) => a - b).slice(0, maxShots);
}

/** Two frames of each shot of the cut (frame numbers): a little after it starts and a little before it ends, always increasing. */
export const shotFrames = (plan: { fps: number; shots: { at: number; dur: number }[] }): number[] => sampleShotFrames(plan, 0).frames;

/** Minimum non-card shot duration (seconds) that receives extra interior frames beyond the default start/end pair. */
const DENSE_SHOT_MIN_S = 4.5;
/** Minimum animated card duration (seconds) that receives dense interior frames. */
const DENSE_CARD_MIN_S = 2.0;
/** Reserved interior tiles for animated cards >= 2.0s even when a cut reaches 32 shots (spare === 0). */
const CARD_RESERVED_TILES = 12;
/** Target spacing (seconds) between sampled frames inside a long shot or multi-beat animated card. */
const DENSE_SHOT_STEP_S = 2.0;
/** Per-shot cap when sampling densely so one long clip cannot crowd out sibling shots. */
const DENSE_SHOT_MAX_TILES = 12;

export interface ShotFrameSample {
  /** Strictly increasing 0-based video frame indices across all shots. */
  frames: number[];
  /** Number of extracted frames per shot (aligned with `plan.shots`). */
  counts: number[];
}

/**
 * Dense multi-frame sampling inside `maxTiles` total tiles:
 * - Short non-card shots (<= 4.5 s) keep the classic 2 frames (start + end, or 1 for a 1-frame shot).
 * - Animated cards (>= 2.0 s) and long shots (> 4.5 s) receive evenly-spaced interior frames (~every 2 s,
 *   starting ~0.25 s after onset so blank intros are caught) inside `maxTiles`, reserving up to 12 tiles
 *   for animated cards even when 32 shots fill the base budget.
 */
export function sampleShotFrames(
  plan: { fps: number; shots: ReviewShot[]; compareCuts?: boolean },
  maxTiles = MAX_VISION_SHEETS * COLS * ROWS,
): ShotFrameSample {
  const { fps, shots } = plan;
  if (!shots.length) return { frames: [], counts: [] };

  const baseCounts = shots.map((s) => {
    const a = Math.round(s.at * fps);
    const len = Math.max(1, Math.round((s.at + s.dur) * fps) - a);
    return len === 1 ? 1 : 2;
  });
  const baseTotal = baseCounts.reduce((acc, c) => acc + c, 0);
  const denseEnabled = !Number.isFinite(maxTiles) || maxTiles > 0;
  const finiteBudget = Number.isFinite(maxTiles) ? Math.max(baseTotal, Math.floor(maxTiles)) : Infinity;
  let spare = !denseEnabled ? 0 : Number.isFinite(finiteBudget) ? Math.max(0, finiteBudget - baseTotal) : Infinity;

  const wantedExtra = shots.map((s, i) => {
    if (!denseEnabled || baseCounts[i]! < 2) return 0;
    const minS = s.animated ? DENSE_CARD_MIN_S : DENSE_SHOT_MIN_S;
    if (s.animated ? s.dur < minS : s.dur <= minS) return 0;
    const totalWanted = Math.min(DENSE_SHOT_MAX_TILES, Math.max(3, Math.ceil(s.dur / DENSE_SHOT_STEP_S) + 1));
    return totalWanted - 2;
  });

  // Reserve interior tiles for animated cards >= 2.0s even when shots >= 32 (spare === 0) by trimming middle non-card shots from 2 -> 1.
  const cardWantedExtra = wantedExtra.reduce((acc, e, i) => acc + (shots[i]?.animated ? e : 0), 0);
  const cardReserve = Math.min(CARD_RESERVED_TILES, cardWantedExtra);
  if (denseEnabled && Number.isFinite(spare) && cardReserve > spare) {
    let need = cardReserve - spare;
    // Trim interior non-card multi-frame shots first, preserving opening/closing 3 shots when possible.
    const trimOrder: number[] = [];
    for (let i = 3; i < shots.length - 3; i++) if (!shots[i]?.animated && baseCounts[i]! > 1) trimOrder.push(i);
    for (let i = 0; i < Math.min(3, shots.length); i++) if (!shots[i]?.animated && baseCounts[i]! > 1) trimOrder.push(i);
    for (let i = Math.max(3, shots.length - 3); i < shots.length; i++) if (!shots[i]?.animated && baseCounts[i]! > 1) trimOrder.push(i);
    for (const idx of trimOrder) {
      if (need <= 0) break;
      baseCounts[idx] = 1;
      spare++;
      need--;
    }
  }

  const counts: number[] = [...baseCounts];
  // Allocate spare tiles to animated cards first so they are never starved, then share remaining spare with long non-card shots.
  const allocate = (indices: number[]) => {
    if (!indices.length || spare <= 0) return;
    const totalWant = indices.reduce((acc, i) => acc + wantedExtra[i]!, 0);
    if (!totalWant) return;
    let used = 0;
    for (const i of indices) {
      const want = wantedExtra[i]!;
      const add = !Number.isFinite(spare) || totalWant <= spare ? want : Math.min(want, Math.max(1, Math.floor((want * spare) / totalWant)));
      counts[i] = counts[i]! + add;
      used += add;
    }
    if (Number.isFinite(spare)) spare = Math.max(0, spare - used);
  };
  allocate(shots.map((_, i) => i).filter((i) => shots[i]?.animated && wantedExtra[i]! > 0));
  allocate(shots.map((_, i) => i).filter((i) => !shots[i]?.animated && wantedExtra[i]! > 0));

  if (Number.isFinite(finiteBudget)) {
    let over = counts.reduce((acc, c) => acc + c, 0) - finiteBudget;
    for (let i = counts.length - 1; over > 0 && i >= 0; i--) {
      if (shots[i]?.animated) continue;
      const canDrop = counts[i]! - baseCounts[i]!;
      if (canDrop > 0) {
        const drop = Math.min(canDrop, over);
        counts[i] = counts[i]! - drop;
        over -= drop;
      }
    }
    for (let i = counts.length - 1; over > 0 && i >= 0; i--) {
      const canDrop = counts[i]! - baseCounts[i]!;
      if (canDrop > 0) {
        const drop = Math.min(canDrop, over);
        counts[i] = counts[i]! - drop;
        over -= drop;
      }
    }
  }

  const frames: number[] = [];
  const actualCounts: number[] = [];
  for (let idx = 0; idx < shots.length; idx++) {
    const s = shots[idx]!;
    const a = Math.round(s.at * fps);
    const len = Math.max(1, Math.round((s.at + s.dur) * fps) - a);
    const k = Math.min(len, counts[idx]!);
    let picks: number[];
    if (k === 1) {
      picks = [a];
    } else if (k === 2) {
      const inset = Math.min(Math.round(len / 4), Math.round(fps), Math.floor((len - 1) / 2));
      picks = [a + inset, a + len - 1 - inset];
    } else {
      const edgeInset = Math.min(Math.round(fps * 0.25), Math.floor((len - 1) / 2));
      const startF = a + edgeInset;
      const endF = Math.max(startF + 1, a + len - 1 - edgeInset);
      picks = [];
      for (let j = 0; j < k; j++) {
        picks.push(Math.round(startF + (j * (endF - startF)) / (k - 1)));
      }
    }
    // An inset of even half a second can hide a framing reset behind the next
    // highlight or camera move. Reuse the edge tiles, keeping the same budget.
    if (plan.compareCuts) {
      if (sameSourceCut(shots[idx - 1], s, fps)) picks[0] = a;
      if (k > 1 && sameSourceCut(s, shots[idx + 1], fps)) picks[k - 1] = a + len - 1;
    }
    let added = 0;
    for (const f of picks) {
      const prev = frames.at(-1) ?? -1;
      const clamped = Math.min(a + len - 1, Math.max(f, prev + 1));
      if (clamped > prev) {
        frames.push(clamped);
        added++;
      }
    }
    actualCounts.push(added);
  }
  return { frames, counts: actualCounts };
}

/**
 * Contact sheets of a video at these frames, COLS across in reading order, PER_SHEET shots a sheet (the last one padded
 * white), as JPEGs in `dir`: capped at `maxSheets` (default MAX_VISION_SHEETS = 4, <= 32 shots) so long videos never
 * blow Vision batch limits. Returns the sheets in order.
 */
export async function cutSheets(file: string, frames: number[], landscape: boolean, dir: string, maxSheets = MAX_VISION_SHEETS): Promise<string[]> {
  if (!frames.length) return [];
  const cap = Math.max(1, maxSheets) * COLS * ROWS;
  let chosen = frames;
  if (frames.length > cap) {
    // Stratify evenly in pairs (2 frames per shot) so each kept shot retains both its start and end tile.
    const pairCount = Math.floor(cap / 2);
    const totalPairs = Math.floor(frames.length / 2);
    const picked: number[] = [];
    for (let i = 0; i < pairCount; i++) {
      const p = Math.round((i * (totalPairs - 1)) / Math.max(1, pairCount - 1));
      picked.push(frames[p * 2]!, frames[p * 2 + 1]!);
    }
    chosen = [...new Set(picked)].sort((a, b) => a - b).slice(0, cap);
  }
  const [w, h] = landscape ? [256, 144] : [144, 256];
  await mkdir(dir, { recursive: true });
  const cell = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w + 8}:${h + 8}:(ow-iw)/2:(oh-ih)/2:white,setsar=1`;
  await ffmpeg(["-i", file, "-vf", `select='${chosen.map((f) => `eq(n,${f})`).join("+")}',${cell},tile=${COLS}x${ROWS}:color=white`, "-fps_mode", "vfr", "-q:v", "4", path.join(dir, "%d.jpg")]);
  return Array.from({ length: Math.ceil(chosen.length / (COLS * ROWS)) }, (_, k) => path.join(dir, `${k + 1}.jpg`));
}

/** The shot description a stretch of footage has, as a line's tail: ` · a4 clear · dolly-out · blurry · fight, boss · what happens`. */
export const described = (x: Pick<IndexShot, "desc" | "action" | "clear" | "tags" | "flaws" | "camera">): string => {
  const text = (x.desc ?? "").replace(/\s+/g, " ").trim().slice(0, LINE_TEXT);
  return `${x.action !== undefined ? ` · a${x.action}${x.clear ? " clear" : ""}` : ""}${x.camera ? ` · ${x.camera}` : ""}${x.flaws?.length ? ` · ${x.flaws.join(", ")}` : ""}${x.tags?.length ? ` · ${x.tags.join(", ")}` : ""}${text ? ` · ${text}` : ""}`;
};

/** The stretch of footage each shot of the cut shows at its middle, by its place in the cut; none for a made clip or footage not indexed. */
export async function shownStretches(plan: EditPlan): Promise<(IndexShot | undefined)[]> {
  const known = new Map<string, IndexShot[]>();
  const out: (IndexShot | undefined)[] = [];
  for (const s of plan.shots) {
    if ("generate" in s.src) {
      out.push(undefined);
      continue;
    }
    const id = s.src.source;
    if (!known.has(id)) known.set(id, await knownShots(id));
    const mid = s.src.inS + sourceSpan(s.dur, s.speed, s.ramp) / 2;
    out.push(known.get(id)!.find((y) => y.a <= mid && mid < y.b));
  }
  return out;
}

/**
 * Each shot's line for the look, by its place in the cut from 1: when it plays, which footage and where in it, what that
 * stretch is described as (the library's shot description, else the AI Editor's own) and why it was picked.
 */
export function cutLines(plan: EditPlan, titles: Record<string, string>, shown: (IndexShot | undefined)[]): string[] {
  return plan.shots.map((s, k) => {
    const x = shown[k];
    const from = "generate" in s.src ? `a clip made from nothing (${s.src.generate.style})` : `${JSON.stringify(titles[s.src.source] ?? s.src.source)} at ${clock(s.src.inS)}${x ? described(x) : ""}`;
    return `${k + 1}. ${s.at.toFixed(2)}–${(s.at + s.dur).toFixed(2)} s · ${from}${s.why ? ` · picked: ${s.why}` : ""}`;
  });
}

/**
 * Whether a measured visual flaw from look.ts (`blurry`, `too dark`, `shaky`) is exempt under `policy`:
 * moody/low-light docs/vlogs/montages/dark-mode demos/visualizers should not auto-fail for "too dark",
 * handheld POV vlogs should not auto-fail for "shaky", and abstract visualizers should not auto-fail for "blurry".
 */
export function exemptFlaw(flaw: string, policy?: EditPolicy): boolean {
  if (!policy) return false;
  const f = flaw.toLowerCase();
  if (
    f === "too dark" &&
    (policy.format === "documentary" ||
      policy.format === "vlog_pov" ||
      policy.format === "visualizer_graphic" ||
      policy.format === "screen_demo" ||
      policy.format === "montage_music")
  ) {
    return true;
  }
  if (f === "shaky" && policy.format === "vlog_pov") return true;
  if (f === "blurry" && policy.format === "visualizer_graphic") return true;
  return false;
}

/**
 * The look's verdict with every shot whose footage is measured as badly taken (look.ts qualityOf) failing for that, its
 * flaws the reason and its place in the cut (`shots`) with it, when the AI did not name it already.
 * Respects `policy` exemptions (e.g. moody low-light documentary scenes, handheld POV vlogs, visualizers).
 */
export function withFlaws(c: Critique, shown: (IndexShot | undefined)[], shots: { at: number; dur: number }[] = [], policy?: EditPolicy): Critique {
  const fails = [...c.fails];
  shown.forEach((x, k) => {
    const activeFlaws = x?.flaws?.filter((fl) => !exemptFlaw(fl, policy)) ?? [];
    if (!activeFlaws.length || fails.some((f) => f.n === k + 1)) return;
    const s = shots[k];
    fails.push({ n: k + 1, why: activeFlaws.join(", "), ...(s ? { at: s.at, dur: s.dur } : {}) });
  });
  return { ...c, ok: c.ok && !fails.length, fails: fails.sort((a, b) => a.n - b.n) };
}

/** ffmpeg's output, read through the server's ffmpeg limit. */
function ffmpegOut(args: string[], signal?: AbortSignal): Promise<{ out: Buffer; err: string }> {
  return ffmpegSlot(
    () =>
      new Promise((resolve, reject) => {
        const p = spawn(ffmpegCommand(), ["-nostdin", ...args], { signal });
        const out: Buffer[] = [];
        let err = "";
        p.stdout.on("data", (d: Buffer) => out.push(d));
        p.stderr.on("data", (d) => (err = (err + d.toString()).slice(-20000)));
        p.on("error", reject);
        p.on("close", (code) => (code === 0 ? resolve({ out: Buffer.concat(out), err }) : reject(new Error(err.trim().slice(-400) || `ffmpeg exited ${code}`))));
      }),
  );
}

/** Coalesces cut frame numbers into tiny `[start..end]` seek windows (`[cut - 2 .. cut + 1]`) bounded by `maxWindows`. */
export function flashWindows(cuts: number[], fps: number, maxWindows = MAX_FLASH_WINDOWS): { start: number; end: number; cuts: number[] }[] {
  const sorted = [...new Set(cuts.filter((c) => Number.isInteger(c) && c >= 2))].sort((a, b) => a - b);
  if (!sorted.length) return [];
  const gap = Math.max(8, Math.round(fps * 0.5));
  const maxSpan = Math.max(16, Math.round(fps * 4));
  const windows: { start: number; end: number; cuts: number[] }[] = [];
  for (const c of sorted) {
    const prev = windows.at(-1);
    const cStart = c - 2;
    const cEnd = c + 1;
    if (prev && cStart - prev.end <= gap && cEnd - prev.start <= maxSpan) {
      prev.end = Math.max(prev.end, cEnd);
      prev.cuts.push(c);
    } else {
      windows.push({ start: cStart, end: cEnd, cuts: [c] });
    }
  }
  if (windows.length <= maxWindows) return windows;
  const out: typeof windows = [];
  for (let i = 0; i < maxWindows; i++) {
    const idx = Math.round((i * (windows.length - 1)) / Math.max(1, maxWindows - 1));
    out.push(windows[idx]!);
  }
  return out;
}

/**
 * Flash frames of the rendered `file` at the cut's own cuts: seeks directly to `[cut - 2 .. cut + 1]` around each
 * coalesced cut window with fast input `-ss` instead of decoding the entire video into RAM, preserving aspect ratio.
 */
export async function flashFrames(
  file: string,
  cuts: number[],
  fps: number,
  signal?: AbortSignal,
  dims?: { width?: number; height?: number },
): Promise<Found[]> {
  const windows = flashWindows(cuts, fps);
  if (!windows.length) return [];
  const { w, h } = probeFrameSize(dims?.width, dims?.height);
  const size = w * h * 3;
  const hits = new Set<number>();
  let nextIdx = 0;
  const worker = async () => {
    while (nextIdx < windows.length) {
      if (signal?.aborted) return;
      const win = windows[nextIdx++]!;
      const count = win.end - win.start + 1;
      const seekPre = Math.max(0, (win.start - 2) / fps);
      const startTime = win.start / fps;
      const { out } = await ffmpegOut(
        [
          "-v", "error",
          "-ss", seekPre.toFixed(6),
          "-i", file,
          "-copyts",
          "-an",
          "-vf", `fps=${fps}:start_time=${startTime.toFixed(6)},scale=${w}:${h}`,
          "-frames:v", String(count),
          "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
        ],
        signal,
      );
      const frames = Array.from({ length: Math.floor(out.length / size) }, (_, k) => new Uint8Array(out.buffer, out.byteOffset + k * size, size));
      for (const c of win.cuts) {
        for (const f of oddAt(frames, c - win.start)) hits.add(win.start + f);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(FLASH_CONCURRENCY, windows.length) }, worker));
  return [...hits].sort((a, b) => a - b).map((f) => ({ rec: f, why: `a frame that belongs to neither shot at ${(f / fps).toFixed(2)} s` }));
}

/** Whether the rendered `file` ends on black (its last frame is no picture); exempt when `options.allowFadeToBlack` is true. */
export async function endsOnBlack(
  file: string,
  duration: number,
  signal?: AbortSignal,
  options?: { allowFadeToBlack?: boolean },
): Promise<boolean> {
  if (options?.allowFadeToBlack) return false;
  const { err } = await ffmpegOut(["-v", "info", "-sseof", `-${TAIL_S}`, "-i", file, "-an", "-vf", "blackdetect=d=0.04:pix_th=0.08", "-f", "null", "-"], signal);
  return blackAtEnd(err, duration, options);
}

/** True when the timeline has at least one unmuted, enabled clip on A1..A9 whose source can carry sound. */
export function timelineHasAudioClips(tl: Timeline): boolean {
  return trackIdsOf(tl.tracks, "A").some((t) => {
    const tr = tl.tracks[t];
    if (!tr || tr.mute) return false;
    return tr.items.some((i) => {
      if (i.enabled === false) return false;
      const src = tl.sources[i.src];
      if (src && (src.sound === false || isStillSource(src))) return false;
      return true;
    });
  });
}

/** Converts deterministic Audio QC issues into structured render-check failures (`Found`) with repair advice. */
export function audioQcIssuesToFound(issues: AudioQcIssue[], fps: number, endFrames: number): Found[] {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const maxRec = Math.max(0, endFrames - 1);
  return issues.map((issue) => {
    const rec =
      issue.atS !== undefined && Number.isFinite(issue.atS) && issue.atS >= 0
        ? Math.max(0, Math.min(maxRec, Math.round(issue.atS * safeFps)))
        : 0;
    return { rec, why: `Audio QC [${issue.code}]: ${issue.detail}` };
  });
}

/**
 * Deterministic round-1 audio remediation for `audio-qc` failures (`SFX_SPIKE`, `CLIPPING`,
 * `TOO_LOUD`, `TOO_QUIET`). Adjusts clip `gain_db` on offending tracks so round 2 can re-render
 * cleanly before filing to Review.
 */
export function fixAudioIssues(
  tl: Timeline,
  qc: AudioQcReport,
): { timeline: Timeline; notes: string[]; changed: boolean } {
  if (!qc.issues.length) return { timeline: tl, notes: [], changed: false };
  const fps = Number.isFinite(tl.fps) && tl.fps > 0 ? tl.fps : 30;
  const tracks: Timeline["tracks"] = { ...tl.tracks };
  const cloned = new Set<AnyTrackId>();
  const notes: string[] = [];
  let changed = false;

  const round1 = (n: number) => Math.round(n * 10) / 10;
  const clampGain = (g: number) => Math.max(-60, Math.min(12, round1(g)));

  const ensureCloned = (tid: AnyTrackId) => {
    if (cloned.has(tid)) return;
    const tr = tracks[tid];
    if (!tr) return;
    tracks[tid] = { ...tr, items: tr.items.map((it) => ({ ...it })) };
    cloned.add(tid);
  };

  const findTargets = (trackIds: AnyTrackId[], atS: number | undefined, padS = 0.6): Array<{ tid: AnyTrackId; idx: number }> => {
    const hits: Array<{ tid: AnyTrackId; idx: number }> = [];
    for (const tid of trackIds) {
      const tr = tracks[tid];
      if (!tr || tr.mute) continue;
      for (let idx = 0; idx < tr.items.length; idx++) {
        const it = tr.items[idx]!;
        if (it.enabled === false) continue;
        if (atS === undefined) {
          hits.push({ tid, idx });
        } else {
          const startS = it.rec / fps;
          const endS = (it.rec + it.len) / fps;
          if (atS >= startS - padS && atS <= endS + padS) hits.push({ tid, idx });
        }
      }
    }
    return hits;
  };

  const applyDelta = (targets: Array<{ tid: AnyTrackId; idx: number }>, deltaDb: number): number => {
    let count = 0;
    for (const { tid, idx } of targets) {
      ensureCloned(tid);
      const item = tracks[tid]!.items[idx] as (Item & { gain_db?: number; keys?: Partial<Record<KeyProp, Key[]>> }) | undefined;
      if (!item) continue;
      const gainKeys = item.keys?.gain_db;
      if (Array.isArray(gainKeys) && gainKeys.length > 0) {
        let keyChanged = false;
        const nextKeys: Key[] = gainKeys.map(([f, v, ease]) => {
          const baseV = typeof v === "number" && Number.isFinite(v) ? v : 0;
          const nextV = clampGain(baseV + deltaDb);
          if (nextV !== baseV) keyChanged = true;
          return (ease !== undefined ? [f, nextV, ease] : [f, nextV]) as Key;
        });
        const rawGain = item.gainDb ?? item.gain_db;
        const cur = typeof rawGain === "number" && Number.isFinite(rawGain) ? rawGain : undefined;
        const nextStatic = cur !== undefined ? clampGain(cur + deltaDb) : undefined;
        const staticChanged = cur !== undefined && nextStatic !== cur;
        if (keyChanged || staticChanged) {
          item.keys = { ...item.keys, gain_db: nextKeys };
          if (nextStatic !== undefined) item.gainDb = nextStatic;
          delete item.gain_db;
          count++;
          changed = true;
        }
        continue;
      }
      const rawGain = item.gainDb ?? item.gain_db;
      const cur = typeof rawGain === "number" && Number.isFinite(rawGain) ? rawGain : 0;
      const next = clampGain(cur + deltaDb);
      if (next !== cur) {
        item.gainDb = next;
        delete item.gain_db;
        count++;
        changed = true;
      }
    }
    return count;
  };

  const allAudioTracks = trackIdsOf(tl.tracks, "A");
  const isSpeech = (t: AnyTrackId) => {
    const tr = tracks[t];
    return !!tr && isSpeechTrack(t, tr as typeof tr & { role?: string; speech?: boolean; tags?: string[] });
  };
  const sfxTracks = allAudioTracks.filter((t) => t !== "A1" && t !== "A2" && !isSpeech(t));
  const nonVoiceTracks = allAudioTracks.filter((t) => !isSpeech(t));

  for (const issue of qc.issues) {
    if (issue.code === "SFX_SPIKE") {
      let overshoot = 6;
      if (qc.integratedLufs !== null) {
        if (qc.maxShortTermLufs !== null && qc.maxShortTermLufs - qc.integratedLufs > AUDIO_QC_THRESHOLDS.sfxSpikeDeltaLu) {
          overshoot = qc.maxShortTermLufs - qc.integratedLufs - AUDIO_QC_THRESHOLDS.sfxSpikeDeltaLu + 3;
        } else if (qc.maxMomentaryLufs !== null && qc.maxMomentaryLufs - qc.integratedLufs > AUDIO_QC_THRESHOLDS.sfxTransientMomentaryDeltaLu) {
          overshoot = qc.maxMomentaryLufs - qc.integratedLufs - AUDIO_QC_THRESHOLDS.sfxTransientMomentaryDeltaLu + 3;
        }
      }
      const delta = -Math.max(6, Math.min(12, Math.ceil(overshoot + 2)));
      let targets = findTargets(sfxTracks, issue.atS);
      if (!targets.length) targets = findTargets(sfxTracks, undefined);
      const count = applyDelta(targets, delta);
      if (count > 0) {
        notes.push(
          `Audio QC auto-fix: attenuated ${count} SFX clip${count === 1 ? "" : "s"} by ${delta} dB (${issue.code}${issue.atS !== undefined ? ` at ${issue.atS.toFixed(2)}s` : ""})`,
        );
      }
    } else if (issue.code === "CLIPPING") {
      const overshoot = qc.truePeakDbtp !== null ? Math.max(0, qc.truePeakDbtp - AUDIO_QC_THRESHOLDS.clippingDbtp) : 1;
      const delta = -Math.max(3, Math.min(8, Math.ceil(overshoot + 2)));
      let count = applyDelta(findTargets(nonVoiceTracks, issue.atS), delta);
      if (!count) count = applyDelta(findTargets(nonVoiceTracks, undefined), delta);
      if (!count) count = applyDelta(findTargets(["A1"], issue.atS), delta);
      if (!count) count = applyDelta(findTargets(["A1"], undefined), delta);
      if (count > 0) {
        notes.push(
          `Audio QC auto-fix: trimmed ${count} audio clip${count === 1 ? "" : "s"} by ${delta} dB (${issue.code}${issue.atS !== undefined ? ` at ${issue.atS.toFixed(2)}s` : ""})`,
        );
      }
    } else if (issue.code === "TOO_LOUD") {
      const delta =
        qc.integratedLufs !== null
          ? Math.max(-12, Math.min(-2, round1(-16 - qc.integratedLufs)))
          : -4;
      let targets = findTargets(["A1"], undefined);
      if (!targets.length) targets = findTargets(nonVoiceTracks, undefined);
      const count = applyDelta(targets, delta);
      if (count > 0) {
        notes.push(`Audio QC auto-fix: lowered mix gain by ${delta} dB across ${count} clip${count === 1 ? "" : "s"} (TOO_LOUD)`);
      }
    } else if (issue.code === "TOO_QUIET") {
      const delta =
        qc.integratedLufs !== null
          ? Math.min(12, Math.max(2, round1(-16 - qc.integratedLufs)))
          : 4;
      let targets = findTargets(["A1"], undefined);
      if (!targets.length) targets = findTargets(nonVoiceTracks, undefined);
      const count = applyDelta(targets, delta);
      if (count > 0) {
        notes.push(`Audio QC auto-fix: raised mix gain by +${delta} dB across ${count} clip${count === 1 ? "" : "s"} (TOO_QUIET)`);
      }
    }
  }

  return {
    timeline: changed ? { ...tl, tracks } : tl,
    notes,
    changed,
  };
}

/** Every check on the rendered `file` of cut `tl`; `words`: each take's transcript, for the word checks. */
export async function renderChecks(
  tl: Timeline,
  file: string,
  words: Record<string, { w: string; s: number; e: number }[]>,
  signal?: AbortSignal,
  policy?: EditPolicy,
  opts?: { onAudioQc?: (qc: AudioQcReport) => void },
): Promise<Found[]> {
  const end = Math.max(0, ...timelineTrackIds(tl.tracks).flatMap((t) => (tl.tracks[t]?.items ?? []).map((i) => i.rec + i.len)));
  const flashes = await flashFrames(file, cutsOf(tl), tl.fps, signal, { width: tl.width, height: tl.height });
  // Only exempt intentional fade-to-black when the timeline actually has picture covering the end (never hide missing-video gaps)
  const allowFadeToBlack = Boolean(policy?.qaRules.allowFadeToBlack) && hasPictureToEnd(tl);
  const black = (await endsOnBlack(file, end / tl.fps, signal, { allowFadeToBlack })) ? [{ rec: Math.max(0, end - 1), why: "the video ends on black" }] : [];
  let audioFound: Found[] = [];
  if (existsSync(file)) {
    const qc = await analyzeAudioQc(file, {
      durationS: tl.fps > 0 ? end / tl.fps : undefined,
      hasAudioClips: timelineHasAudioClips(tl),
      signal,
    });
    opts?.onAudioQc?.(qc);
    audioFound = audioQcIssuesToFound(qc.issues, tl.fps, end);
  }
  const balanceFound: Found[] = (await audioBalanceFindings(tl).catch(() => [])).map((b) => ({
    rec: Math.max(0, Math.min(Math.max(0, end - 1), b.rec)),
    why: `Audio QC [VOICE_BALANCE]: ${b.detail}`,
  }));
  return [...flashes, ...(tl.plan ? [] : wordSlips(tl, words)), ...black, ...audioFound, ...balanceFound].sort((a, b) => a.rec - b.rec);
}

/** One shot of a cut as the picture shows it: when it plays (seconds), which footage and where in it, and whether it is a cutaway or animated card. */
export interface PictureShot {
  at: number;
  dur: number;
  src: string;
  inS: number;
  cutaway: boolean;
  animated?: boolean;
}

/** The shots a cut's picture shows, in order: highest V2..V9 cutaway over the speaker (V1) is what plays where it lies. */
export function pictureShots(tl: Timeline): PictureShot[] {
  const hasPicture = (srcId: string) => {
    const src = tl.sources[srcId];
    return !src || (src.mediaKind !== "audio" && src.w > 0 && src.h > 0);
  };
  const overlayTracks = trackIdsOf(tl.tracks, "V", true).reverse();
  const overlays = overlayTracks.flatMap((t) => {
    const tr = tl.tracks[t];
    if (!tr || tr.hidden) return [];
    return tr.items.filter((i) => i.enabled !== false && hasPicture(i.src));
  });
  const overlaySet = new Set(overlays);
  const v1 = tl.tracks.V1.items.filter((i) => i.enabled !== false && hasPicture(i.src));
  const top = [...overlays, ...v1];
  const edges = [...new Set(top.flatMap((i) => [i.rec, i.rec + i.len]))].sort((a, b) => a - b);
  const out: (PictureShot & { item: object })[] = [];
  for (let k = 0; k + 1 < edges.length; k++) {
    const [a, b] = [edges[k]!, edges[k + 1]!];
    const item = top.find((i) => i.rec <= a && a < i.rec + i.len);
    if (!item) continue;
    const prev = out.at(-1);
    if (prev?.item === item) {
      prev.dur = b / tl.fps - prev.at;
      continue;
    }
    const src = tl.sources[item.src];
    const sfps = src?.fps || tl.fps;
    let inS: number;
    if (isStillSource(src)) {
      inS = 0;
    } else {
      const spd = typeof item.speed === "number" && Number.isFinite(item.speed) && item.speed > 0 ? item.speed : 1;
      const elapsed = item.freeze ? 0 : ((a - item.rec) / tl.fps) * spd;
      inS = Math.max(0, item.in / sfps + elapsed);
      if (src && typeof src.dur === "number" && src.dur > 0) {
        inS = Math.min(inS, Math.max(0, (src.dur - 1) / sfps));
      }
    }
    const animated = isAnimatedGraphicSource(src, item);
    out.push({ item, at: a / tl.fps, dur: (b - a) / tl.fps, src: item.src, inS, cutaway: overlaySet.has(item), ...(animated ? { animated: true } : {}) });
  }
  return out.map(({ item: _, ...s }) => s);
}

/** Each shot's line for the look at a cut around speech: when it plays, which footage and where, and what is said under it. */
export function talkLines(shots: PictureShot[], titles: Record<string, string>, said: (at: number, dur: number) => string): string[] {
  return shots.map((s, k) => {
    const words = said(s.at, s.dur).trim().slice(0, LINE_TEXT * 2);
    const kind = s.animated ? "animated card" : s.cutaway ? "cutaway" : "speaker";
    return `${k + 1}. ${s.at.toFixed(2)}–${(s.at + s.dur).toFixed(2)} s · ${kind} · ${JSON.stringify(titles[s.src] ?? s.src)} at ${clock(s.inS)}${words ? ` · says: ${JSON.stringify(words)}` : ""}`;
  });
}

/** The words of each take a cut plays, from the library (on a computer: asked of the server). */
const spokenOf = async (tl: Timeline): Promise<Record<string, { w: string; s: number; e: number }[]>> =>
  onComputer.on
    ? ask("editorWords")
    : Object.fromEntries([...new Set([...tl.tracks.A1.items, ...tl.tracks.V1.items].map((i) => i.src))].filter((id) => !tl.sources[id]?.file).map((id) => [id, wordsOf(libraryDb(), id) ?? []]));

export const CRITIQUE_SYSTEM = `You watch a cut of a video before the person who asked for it does. You get what they asked for (the brief), their own words on earlier versions when there are any, the editing style, a line for each shot (when it plays, which footage it is and where in it, what that stretch of footage is described as, and why it was picked), and pictures of the cut: two frames of each short shot, and multiple evenly-spaced frames across longer shots and animated cards.

Evaluate BOTH individual shot quality AND narrative flow as a viewer watches from start to finish:
- Opening hook & establishing context: does the cut open cleanly and pull the viewer in?
- Causal & chronological flow: does the story progress naturally, or jump around confusingly (effect before cause, jarring time jumps)?
- Visual variety: flag adjacent jump cuts, duplicate framings of the same beat or action, or jarring camera-movement clashes across cuts (e.g. a dolly-out cutting into a closer dolly-out).
- Clean footage: flag shaky/camera-drop tails, obstructed/blurry/dark frames, menus/junk, or stretches of dead air where nothing happens.
- B-roll fit & framing (when cutaways play over speech): flag cutaways that contradict or fail to match what is being said (including showing an activity the speaker says does not happen, or wrong subject/age), black letterbox/pillarbox bars from uncropped landscape footage in a vertical frame, or jarring sub-second flashes. Use "fix": "drop" when returning to the speaker is better than forcing bad B-roll, or "fix": "replace" with a specific "want" when a different clip is needed.
- Editing rhythm & pacing: flag flat metronomic runs where consecutive shots all have nearly identical duration, jarring mid-word visual cuts, or stretches where visuals stall while the voice moves through multiple beats. For animated cards with multiple sampled frames, judge actual visual progression across their frames: flag genuinely blank/empty openings, tiny/unreadable text, or key visual beats that vanish too briefly, and do NOT call a card frozen if its frames clearly progress across beats.
- Clean ending / payoff: does the cut land on a satisfying beat rather than cutting off abruptly mid-action or ending on a camera drop?

Name only the shots that fail, by number, each with:
- "why": one short reason in plain words, under ten words, about what is seen ("walking through town, nothing happens")
- "fix": optional "replace" | "drop" | "reorder"
- "want": optional short note on what shot should replace it or how to adjust
If the overall sequence/narrative flow breaks down, also include a short "flow" note. When every shot and the flow hold up, name none.

${RULE}

Answer with JSON only: {"ok": true, "fails": []}, or {"ok": false, "flow": "short narrative flow note if flow breaks", "fails": [{"n": 7, "why": "walking through town, nothing happens", "fix": "replace", "want": "action shot from the arena"}]}`;

/**
 * Builds a policy-aware critique system prompt so format-appropriate choices (documentary long holds, moody low-light
 * scenes, vlog POV silence, beat-synced uniformity, intentional fit/letterbox framing, or speech-free visualizers)
 * are never falsely flagged as defects.
 */
export function critiqueSystem(policy?: EditPolicy): string {
  if (!policy) return CRITIQUE_SYSTEM;
  const rules: string[] = [];
  if (policy.qaRules.allowLongHolds) {
    rules.push("Long unbroken holds and deliberate breathing room are intentional for this format — do NOT fail a shot solely for holding longer or feeling unhurried.");
  }
  if (policy.qaRules.allowAudioGaps) {
    rules.push("Natural ambient silence, POV pauses, and speech-free stretches are intentional — do NOT flag natural quiet moments or ambient audio as 'dead air'.");
  }
  if (policy.qaRules.allowFadeToBlack) {
    rules.push("Intentional fade-to-black endings and moody/low-light atmospheric scenes are acceptable — only flag dark frames when genuinely accidental (lens cap, pocket, unintended black void).");
  }
  if (policy.qaRules.allowBeatMetronome) {
    rules.push("Consistent beat-synced or uniform shot durations are intentional — do NOT flag rhythmic uniformity as 'flat metronomic pacing'.");
  }
  if (policy.framingMode === "fit" || policy.framingMode === "blur_bg" || policy.framingMode === "letterbox") {
    rules.push(`Framing mode is "${policy.framingMode}" — do NOT flag letterbox/pillarbox or blurred-background framing as a defect.`);
  }
  if (policy.format === "documentary") {
    rules.push("Documentary format: respect chronological storytelling, atmospheric/moody low-light scenes, and long observational holds.");
    rules.push("Compare the last and first frames across consecutive shot numbers only. On the same page, face or scene, flag a tiny framing reset that reads as a stutter. Suggest holding the frame and changing the highlight, continuing the move, or cutting clearly closer to the next detail. Preserve intentional matches and continuous action.");
    rules.push("When timing evidence is available, check what draws attention during each narration pause. Flag a reveal that arrives too late to read, or zooms that reverse direction or interrupt reading. A reaction or a held detail can give a pause its purpose. Preserve smooth pushes toward a detail. Look for the same visible action across different takes, or a stalled passage followed by rushed steps. Never infer motion or speech timing from a single frame. Only flag competing music when you have audio evidence.");
  } else if (policy.format === "vlog_pov") {
    rules.push("Vlog/POV format: natural handheld motion, ambient silence, and chronological real-time moments are expected — only flag truly accidental pocket/floor shots or broken cuts.");
  } else if (policy.format === "visualizer_graphic") {
    rules.push("Speech-free visualizer/graphic format: do NOT expect spoken dialogue, talking heads, or B-roll cutaways; judge visual craft and motion quality only.");
  } else if (policy.format === "screen_demo") {
    rules.push("Screen demo/tutorial format: static desktop/app UI holds and dark-mode interfaces are normal and intentional.");
  } else if (policy.format === "slideshow") {
    rules.push("Slideshow/photo format: still images and gentle motion holds are expected — do NOT fail shots for being still.");
  }
  if (!rules.length) return CRITIQUE_SYSTEM;
  return `${CRITIQUE_SYSTEM}\n\nFormat-aware review rules (${policy.format}):\n${rules.map((r) => `- ${r}`).join("\n")}`;
}

export interface CritiqueInput {
  brief: string;
  /** the workspace the edit is for: its instructions and what each context file is (plan.ts workspaceSetup); none adds nothing */
  workspace?: string;
  /** the person's notes on the edit, oldest first (EditMeta.feedback) */
  notes: EditFeedback[];
  /** the editing style's block (styles.ts styleBlock) */
  style: string;
  /** one line a shot (cutLines) */
  shots: string[];
  sheets: number;
  seconds: number;
  song: boolean;
  /** optional measured pacing & rhythm summary (rhythm.ts rhythmReport) */
  rhythm?: string;
  /** optional resolved edit policy for format-aware critique rules */
  policy?: EditPolicy;
  /** when stratified for long cuts (> 32 shots): the exact 1-based shot numbers shown on the sheets, in order */
  shotNumbers?: number[];
  /** total shot count in the full cut when stratified */
  totalShots?: number;
  /** when long shots/cards were densely sampled (> 2 frames): number of tiles extracted per shot, aligned with `shots` */
  tileCounts?: number[];
  /** optional timestamp (seconds) for each extracted tile, aligned with the flattened `tileCounts` */
  tileTimes?: number[];
}

export function critiquePrompt(i: CritiqueInput): { system: string; user: string } {
  const parts = [`Brief:\n${i.brief.trim() || "(none: a good edit of this footage)"}`];
  if (i.workspace?.trim()) parts.push(`The workspace's setup:\n${i.workspace.trim()}`);
  if (i.notes.length) parts.push(`The person's own words on earlier versions, word for word, oldest first (the newest says what they want now):\n${noteLines(i.notes).join("\n")}`);
  if (i.style.trim()) parts.push(i.style.trim());
  if (i.rhythm?.trim()) parts.push(`Measured pacing & rhythm: ${i.rhythm.trim()}`);
  const stratified = Boolean(i.shotNumbers?.length && i.totalShots && i.shotNumbers.length < i.totalShots);
  const countLabel = stratified
    ? `${i.totalShots} shots (showing ${i.shotNumbers!.length} stratified shots: opening, closing, anomalies, and evenly spaced checkpoints)`
    : `${i.shots.length} shots`;
  parts.push(`The cut: ${i.seconds.toFixed(1)} s, ${countLabel}, ${i.song ? "cut to a song" : "with the footage's own sound"}. Its shots, by number:\n${i.shots.join("\n")}`);
  const dense = Boolean(i.tileCounts?.length === i.shots.length && i.tileCounts.some((c) => c !== 2));
  if (dense) {
    const tilesPerSheet = COLS * ROWS;
    const flat: { shotNum: number; timeS?: number }[] = [];
    let tIdx = 0;
    for (let s = 0; s < i.shots.length; s++) {
      const shotNum = stratified ? i.shotNumbers![s]! : s + 1;
      const count = i.tileCounts![s]!;
      for (let j = 0; j < count; j++) {
        flat.push({ shotNum, timeS: i.tileTimes?.[tIdx] });
        tIdx++;
      }
    }
    const sheetDesc = Array.from({ length: i.sheets }, (_, k) => {
      const slice = flat.slice(k * tilesPerSheet, (k + 1) * tilesPerSheet);
      const runs: { shotNum: number; start: number; end: number; times: string[] }[] = [];
      for (let idx = 0; idx < slice.length; idx++) {
        const entry = slice[idx]!;
        const last = runs.at(-1);
        const timeStr = entry.timeS !== undefined ? `${entry.timeS.toFixed(1)}s` : "";
        if (last && last.shotNum === entry.shotNum) {
          last.end = idx + 1;
          if (timeStr) last.times.push(timeStr);
        } else {
          runs.push({ shotNum: entry.shotNum, start: idx + 1, end: idx + 1, times: timeStr ? [timeStr] : [] });
        }
      }
      const desc = runs
        .map((r) => {
          const span = r.start === r.end ? `tile ${r.start}` : `tiles ${r.start}–${r.end}`;
          return `shot ${r.shotNum} (${span}${r.times.length ? `: ${r.times.join(", ")}` : ""})`;
        })
        .join("; ");
      return `picture ${k + 1} holds ${desc}`;
    });
    parts.push(
      `The pictures, in order (${COLS}×${ROWS} grid per picture, reading left-to-right, top-to-bottom): ${sheetDesc.join(" | ")}. Longer shots and animated cards have multiple evenly-spaced tiles across their duration — judge actual visual progression, legibility, and beat timing across every tile of each shot.`,
    );
  } else {
    const sheets = Array.from({ length: i.sheets }, (_, k) => {
      if (stratified) {
        const slice = i.shotNumbers!.slice(k * PER_SHEET, (k + 1) * PER_SHEET);
        return `picture ${k + 1} holds ${slice.length === 1 ? `shot ${slice[0]}` : `shots ${slice.join(", ")}`}`;
      }
      const [a, b] = [k * PER_SHEET + 1, Math.min(i.shots.length, (k + 1) * PER_SHEET)];
      return `picture ${k + 1} holds ${a === b ? `shot ${a}` : `shots ${a}–${b}`}`;
    });
    parts.push(`The pictures, in order: ${sheets.join(", ")}. Each row is two shots, each shot two tiles side by side: just after it starts, then just before it ends.`);
  }
  return { system: critiqueSystem(i.policy), user: parts.join("\n\n") };
}

/**
 * The AI's answer as a Critique: shots that exist, each named once with a reason, in order; it passes when none is named.
 * `shots`: the cut's shots in order (each named one keeps its place, `at` and `dur`), or only how many there are.
 */
export function parseCritique(text: string, shots: number | { at: number; dur: number }[], round: number): Critique {
  const count = typeof shots === "number" ? shots : shots.length;
  const o = parseJsonObject(text);
  const flow = typeof o.flow === "string" ? o.flow.replace(/\s+/g, " ").trim().slice(0, FLOW_MAX) : "";
  const fails: Critique["fails"] = [];
  for (const f of Array.isArray(o.fails) ? (o.fails as Record<string, unknown>[]) : []) {
    const n = Math.round(Number(f?.n));
    const why = typeof f?.why === "string" ? f.why.replace(/\s+/g, " ").trim().slice(0, WHY_MAX) : "";
    if (!(n >= 1 && n <= count && why && !fails.some((x) => x.n === n))) continue;
    const s = typeof shots === "number" ? undefined : shots[n - 1];
    const fix = f?.fix === "replace" || f?.fix === "drop" || f?.fix === "reorder" ? f.fix : undefined;
    const want = typeof f?.want === "string" ? f.want.replace(/\s+/g, " ").trim().slice(0, WANT_MAX) : "";
    fails.push({
      n,
      why,
      ...(s ? { at: s.at, dur: s.dur } : {}),
      ...(fix ? { fix } : {}),
      ...(want ? { want } : {}),
    });
  }
  return { ok: !fails.length && !(o.ok === false && Boolean(flow)), ...(flow ? { flow } : {}), fails: fails.sort((a, b) => a.n - b.n), round };
}

/** A cut as the look reads it: its shots in order (seconds), a line for each, and what its shots show when known. */
interface LookCut {
  fps: number;
  landscape: boolean;
  shots: ReviewShot[];
  lines: string[];
  song: boolean;
  shown?: (IndexShot | undefined)[];
}

/** A planned cut as the look reads it. */
async function plannedCut(plan: EditPlan, d: DraftFile): Promise<LookCut> {
  const titles = Object.fromEntries(Object.entries(d.timeline.sources).map(([id, s]) => [id, s.name]));
  const shown = await shownStretches(plan);
  return { fps: plan.fps, landscape: plan.w >= plan.h, shots: plan.shots, lines: cutLines(plan, titles, shown), song: plan.lead.type === "song", shown };
}

/** A cut around speech as the look reads it: the shots its picture shows, with what is said under each. */
function talkingCut(tl: Timeline, words: Record<string, { w: string; s: number; e: number }[]>): LookCut {
  const titles = Object.fromEntries(Object.entries(tl.sources).map(([id, s]) => [id, s.name]));
  const shots = pictureShots(tl);
  const said = saidUnder(tl, words);
  return { fps: tl.fps, landscape: tl.width >= tl.height, shots, lines: talkLines(shots, titles, (at, dur) => said(Math.round(at * tl.fps), Math.round(dur * tl.fps))), song: false };
}

/** Video file to inspect: rendered preview if present, else for on-demand critique the already-filed Review video. */
export function critiqueVideoFile(editId: string, variant: string, critiqueOnly?: boolean): string | null {
  const prev = previewFile(editId, variant);
  if (existsSync(prev)) return prev;
  if (critiqueOnly) {
    const rev = readStep(editId, "review")?.[variant];
    if (rev) {
      const filed = sourcePath(rev.assetId, rev.n);
      if (existsSync(filed)) return filed;
    }
  }
  return null;
}

/** The look at one version's rendered cut. */
async function look(
  edit: EditMeta,
  actor: string,
  variant: string,
  cut: LookCut,
  round: number,
  signal: AbortSignal,
  videoFile = previewFile(edit.id, variant),
  rhythm?: string,
  policy?: EditPolicy,
  found: Found[] = [],
): Promise<Critique> {
  const who = whoFor(actor);
  const route = aiFor(who, "editor", LABEL);
  if (route.off) throw new NeedsKey(route.off);
  const dir = path.join(editDir(edit.id), "previews", `${variant}.sheets`);
  try {
    const pickedIdx = selectCritiqueShots(cut.shots, { shown: cut.shown, found, fps: cut.fps, policy, maxShots: MAX_VISION_SHOTS });
    const sampledShots = pickedIdx.map((k) => cut.shots[k]!);
    const sampledLines = pickedIdx.map((k) => cut.lines[k]!);
    const sampledNumbers = pickedIdx.map((k) => k + 1);
    const sampled = sampleShotFrames({ fps: cut.fps, shots: sampledShots, compareCuts: policy?.format === "documentary" });
    const sheets = await cutSheets(videoFile, sampled.frames, cut.landscape, dir, MAX_VISION_SHEETS);
    const images = await Promise.all(sheets.map(async (f) => ({ jpegBase64: (await readFile(f)).toString("base64") })));
    const dense = sampled.counts.some((c) => c !== 2);
    const { system, user } = critiquePrompt({
      brief: edit.brief,
      workspace: await workspaceSetup(edit, 6000),
      notes: edit.feedback ?? [],
      style: await styleBlock(edit.style, edit),
      shots: sampledLines,
      sheets: sheets.length,
      seconds: cut.shots.reduce((t, s) => Math.max(t, s.at + s.dur), 0),
      song: cut.song,
      rhythm,
      policy,
      ...(pickedIdx.length < cut.shots.length ? { shotNumbers: sampledNumbers, totalShots: cut.shots.length } : {}),
      ...(dense ? { tileCounts: sampled.counts, tileTimes: sampled.frames.map((f) => f / cut.fps) } : {}),
    });
    const c = (await completeVisionWithFallback(system, user, images, signal, (t) => parseCritique(t, cut.shots, round), who, { label: LABEL, job: "editor" })).value;
    return cut.shown ? withFlaws(c, cut.shown, cut.shots, policy) : c;
  } catch (e) {
    const away = macAway(e);
    if (away) throw new NeedsKey(away.message);
    throw e;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The critique step (one version), after its preview: a cut the AI made (DraftFile.due), planned or around speech, is
 * looked at and checked (checks.ts). On round 1 of a planned cut, a failing verdict triggers one silent pre-Review
 * self-fix (plan-fix.ts) that updates shots.json with round: 2 and re-queues draft without filing in Review, so only
 * ONE version (v1) is ever filed. On round 2, a passing cut, a speech-led cut, or any error that cannot retry, the cut
 * is filed in Review immediately (never held back and never creating Draft 2). For on-demand critique (`critiqueOnly`),
 * the already-filed Review video (or preview) is inspected and `critique` is saved on the draft without re-filing.
 */
export async function critiqueStep({ edit, job, variant, signal }: StepContext): Promise<void> {
  const d = readDraft(edit.id, variant);
  if (!d) throw new Error(`Draft ${variant || "the versions"} first`);
  const { due, critiqueOnly, ...looked } = d;
  const videoFile = critiqueVideoFile(edit.id, variant, critiqueOnly);
  // a preview reported done whose file never reached the server (an older Mac app's refused upload), or on-demand
  // critique with neither preview nor filed Review video yet: render it again, and preview routes back here (due/critiqueOnly)
  if (!videoFile) {
    enqueueJob(libraryDb(), edit.workspaceId, `${edit.id}:${variant}`, "preview", job.actor, true, "edit_jobs");
    return;
  }
  // `skipped`: the look or the fix that could not be made, said on the Review version and kept with the draft
  const file = async (c: Critique | undefined, skipped?: string) => {
    const { unchecked: _u, ...base } = looked;
    const kept = { ...base, ...(c ? { critique: c } : {}), ...(skipped ? { unchecked: skipped } : {}) };
    await markDraft(edit.id, variant, kept);
    await fileInReview(edit, variant, d.timeline, saidOf(kept), job.actor);
    enqueueJob(libraryDb(), edit.workspaceId, `${edit.id}:${variant}`, "file", job.actor, true, "edit_jobs");
  };
  const clearCritiqueOnlyIfSet = async () => {
    if (!critiqueOnly) return;
    const cur = readDraft(edit.id, variant);
    if (cur?.critiqueOnly) {
      const { critiqueOnly: _co, ...rest } = cur;
      await markDraft(edit.id, variant, rest);
    }
    const prev = previewFile(edit.id, variant);
    const rev = readStep(edit.id, "review")?.[variant];
    const filed = rev ? sourcePath(rev.assetId, rev.n) : null;
    if (filed && existsSync(filed) && path.resolve(filed) !== path.resolve(prev)) {
      rmSync(prev, { force: true });
    }
  };
  // on-demand critique: save verdict (or skipped unchecked reason) on the draft, clearing critiqueOnly and any stale
  // prior critique/unchecked without filing a duplicate Review version
  const finish = critiqueOnly
    ? async (c: Critique | undefined, skipped?: string) => {
        const { unchecked: _u, critique: _c, ...base } = looked;
        const kept: DraftFile = { ...base, ...(due ? { due } : {}), ...(c ? { critique: c } : {}), ...(skipped ? { unchecked: skipped } : {}) };
        await markDraft(edit.id, variant, kept);
        const prev = previewFile(edit.id, variant);
        const rev = readStep(edit.id, "review")?.[variant];
        const filed = rev ? sourcePath(rev.assetId, rev.n) : null;
        if (filed && existsSync(filed) && path.resolve(filed) !== path.resolve(prev)) {
          rmSync(prev, { force: true });
        }
      }
    : file;
  // Why a look or a fix can't be made, in the person's words, or null while it is to be tried again. A rendered cut
  // never waits on its check: the plan's limit (days, on a weekly one), an AI that isn't connected and footage still
  // being read say so at once, any other failure after its last try. The worker is read when it's needed, as it
  // registers this step
  const macTimeout = (e: unknown): MacClaudeError | null => {
    for (let x: unknown = e, depth = 0; x && depth < 5; x = (x as { cause?: unknown }).cause, depth++) {
      if (x instanceof MacClaudeError && x.kind === "timeout") return x;
    }
    return null;
  };
  const cant = async (e: unknown): Promise<string | null> => {
    if (signal.aborted) return null;
    const limit = (await import("./worker")).limitWait(e);
    const timeout = macTimeout(e);
    const unconfigured = e instanceof AiProviderError && (!e.retryable || e.code === "AUTH");
    if (!limit && !timeout && !unconfigured && !(e instanceof NeedsKey) && !(e instanceof Waiting) && job.attempts < MAX_ATTEMPTS) return null;
    // any other failure: its own line when it wrote one for a person, never what a program printed (ffmpeg's lines, a path)
    const why = limit
      ? isLimitLine(limit.line) ? limit.line : "The AI's usage limit is reached"
      : timeout
        ? plainWhy(timeout.message) ?? "The AI timed out"
        : e instanceof Waiting
          ? (e.line ?? "The footage is still being read")
          : plainWhy(e instanceof Error ? e.message : String(e));
    return `Not checked before Review${why ? `: ${why.replace(/\s+/g, " ").trim().replace(/\.$/, "").slice(0, CANT_MAX)}` : ""}`;
  };
  if (!due && !critiqueOnly) {
    if (d.critique) return finish(d.critique);
    return finish(undefined, d.unchecked ?? "Not checked before Review: critique was not due for this cut");
  }
  // a planned cut is read as its plan; any other cut the AI made (around speech) as the shots its picture shows
  const saved = readStep(edit.id, "shots")?.[variant];
  const round: 1 | 2 = due === 2 || (!critiqueOnly && saved?.round === 2) ? 2 : 1;
  // words for checks & rhythm diagnostics: load for talking cuts and any planned cut that has A1 spoken audio
  const words = !saved || d.timeline.tracks.A1?.items.length ? await spokenOf(d.timeline).catch(() => ({})) : {};
  let cut: LookCut;
  try {
    cut = saved ? await plannedCut(saved.plan, d) : talkingCut(d.timeline, words);
  } catch (e) {
    if (signal.aborted) {
      await clearCritiqueOnlyIfSet();
      return;
    }
    const why = await cant(e);
    if (why) return finish(critiqueOnly ? undefined : d.critique, why);
    throw e;
  }
  const cutDurS = cut.shots.reduce((t, s) => Math.max(t, s.at + s.dur), 0);
  const policy = resolveEditPolicy(edit, {
    plan: Boolean(saved),
    portrait: d.timeline.height > d.timeline.width,
    totalSourceDurationS: cutDurS,
  });
  // the checks on the render itself: named on the cut; deterministic audio QC issues trigger round-1 auto-remediation
  const audioQcRef: { value: AudioQcReport | null } = { value: null };
  const found = await renderChecks(d.timeline, videoFile, words, signal, policy, {
    onAudioQc: (qc) => {
      audioQcRef.value = qc;
    },
  }).catch((e: Error) => {
    if (!signal.aborted) console.warn("[editor] render checks:", e.message);
    return [];
  });
  if (signal.aborted) {
    await clearCritiqueOnlyIfSet();
    return;
  }
  const tryAudioFix = async (baseTl: Timeline, baseNotes: string[]): Promise<boolean> => {
    const qc = audioQcRef.value;
    if (critiqueOnly || round !== 1 || !qc || !qc.issues.length) return false;
    const audioFixed = fixAudioIssues(baseTl, qc);
    if (!audioFixed.changed) return false;
    const { critique: _c, unchecked: _u, ...cleanDraft } = looked;
    await saveDraft(edit.id, variant, {
      ...cleanDraft,
      timeline: audioFixed.timeline,
      notes: [...baseNotes, ...audioFixed.notes],
      due: 2,
    });
    if (cleanDraft.symbolic?.generator === "plan_render" && !cleanDraft.symbolic.materialized && saved?.plan) {
      const manifest = buildPlanClosedManifest(audioFixed.timeline, saved.plan, { variant, recipeRef: "shots.json" });
      await writeClosedManifest(draftManifestPath(edit.id, variant), manifest);
    }
    enqueueJob(libraryDb(), edit.workspaceId, `${edit.id}:${variant}`, soundDue(edit) ? "sound" : "preview", job.actor, true, "edit_jobs");
    return true;
  };
  const checked = (c: Critique | undefined) => (found.length ? withFound(c ?? { ok: true, fails: [], round }, found, cut.shots, cut.fps) : c);
  // looked at already in this round by a try that stopped after it: not asked again (except on-demand critiqueOnly)
  let c = !critiqueOnly && d.critique?.round === round ? d.critique : undefined;
  if (!c) {
    try {
      const rhythm = rhythmReport(d.timeline, words, policy).summary;
      c = await look(edit, job.actor!, variant, cut, round, signal, videoFile, rhythm, policy, found);
    } catch (e) {
      if (signal.aborted) {
        await clearCritiqueOnlyIfSet();
        return;
      }
      const why = await cant(e);
      if (why) {
        if (await tryAudioFix(d.timeline, d.notes)) return;
        return finish(checked(undefined), why);
      }
      throw e;
    }
    if (signal.aborted) {
      await clearCritiqueOnlyIfSet();
      return;
    }
    if (!critiqueOnly) await markDraft(edit.id, variant, { ...d, critique: c });
  }
  const verdict = checked(c);
  if (!critiqueOnly && round === 1 && verdict && !verdict.ok && saved && saved.round !== 2) {
    // Visuals passed and only deterministic audio QC failed: fix audio directly without re-running plan-fix LLM.
    if (c.ok && (await tryAudioFix(d.timeline, d.notes))) return;
    let fixed: { plan: EditPlan; notes: string[] } | null;
    try {
      fixed = await fixPlannedCut(edit, job.actor!, variant, saved, verdict, signal);
    } catch (e) {
      const why = await cant(e);
      if (why) {
        if (await tryAudioFix(d.timeline, d.notes)) return;
        return finish(verdict, why.replace(/^Not checked/, "Not fixed"));
      }
      throw e;
    }
    if (signal.aborted) return;
    if (fixed) {
      await saveStep(edit.id, "shots", { ...(readStep(edit.id, "shots") ?? {}), [variant]: { plan: fixed.plan, notes: fixed.notes, round: 2 } });
      enqueueJob(libraryDb(), edit.workspaceId, `${edit.id}:${variant}`, "draft", job.actor, true, "edit_jobs");
      return;
    }
    if (await tryAudioFix(d.timeline, d.notes)) return;
  } else if (!critiqueOnly && round === 1 && verdict && !verdict.ok && !saved) {
    // Visuals passed and only deterministic audio QC failed: fix audio directly and re-render before Review.
    if (c.ok && (await tryAudioFix(d.timeline, d.notes))) return;
    let fixed: { timeline: Timeline; notes: string[] } | null;
    try {
      const { fixTalkingCut } = await import("./talking-fix");
      fixed = await fixTalkingCut(edit, job.actor!, d, verdict, words, signal);
    } catch (e) {
      const why = await cant(e);
      if (why) {
        if (await tryAudioFix(d.timeline, d.notes)) return;
        return finish(verdict, why.replace(/^Not checked/, "Not fixed"));
      }
      throw e;
    }
    if (signal.aborted) return;
    if (fixed) {
      const qc = audioQcRef.value;
      const audioFixed = qc && qc.issues.length ? fixAudioIssues(fixed.timeline, qc) : null;
      const finalTl = audioFixed?.changed ? audioFixed.timeline : fixed.timeline;
      const finalNotes = audioFixed?.changed ? [...fixed.notes, ...audioFixed.notes] : fixed.notes;
      const { critique: _c, unchecked: _u, ...cleanDraft } = looked;
      await saveDraft(edit.id, variant, { ...cleanDraft, timeline: finalTl, notes: finalNotes, due: 2 });
      const { syncCardsAfterCut } = await import("./cards/step");
      await syncCardsAfterCut(edit.id, variant, finalTl);
      enqueueJob(libraryDb(), edit.workspaceId, `${edit.id}:${variant}`, "post", job.actor, true, "edit_jobs");
      return;
    }
    if (await tryAudioFix(d.timeline, d.notes)) return;
  }
  return finish(verdict);
}
