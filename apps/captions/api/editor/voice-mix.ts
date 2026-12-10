import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isLocalSource, trackIdsOf, type EditVoice, type Item, type Key, type KeyProp, type Timeline } from "../../contracts/editor";
import { sessionOf } from "../auth";
import { enhanceFile, enhanceResult, usableEngines } from "../enhance";
import { probe } from "../library/media/probe";
import { runMediaTo } from "../library/media/run";
import { NeedsKey } from "../library/transcribe";
import { attachStems, type StemSet } from "../review";
import { findUser } from "../users";
import type { StemClip, StemsInput } from "../work/tasks/enhance";
import { dropTask, startTask, taskFor, taskWaitLine } from "../work/tasks";
import { libraryDb } from "../library/db";
import { Waiting } from "./analyze";
import { readCachedSourceLufs } from "./audio-view";
import { asksMusic, bedSong, cutEnd, laySound } from "./bed";
import { hydrateSoundOnsets } from "./sfx";
import type { StepContext } from "./engine";
import { localFiles } from "./preview";
import { AI_NOTE, editDir, plainWhy, readDraft, readEdit, readStep, saveDraft, saveStep, type EditMeta } from "./store";

/**
 * The sound step (one version, on the server, after post-processing): the cut's music bed and sound effects (bed.ts), then
 * its voice. Nothing is done to a voice until the person picks an enhancer (EditVoice); each recording of the cut then goes
 * through the Audio Enhancer as a session of its own (api/enhance.ts: NVIDIA, ElevenLabs, or a plug-in's engine such as
 * Adobe Enhance Speech on the person's own sign-in), made once per recording and enhancer and kept for every later cut.
 * For long raw recordings where only a fraction is used on the timeline, only the coalesced used source ranges (+ 2 s pad)
 * are extracted and enhanced, and clip source offsets are mapped transparently in stemsPlan.
 *
 * Once every recording of the cut has an enhanced voice, its sound is made in parts (stems) for Review's voice controls,
 * by a computer task (work/tasks/enhance.ts STEMS_TASK: it decodes, so it runs where the person's computers or the
 * server's video work allow): per recording its voice as recorded and through each enhancer made, all at the Enhancer's
 * one loudness, and the rest (music, sound effects), with their mix. The preview then plays that mix (preview.ts), so
 * Review's controls start from exactly what the cut sounds like, and "Off" is the recording as it is.
 */

/** Notes this file writes start with this, so a rerun replaces them. */
export const VOICE_NOTE = "Voice: ";
/** work/tasks/enhance.ts STEMS_TASK (a task module is imported only by work/task-kinds.ts). */
const STEMS_TASK = "editor-stems";
/** Unified loudness target (LUFS) applied equally to all voice parts and mix.m4a to match every other preview. */
export const STEMS_TARGET_LUFS = -14;
/** How long a picked voice is waited for before the cut goes on without it. */
const VOICE_WAIT_MS = 6 * 3600_000;
/** Padding (seconds) added before and after each used clip span before coalescing overlapping spans. */
export const RANGE_PAD_S = 2;
/** Short recordings at or below this duration (seconds) are enhanced whole instead of trimmed. */
export const FULL_CLIP_THRESHOLD_S = 120;
/** When coalesced used+padded ranges cover at least this share of a source, enhance the whole file. */
export const FULL_CLIP_COVERAGE = 0.75;

const NAMES: Record<string, string> = { nvidia: "NVIDIA", elevenlabs: "ElevenLabs", adobespeech: "Adobe Enhance Speech" };
export const fxName = (fx: string) => NAMES[fx] ?? fx;

/** A voice group's key in the stem file names (review.ts STEM_FILE). */
export const stemKey = (src: string) => createHash("sha1").update(src).digest("hex").slice(0, 8);

/** One coalesced source range extracted for range-only enhancement, plus its start offset inside the packed audio file. */
export interface SourceRange {
  startS: number;
  endS: number;
  packedStartS: number;
}

/** Plan for enhancing a voice source: either full-clip or a compact list of coalesced used+padded ranges. */
export interface UsedRangesPlan {
  fullClip: boolean;
  ranges: SourceRange[];
  totalS: number;
  sourceS: number;
}

const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

/** Raw (unpadded) `[startS, endS]` intervals used by active non-intro A1 items of `src`. */
function rawUsedSpans(tl: Timeline, src: string): [number, number][] {
  const s = tl.sources[src];
  if (!s || !(s.fps > 0) || !(tl.fps > 0)) return [];
  const items = tl.tracks.A1.items.filter((i) => i.enabled !== false && i.src === src && i.link !== "intro" && i.len > 0);
  const spans: [number, number][] = [];
  for (const i of items) {
    const spd = typeof i.speed === "number" && Number.isFinite(i.speed) && i.speed > 0 ? i.speed : 1;
    const startS = Math.max(0, i.in / s.fps);
    const endS = startS + (i.len / tl.fps) * spd;
    if (endS > startS) spans.push([startS, endS]);
  }
  return spans;
}

/**
 * Computes the coalesced used source ranges (+ `padS` padding, default 2 s) for `src` on `tl`, and decides whether to
 * keep full-clip enhancement (for short clips `<= 120 s` or when used ranges cover `>= 75%` of the file) or trim to
 * only the coalesced used spans.
 */
export function usedSourceRanges(
  tl: Timeline,
  src: string,
  opts?: { padS?: number; fullClipThresholdS?: number; fullClipCoverage?: number },
): UsedRangesPlan {
  const s = tl.sources[src];
  const sourceS = s && s.fps > 0 && s.dur > 0 ? s.dur / s.fps : 0;
  const padS = opts?.padS ?? RANGE_PAD_S;
  const thresholdS = opts?.fullClipThresholdS ?? FULL_CLIP_THRESHOLD_S;
  const coverage = opts?.fullClipCoverage ?? FULL_CLIP_COVERAGE;
  const raw = rawUsedSpans(tl, src);
  if (!raw.length) return { fullClip: true, ranges: [], totalS: sourceS, sourceS };

  const padded = raw
    .map(([a, b]): [number, number] => [Math.max(0, a - padS), sourceS > 0 ? Math.min(sourceS, b + padS) : b + padS])
    .sort((x, y) => x[0] - y[0]);

  const merged: [number, number][] = [];
  for (const [a, b] of padded) {
    const last = merged.at(-1);
    if (last && a <= last[1] + 1e-6) last[1] = Math.max(last[1], b);
    else merged.push([a, b]);
  }

  let packed = 0;
  const ranges: SourceRange[] = merged.map(([a, b]) => {
    const startS = r6(a);
    const endS = r6(b);
    const entry: SourceRange = { startS, endS, packedStartS: r6(packed) };
    packed += endS - startS;
    return entry;
  });

  const totalS = r6(packed);
  const fullClip = sourceS <= 0 || sourceS <= thresholdS || totalS / sourceS >= coverage;
  return { fullClip, ranges, totalS, sourceS };
}

/** True when every raw `[startS, endS]` span is covered by at least one extracted range in `ranges`. */
export function rangesCover(ranges: readonly SourceRange[], needed: readonly [number, number][]): boolean {
  return needed.every(([a, b]) => ranges.some((r) => r.startS <= a + 0.02 && b <= r.endS + 0.02));
}

/** Maps a source timestamp (seconds) into its position inside a range-trimmed enhanced audio file (identity when full-clip). */
export function mapSourceOffset(fromS: number, ranges?: readonly SourceRange[]): number {
  if (!ranges?.length) return fromS;
  for (const r of ranges) {
    if (fromS >= r.startS - 0.05 && fromS <= r.endS + 0.05) {
      return Math.max(0, r6(r.packedStartS + Math.max(0, Math.min(r.endS - r.startS, fromS - r.startS))));
    }
  }
  // Out-of-range timestamp: clamp to the nearest packed range boundary so FFmpeg never seeks past EOF.
  let best = 0;
  let bestDist = Infinity;
  for (const r of ranges) {
    const startDist = Math.abs(fromS - r.startS);
    if (startDist < bestDist) {
      bestDist = startDist;
      best = r.packedStartS;
    }
    const endDist = Math.abs(fromS - r.endS);
    if (endDist < bestDist) {
      bestDist = endDist;
      best = r.packedStartS + (r.endS - r.startS);
    }
  }
  return Math.max(0, r6(best));
}

/**
 * Extracts and concatenates only the coalesced `ranges` from `inputFile` into a compact PCM WAV at `outFile`, using
 * fast input seeking per range so a 60-minute raw camera file never needs to be decoded whole.
 */
export async function extractUsedAudioRanges(inputFile: string, ranges: readonly SourceRange[], outFile: string): Promise<string> {
  if (!ranges.length) throw new Error("extractUsedAudioRanges requires at least one range");
  await mkdir(path.dirname(outFile), { recursive: true });
  if (ranges.length === 1) {
    const r = ranges[0]!;
    await runMediaTo(outFile, [
      "-ss", r.startS.toFixed(6),
      "-t", Math.max(0.01, r.endS - r.startS).toFixed(6),
      "-i", inputFile,
      "-vn", "-ar", "48000", "-c:a", "pcm_s16le", "-f", "wav",
    ]);
    return outFile;
  }
  const inputs = ranges.flatMap((r) => ["-ss", r.startS.toFixed(6), "-t", Math.max(0.01, r.endS - r.startS).toFixed(6), "-i", inputFile]);
  const prep = ranges.map((_, k) => `[${k}:a]aresample=48000,asetpts=PTS-STARTPTS[a${k}]`).join(";");
  const concat = `${ranges.map((_, k) => `[a${k}]`).join("")}concat=n=${ranges.length}:v=0:a=1[out]`;
  await runMediaTo(outFile, [...inputs, "-filter_complex", `${prep};${concat}`, "-map", "[out]", "-c:a", "pcm_s16le", "-f", "wav"]);
  return outFile;
}

const rangeDir = (editId: string) => path.join(editDir(editId), "voice-ranges");
const rangeMetaPath = (editId: string, sessionId: string) => path.join(rangeDir(editId), `${sessionId}.json`);
const rangeHash = (ranges: readonly SourceRange[]) => createHash("sha1").update(JSON.stringify(ranges)).digest("hex").slice(0, 10);

async function readRangeMap(editId: string, sessionId: string): Promise<SourceRange[] | undefined> {
  const raw = JSON.parse(await readFile(rangeMetaPath(editId, sessionId), "utf8").catch(() => "null")) as { ranges?: SourceRange[] } | null;
  return Array.isArray(raw?.ranges) && raw.ranges.length ? raw.ranges : undefined;
}

async function writeRangeMap(editId: string, sessionId: string, ranges: readonly SourceRange[]): Promise<void> {
  const file = rangeMetaPath(editId, sessionId);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify({ ranges }));
  await rename(`${file}.tmp`, file);
}

/** The recordings the cut's voice track plays (none when it is muted, or on a planned cut: its own render mixes its sound), in the order they first play. */
export function voiceGroups(tl: Timeline): string[] {
  if (tl.tracks.A1.mute || tl.plan) return [];
  // the intro's sound (intro.ts) is someone else's video, not one of the person's recordings
  const on = tl.tracks.A1.items.filter((i) => i.enabled !== false && i.link !== "intro" && !tl.sources[i.src]?.file && !isLocalSource(tl.sources[i.src])).sort((a, b) => a.rec - b.rec);
  return [...new Set(on.map((i) => i.src))];
}

/** The enhancer a recording plays: its own pick, else the edit's; "off" while the edit has none. */
export const pickOf = (voice: EditVoice | undefined, src: string): string => (!voice || voice.fx === "off" ? "off" : (voice.per?.[src] ?? voice.fx));
/** A recording's share of its enhanced voice: 0 while it plays as recorded. */
export const shareOf = (voice: EditVoice | undefined, src: string): number => (pickOf(voice, src) === "off" ? 0 : (voice?.mix?.[src] ?? 1));

/** The parts each voice group plays in a stem set: as recorded, then each enhancer in `fx`. */
export const stemFiles = (s: StemSet) => ["rest.m4a", ...s.groups.flatMap((g) => ["original", ...s.fx].map((f) => `${g.key}.${f}.m4a`))];

/** What makes a version's stems: its sound tracks and the edit's voice. A cut filed with another key gets none (preview.ts). */
export const stemsKey = (tl: Timeline, voice: EditVoice | undefined) => {
  const audioTracks = trackIdsOf(tl.tracks, "A");
  return createHash("sha1").update(JSON.stringify([tl.fps, ...audioTracks.map((t) => tl.tracks[t]), voice ?? null])).digest("hex");
};

export const stemsDir = (editId: string, variant: string) => path.join(editDir(editId), "stems", variant || "_");

/** One edit's session bookkeeping at a time: two versions never start two sessions for the same recording. */
const chains = new Map<string, Promise<unknown>>();
function oneAtATime<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const next = (chains.get(id) ?? Promise.resolve()).then(fn, fn);
  chains.set(id, next.catch(() => {}));
  return next;
}

export type Made = { original: string; enhanced: string; ranges?: SourceRange[] };

/**
 * The enhancer each recording's session is made with: its own pick, and for one that plays as recorded the edit's (its
 * levelled original is what Review's Off plays). shortcut: that spends one enhancer run on a recording heard as recorded;
 * level it on a computer instead if that costs too much. None while the edit has no enhancer.
 */
const sessionFx = (voice: EditVoice | undefined, src: string) => (!voice || voice.fx === "off" ? null : pickOf(voice, src) === "off" ? voice.fx : pickOf(voice, src));

/**
 * Each recording's session, started where it has none (or its old one was cancelled, refused, deleted, or trimmed to
 * ranges that no longer cover the timeline): the enhanced voices that are done, by recording and enhancer (every one
 * made for it, picked or not, so Review can offer them), and the notes of any that failed. Throws NeedsKey when a
 * picked enhancer can't run for the person (its key, its sign-in), Waiting while one is being made.
 */
async function enhanced(edit: EditMeta, actor: string, tl: Timeline, groups: string[]): Promise<{ made: Record<string, Record<string, Made>>; notes: string[] }> {
  const want = groups.flatMap((src) => (sessionFx(edit.voice, src) ? [[src, sessionFx(edit.voice, src)!] as const] : []));
  const sessions = await oneAtATime(edit.id, async () => {
    const all = readStep(edit.id, "voice") ?? {};
    const missing = [];
    for (const [src, fx] of want) {
      const id = all[src]?.[fx];
      const st = id ? (await enhanceResult(id)).status : "gone";
      const existingRanges = id ? await readRangeMap(edit.id, id) : undefined;
      const uncovered = existingRanges ? !rangesCover(existingRanges, rawUsedSpans(tl, src)) : false;
      if (st === "gone" || st === "ready" || st === "needs_key" || uncovered) missing.push([src, fx] as const);
    }
    if (!missing.length) return all;
    const rec = findUser(actor);
    if (!rec) throw new Error("The account that asked for this cut is gone");
    const user = sessionOf(rec);
    const can = usableEngines(user);
    const no = missing.find(([, fx]) => !can.includes(fx));
    if (no) throw new NeedsKey(`${fxName(no[1])} can't run for you yet: set it up in Settings, or pick another voice for this edit`);
    const files = await localFiles({ ...tl, sources: Object.fromEntries(missing.map(([src]) => [src, tl.sources[src]!])) }, undefined, true);
    for (const [src, fx] of missing) {
      const plan = usedSourceRanges(tl, src);
      let inputFile = files[src]!;
      let trimmedRanges: SourceRange[] | undefined;
      if (!plan.fullClip && plan.ranges.length > 0) {
        const trimmed = path.join(rangeDir(edit.id), `${stemKey(src)}-${rangeHash(plan.ranges)}.wav`);
        inputFile = await extractUsedAudioRanges(files[src]!, plan.ranges, trimmed);
        trimmedRanges = plan.ranges;
      }
      const id = await enhanceFile(user, `${edit.name} · ${tl.sources[src]!.name}`, inputFile, fx, edit.projectId);
      if (trimmedRanges) await writeRangeMap(edit.id, id, trimmedRanges);
      all[src] = { ...all[src], [fx]: id };
    }
    await saveStep(edit.id, "voice", all);
    return all;
  });
  const made: Record<string, Record<string, Made>> = {};
  const notes: string[] = [];
  let waiting = 0;
  for (const src of groups) {
    const needed = rawUsedSpans(tl, src);
    for (const [fx, id] of Object.entries(sessions[src] ?? {})) {
      const r = await enhanceResult(id);
      const wanted = sessionFx(edit.voice, src) === fx;
      if (r.original && r.enhanced) {
        const ranges = await readRangeMap(edit.id, id);
        if (ranges && !rangesCover(ranges, needed)) continue;
        (made[src] ??= {})[fx] = { original: r.original, enhanced: r.enhanced, ...(ranges ? { ranges } : {}) };
      } else if ((r.status === "queued" || r.status === "running") && wanted) {
        if (Date.now() - (r.createdAt ?? 0) < VOICE_WAIT_MS) waiting++;
        else notes.push(`${VOICE_NOTE}${fxName(fx)} has not finished ${tl.sources[src]!.name} after hours, so it plays as recorded (the Audio Enhancer goes on with it)`);
      } else if (wanted && r.status === "error") {
        const why = plainWhy(r.error);
        notes.push(`${VOICE_NOTE}${fxName(fx)} could not enhance ${tl.sources[src]!.name}${why ? ` (${why})` : ""}, so it plays as recorded: pick the voice again to try again`);
      }
    }
  }
  if (waiting) throw new Waiting(20, `Enhancing the voice: ${waiting} recording${waiting === 1 ? "" : "s"} left`);
  return { made, notes };
}

/** The sessions of an edit's voices that failed, forgotten: picking a voice again makes them anew. */
export async function forgetFailed(editId: string): Promise<void> {
  await oneAtATime(editId, async () => {
    const all = readStep(editId, "voice");
    if (!all) return;
    for (const fxs of Object.values(all)) for (const [fx, id] of Object.entries(fxs)) if ((await enhanceResult(id)).status === "error") delete fxs[fx];
    await saveStep(editId, "voice", all);
  });
}

const evalGainKeyAt = (sorted: Key[], f: number): number => {
  if (!sorted.length) return 0;
  if (f < sorted[0]![0]) return sorted[0]![1];
  for (let idx = 0; idx < sorted.length - 1; idx++) {
    const [f0, v0, how] = sorted[idx]!;
    const [f1, v1] = sorted[idx + 1]!;
    if (f < f1) {
      if (how === "hold" || f1 <= f0) return v0;
      const u = Math.max(0, Math.min(1, (f - f0) / (f1 - f0)));
      const curve = how === "linear" ? u : u * u * (3 - 2 * u);
      return v0 + (v1 - v0) * curve;
    }
  }
  return sorted[sorted.length - 1]![1];
};

export const meanKeyGainDb = (keys: Key[], startSf: number, endSf: number): number => {
  const sorted = keys.filter(([f, v]) => Number.isFinite(f) && Number.isFinite(v)).sort((a, b) => a[0] - b[0]);
  if (!sorted.length) return 0;
  if (sorted.length === 1 || !Number.isFinite(startSf) || !Number.isFinite(endSf) || endSf <= startSf) {
    return evalGainKeyAt(sorted, Number.isFinite(startSf) ? startSf : sorted[0]![0]);
  }
  const pts = [startSf];
  for (const [f] of sorted) {
    if (f > startSf && f < endSf && f > pts[pts.length - 1]!) pts.push(f);
  }
  pts.push(endSf);
  let area = 0;
  const firstF = sorted[0]![0];
  const lastF = sorted[sorted.length - 1]![0];
  for (let idx = 0; idx < pts.length - 1; idx++) {
    const a = pts[idx]!;
    const b = pts[idx + 1]!;
    const w = b - a;
    if (a < firstF) {
      area += sorted[0]![1] * w;
      continue;
    }
    if (a >= lastF) {
      area += sorted[sorted.length - 1]![1] * w;
      continue;
    }
    // Active segment [f0, f1) containing [a, b): right-continuous at f0.
    let segIdx = sorted.length - 2;
    for (let j = 0; j < sorted.length - 1; j++) {
      if (a < sorted[j + 1]![0]) {
        segIdx = j;
        break;
      }
    }
    const [f0, v0, how] = sorted[segIdx]!;
    const [f1, v1] = sorted[segIdx + 1]!;
    if (how === "hold" || f1 <= f0) {
      area += v0 * w;
      continue;
    }
    const evalSeg = (t: number) => {
      const u = Math.max(0, Math.min(1, (t - f0) / (f1 - f0)));
      const curve = how === "linear" ? u : u * u * (3 - 2 * u);
      return v0 + (v1 - v0) * curve;
    };
    area += ((evalSeg(a) + 4 * evalSeg((a + b) / 2) + evalSeg(b)) / 6) * w;
  }
  return area / (endSf - startSf);
};

/** A clip of a sound track as a part lays it: in seconds, from `file` (mapping offsets when `file` is range-trimmed). */
const clipOf = (
  tl: Timeline,
  i: Item,
  file: string,
  ranges?: readonly SourceRange[],
  maxDurS?: number,
  opts?: { skipNormDb?: boolean; dynamicKeys?: boolean },
): StemClip => {
  const spd = typeof i.speed === "number" && Number.isFinite(i.speed) && i.speed > 0 ? i.speed : 1;
  const srcFps = tl.sources[i.src]!.fps || tl.fps;
  let from = Math.max(0, mapSourceOffset(i.in / srcFps, ranges));
  let dur = Math.max(0.01, i.len / tl.fps);
  if (maxDurS !== undefined && Number.isFinite(maxDurS) && maxDurS > 0) {
    from = Math.min(from, Math.max(0, r6(maxDurS - 0.01)));
    const availTimelineS = Math.max(0.01, (maxDurS - from) / spd);
    dur = Math.min(dur, r6(availTimelineS));
  }
  const fadeIn = i.fade_in ? Math.min(i.fade_in / tl.fps, dur) : 0;
  const fadeOut = i.fade_out ? Math.min(i.fade_out / tl.fps, dur) : 0;
  const ext = i as Item & { gain_db?: number; norm_db?: number; keys?: Partial<Record<KeyProp, Key[]>> };
  const normDb = opts?.skipNormDb ? 0 : typeof ext.norm_db === "number" && Number.isFinite(ext.norm_db) ? ext.norm_db : 0;
  const gainKeys = ext.keys?.gain_db?.filter(([f, v]) => Number.isFinite(f) && Number.isFinite(v));
  if (opts?.dynamicKeys && gainKeys?.length) {
    const roundedNorm = Math.round(normDb * 1e4) / 1e4;
    return {
      file,
      at: i.rec / tl.fps,
      from,
      dur,
      ...(spd !== 1 ? { speed: spd } : {}),
      ...(Math.abs(roundedNorm) > 1e-4 ? { normDb: roundedNorm } : {}),
      gainKeys,
      inFrame: i.in,
      srcFps,
      ...(fadeIn > 0 ? { fadeIn } : {}),
      ...(fadeOut > 0 ? { fadeOut } : {}),
    };
  }
  const baseDb = gainKeys?.length
    ? meanKeyGainDb(gainKeys, i.in, i.in + dur * spd * srcFps)
    : typeof i.gainDb === "number" && Number.isFinite(i.gainDb)
      ? i.gainDb
      : typeof ext.gain_db === "number" && Number.isFinite(ext.gain_db)
        ? ext.gain_db
        : 0;
  const totalGainDb = Math.round((baseDb + normDb) * 1e4) / 1e4;
  return {
    file,
    at: i.rec / tl.fps,
    from,
    dur,
    ...(spd !== 1 ? { speed: spd } : {}),
    ...(Math.abs(totalGainDb) > 1e-4 ? { gainDb: totalGainDb } : {}),
    ...(fadeIn > 0 ? { fadeIn } : {}),
    ...(fadeOut > 0 ? { fadeOut } : {}),
  };
};

/**
 * What the stems task makes for this cut: per recording a part as recorded and one per enhancer made (the edit's slot
 * plays the recording's own pick), the rest (music and sound effects), and the mix the cut plays. Null when a recording
 * of the cut has no enhanced voice yet (nothing to choose between).
 */
export async function stemsPlan(edit: EditMeta, variant: string, tl: Timeline, groups: string[], made: Record<string, Record<string, Made>>): Promise<StemsInput | null> {
  if (!groups.length || groups.some((src) => !made[src] || !Object.keys(made[src]!).length)) return null;
  const voice = edit.voice?.fx && edit.voice.fx !== "off" ? edit.voice.fx : "off";
  const fx = [...new Set(groups.flatMap((src) => Object.keys(made[src]!)))].sort((a, b) => Number(b === voice) - Number(a === voice) || a.localeCompare(b));
  const files: Record<string, string> = {};
  const name = (p: string) => Object.keys(files).find((k) => files[k] === p) ?? ((files[`f${Object.keys(files).length}`] = p), `f${Object.keys(files).length - 1}`);
  const on = (i: Item) => i.enabled !== false;
  const durationCache = new Map<string, Promise<number | undefined>>();
  const durationOf = async (filePath: string, ranges?: readonly SourceRange[]): Promise<number | undefined> => {
    let p = durationCache.get(filePath);
    if (!p) {
      p = probe(filePath)
        .then((info) => (Number.isFinite(info.duration) && info.duration > 0 ? info.duration : undefined))
        .catch(() => undefined);
      durationCache.set(filePath, p);
    }
    const probed = await p;
    const packed = ranges?.length
      ? ranges.reduce((max, r) => Math.max(max, r.packedStartS + (r.endS - r.startS)), 0)
      : undefined;
    if (probed !== undefined && packed !== undefined) return Math.min(probed, packed);
    return probed ?? packed;
  };
  const parts: StemsInput["parts"] = [];
  const mix: StemsInput["mix"] = {};
  for (const src of groups) {
    const key = stemKey(src);
    const needed = rawUsedSpans(tl, src);
    const pick = pickOf(edit.voice, src);
    const origEntry =
      (pick !== "off" ? made[src]![pick] : undefined) ??
      (voice !== "off" ? made[src]![voice] : undefined) ??
      Object.values(made[src]!).find((m) => !m.ranges || rangesCover(m.ranges, needed)) ??
      Object.values(made[src]!)[0]!;
    const original = origEntry.original;
    const items = tl.tracks.A1.items.filter((i) => on(i) && i.src === src && i.link !== "intro");
    for (const f of ["original", ...fx]) {
      // the edit's slot plays what this recording itself picked; an enhancer it has none of is the recording as it is
      const which = f === voice ? pick : f;
      const chosen = f === "original" || which === "off" ? undefined : made[src]![which];
      const file = chosen?.enhanced ?? original;
      const ranges = chosen ? chosen.ranges : origEntry.ranges;
      const maxDurS = await durationOf(file, ranges);
      // Both `source.m4a` and `enhanced.m4a` from the Audio Enhancer are already normalized to -15 LUFS, so skip raw-mic `norm_db`.
      parts.push({ name: `${key}.${f}.m4a`, clips: items.map((i) => clipOf(tl, i, name(file), ranges, maxDurS, { skipNormDb: true, dynamicKeys: true })) });
    }
    mix[`${key}.original.m4a`] = 1 - shareOf(edit.voice, src);
    if (voice !== "off") mix[`${key}.${voice}.m4a`] = shareOf(edit.voice, src);
  }
  // the rest: music, sound effects (A2..A9), and an intro's own sound as it is (intro.ts)
  const audioOverlays = trackIdsOf(tl.tracks, "A", true);
  const rest = [
    ...(tl.tracks.A1.mute ? [] : tl.tracks.A1.items.filter((i) => on(i) && i.link === "intro")),
    ...audioOverlays.filter((t) => !tl.tracks[t]?.mute).flatMap((t) => (tl.tracks[t]?.items ?? []).filter(on)),
  ];
  const local = rest.length ? await localFiles({ ...tl, sources: Object.fromEntries(rest.map((i) => [i.src, tl.sources[i.src]!])) }, edit.id, true) : {};
  parts.push({ name: "rest.m4a", clips: rest.map((i) => clipOf(tl, i, name(local[i.src]!), undefined, undefined, { dynamicKeys: true })) });
  mix["rest.m4a"] = 1;
  const secs = cutEnd(tl) / tl.fps;
  const set: StemSet = { groups: groups.map((src) => ({ key: stemKey(src), label: tl.sources[src]!.name, mix: shareOf(edit.voice, src) })), fx, voice, duration: secs };
  return { edit: edit.id, variant, key: stemsKey(tl, edit.voice), secs, parts, mix, files, set, targetLufs: STEMS_TARGET_LUFS };
}

/** The stems task's files, on the server: the version's stems folder replaced whole, its manifest (stems.json) written last. */
export async function keepStems(input: StemsInput, files: Record<string, string>): Promise<void> {
  const dir = stemsDir(input.edit, input.variant);
  const tmp = `${dir}.tmp-${process.pid}`;
  await rm(tmp, { recursive: true, force: true });
  await mkdir(tmp, { recursive: true });
  for (const [name, at] of Object.entries(files)) await rename(at, path.join(tmp, name));
  await writeFile(path.join(tmp, "stems.json"), JSON.stringify({ set: input.set, key: input.key }));
  await rm(dir, { recursive: true, force: true });
  await rename(tmp, dir);
}

/** The version's stems when they were made from this cut and the edit's voice now, else null. */
export async function stemsFor(edit: Pick<EditMeta, "id" | "voice">, variant: string, tl: Timeline): Promise<{ dir: string; set: StemSet; key: string } | null> {
  const dir = stemsDir(edit.id, variant);
  const got = JSON.parse(await readFile(path.join(dir, "stems.json"), "utf8").catch(() => "null")) as { set: StemSet; key: string } | null;
  return got && got.key === stemsKey(tl, edit.voice) ? { dir, set: got.set, key: got.key } : null;
}

/** Review's stems folder filled from the version's own (linked where the disk allows, else copied). */
export async function fileStems(edit: EditMeta, variant: string, tl: Timeline, assetId: string, n: number): Promise<void> {
  const stems = await stemsFor(edit, variant, tl);
  if (!stems) return;
  const { copyFile, link } = await import("node:fs/promises");
  await attachStems(assetId, n, stems.set, async (dir) => {
    for (const f of stemFiles(stems.set)) await link(path.join(stems.dir, f), path.join(dir, f)).catch(() => copyFile(path.join(stems.dir, f), path.join(dir, f)));
  });
}

/**
 * The parts made, or being made: done when the version's stems are this cut's; else the task is started (or one under way
 * for this cut waited for: Waiting), and a failed one is said in a note, the cut going on with the sound it renders.
 */
async function stems(edit: EditMeta, variant: string, tl: Timeline, plan: StemsInput | null, actor: string): Promise<string[]> {
  const ref = `${edit.id}:${variant}`;
  if (!plan) {
    await rm(stemsDir(edit.id, variant), { recursive: true, force: true });
    return [];
  }
  if (await stemsFor(edit, variant, tl)) return [];
  const t = taskFor(STEMS_TASK, ref);
  const same = (t?.input as StemsInput | null)?.key === plan.key;
  if (t && same && (t.state === "queued" || t.state === "running")) throw new Waiting(20, taskWaitLine(t) ?? t.line ?? "Making the voice parts");
  if (t && same && t.state === "failed") {
    dropTask(STEMS_TASK, ref);
    const why = plainWhy(t.error);
    return [`${VOICE_NOTE}its parts for Review's voice controls could not be made${why ? ` (${why})` : ""}, so it plays as rendered`];
  }
  if (t) dropTask(STEMS_TASK, ref);
  const got = await startTask<StemsInput, null>(STEMS_TASK, ref, actor, edit.workspaceId, plan);
  if (got.state === "queued") throw new Waiting(20, got.line ?? "Making the voice parts");
  return [];
}

/**
 * The edit has something for the sound step: a voice picked, voices made before (Review offers them), a bed asked for
 * (bed.ts), or the library's sound effects. Any other edit goes from post straight to its preview, as it always did.
 */
export function soundDue(e: Partial<Pick<EditMeta, "id" | "voice" | "song" | "brief" | "bundle" | "plan">>): boolean {
  if ((e.voice && (e.voice.fx !== "off" || Object.keys(e.voice.per ?? {}).length)) || (e.id && Object.keys(readStep(e.id, "voice") ?? {}).length)) return true;
  return !e.plan && (!!e.song || asksMusic(e.brief ?? "") || e.bundle?.sfxSet === "library");
}

export async function soundStep({ edit, job, variant, signal }: StepContext): Promise<void> {
  if (!variant) return;
  let d = readDraft(edit.id, variant);
  if (!d) throw new Error(`Draft ${variant} first`);
  if (!d.timeline.plan && !edit.plan && edit.bundle?.sfxSet === "library" && edit.policy?.sfxStyle !== "none") {
    const lib = (libraryDb().prepare("SELECT a.library_id FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?").get(edit.sources[0] ?? "") as { library_id: string } | undefined)?.library_id;
    if (lib) await hydrateSoundOnsets(lib).catch(() => {});
  }
  let songLufs: number | undefined;
  if (!d.timeline.plan && !edit.plan && !d.timeline.tracks.A2.items.length) {
    const song = bedSong(edit);
    if (song) {
      const cached = await readCachedSourceLufs({ ...d.timeline, tracks: { ...d.timeline.tracks, A2: { name: "Music", items: [{ src: song.src.versionId, in: 0, len: 1, rec: 0 }] } } }).catch(
        (): Record<string, number> => ({}),
      );
      songLufs = cached[song.src.versionId];
    }
  }
  const laid = laySound(edit, d, songLufs !== undefined ? { songLufs } : undefined);
  const ai = `${AI_NOTE} (sound)`;
  if (laid !== d) await saveDraft(edit.id, variant, (d = { ...d, ...laid, notes: [...laid.notes.filter((n) => n !== ai), ai] }));
  const tl = d.timeline;
  const groups = voiceGroups(tl);
  const { made, notes } = groups.length ? await enhanced(edit, job.actor!, tl, groups) : { made: {}, notes: [] };
  if (signal.aborted) return;
  notes.push(...(await stems(edit, variant, tl, await stemsPlan(edit, variant, tl, groups, made), job.actor!)));
  // the app's own Voice step cleaned the recording; an enhancer picked works from the recording itself
  if (pickOf(edit.voice, groups[0] ?? "") !== "off" && edit.steps?.some((s) => s.id === "voice")) notes.push(`${VOICE_NOTE}${fxName(edit.voice!.fx)} works from the recording itself, in place of the Voice step's clean-up`);
  const next = [...d.notes.filter((n) => !n.startsWith(VOICE_NOTE)), ...notes];
  if (next.join("\n") !== d.notes.join("\n")) await saveDraft(edit.id, variant, { ...d, notes: next });
  // the voice was changed while this ran: make it again with the new one (the queue keeps no second job of a running one)
  const now = readEdit(edit.id);
  if (now && JSON.stringify(now.voice ?? null) !== JSON.stringify(edit.voice ?? null)) throw new Waiting(1, "The voice changed: making it again");
}
