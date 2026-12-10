import type { Item, Timeline, Track } from "../../contracts/editor";
import { trackIdsOf } from "../../contracts/editor";
import { libraryDb } from "../library/db";
import { readLoud } from "./analyze";
import { hasIntentionalVoiceAttenuation, VOICE_TARGET_LUFS, voiceBusGainDb } from "./audio-bus";
import { isSpeechTrack, speechSpansOf } from "./bed";
import { looksLikeMusicClip } from "./sfx";
import type { SourceSound } from "./sound";

/** Blocks a second in a measured source (`work/tasks/loudness.ts`): block i covers [i / 10, i / 10 + 0.4] s. */
const BLOCKS_PER_S = 10;

const energyToLufs = (e: number): number => (e > 0 ? -0.691 + 10 * Math.log10(e) : -Infinity);
const lufsToEnergy = (l: number): number => 10 ** ((l + 0.691) / 10);
const round1 = (n: number): number => Math.round(n * 10) / 10;

const fmtDb = (n: number): string => {
  const r = round1(n);
  return `${r > 0 ? "+" : ""}${r.toFixed(1).replace(/\.0$/, "")}`;
};

const fmtLufs = (n: number): string => `${round1(n).toFixed(1)} LUFS`;

type RichAudioItem = Item & {
  gain_db?: number;
  norm_db?: number;
  fade_in?: number;
  fade_out?: number;
  keys?: { gain_db?: [number, number, string?][] };
};

/** Decodes base64 little-endian float32 BS.1770 400 ms block energies (`SourceSound.blocks`). */
export function decodeLoudnessBlocks(b64: string): Float32Array {
  const buf = Buffer.from(b64, "base64");
  const len = Math.floor(buf.byteLength / 4);
  if (len <= 0) return new Float32Array(0);
  if (buf.byteOffset % 4 === 0) {
    return new Float32Array(buf.buffer, buf.byteOffset, len);
  }
  const copy = new Uint8Array(len * 4);
  copy.set(buf.subarray(0, len * 4));
  return new Float32Array(copy.buffer);
}

/** Exact BS.1770-4 two-stage gated integrated loudness (LUFS) of 400 ms block energies; `-Infinity` in silence. */
export function gatedLufs(blocks: ArrayLike<number>): number {
  const abs = lufsToEnergy(-70);
  let e = 0;
  let n = 0;
  for (let i = 0; i < blocks.length; i++) {
    const v = blocks[i]!;
    if (v >= abs) {
      e += v;
      n++;
    }
  }
  if (!n) return -Infinity;
  const rel = lufsToEnergy(energyToLufs(e / n) - 10);
  let e2 = 0;
  let n2 = 0;
  for (let i = 0; i < blocks.length; i++) {
    const v = blocks[i]!;
    if (v >= abs && v >= rel) {
      e2 += v;
      n2++;
    }
  }
  return n2 ? energyToLufs(e2 / n2) : -Infinity;
}

/** Extracts 400 ms block energies overlapping source seconds `[fromS, fromS + durS]`. */
export function blocksInRange(blocks: ArrayLike<number>, fromS: number, durS: number): number[] {
  if (!blocks.length || durS <= 0) return [];
  const i0 = Math.max(0, Math.ceil(fromS * BLOCKS_PER_S - 1e-9));
  const i1 = Math.min(blocks.length - 1, Math.floor((fromS + durS - 0.4) * BLOCKS_PER_S + 1e-9));
  const out: number[] = [];
  for (let i = i0; i <= i1; i++) out.push(blocks[i]!);
  if (out.length) return out;
  // Short or boundary-straddling clip: fall back to the nearest block overlapping [fromS, fromS + durS]
  const nearest = Math.max(0, Math.min(blocks.length - 1, Math.floor(fromS * BLOCKS_PER_S)));
  const blockStart = nearest / BLOCKS_PER_S;
  if (blockStart < fromS + durS && blockStart + 0.4 > fromS) {
    out.push(blocks[nearest]!);
  }
  return out;
}

/** Extracts static gain, normalization offset, ducking keyframe range, and fades from an audio timeline item. */
export interface ClipGainInfo {
  gainDb: number;
  normDb: number;
  minEffectiveDb: number;
  maxEffectiveDb: number;
  ducked: boolean;
  fadeInS?: number;
  fadeOutS?: number;
}

export function clipGainInfo(item: Item, fps: number): ClipGainInfo {
  const rich = item as RichAudioItem;
  const baseRaw =
    typeof rich.gainDb === "number" && Number.isFinite(rich.gainDb)
      ? rich.gainDb
      : typeof rich.gain_db === "number" && Number.isFinite(rich.gain_db)
        ? rich.gain_db
        : 0;
  const normDb = typeof rich.norm_db === "number" && Number.isFinite(rich.norm_db) ? rich.norm_db : 0;
  const keyVals = (rich.keys?.gain_db ?? [])
    .map((k) => k?.[1])
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  let minEffectiveDb = baseRaw + normDb;
  let maxEffectiveDb = baseRaw + normDb;
  let ducked = false;
  if (keyVals.length > 0) {
    const lo = Math.min(...keyVals);
    const hi = Math.max(...keyVals);
    minEffectiveDb = lo + normDb;
    maxEffectiveDb = hi + normDb;
    ducked = hi - lo >= 1;
  }
  const safeFps = fps > 0 ? fps : 30;
  const fadeInS = typeof rich.fade_in === "number" && rich.fade_in > 0 ? round1(rich.fade_in / safeFps) : undefined;
  const fadeOutS = typeof rich.fade_out === "number" && rich.fade_out > 0 ? round1(rich.fade_out / safeFps) : undefined;
  return {
    gainDb: baseRaw,
    normDb,
    minEffectiveDb,
    maxEffectiveDb,
    ducked,
    ...(fadeInS !== undefined ? { fadeInS } : {}),
    ...(fadeOutS !== undefined ? { fadeOutS } : {}),
  };
}

/** Measured raw source loudness (LUFS) over the exact source span played by `item`, or null when unavailable/silent. */
export function clipSourceLufs(
  tl: Timeline,
  item: Item,
  decoded: ReadonlyMap<string, Float32Array>,
  sound: Readonly<Record<string, SourceSound>>,
): number | null {
  const fps = tl.fps > 0 ? tl.fps : 30;
  const src = tl.sources[item.src];
  const sfps = src?.fps && src.fps > 0 ? src.fps : fps;
  const spd = typeof item.speed === "number" && Number.isFinite(item.speed) && item.speed > 0 ? item.speed : 1;
  const fromS = Math.max(0, item.in / sfps);
  const durS = Math.max(0, (item.len / fps) * spd);
  const blocks = decoded.get(item.src);
  if (blocks && blocks.length > 0) {
    const slice = blocksInRange(blocks, fromS, durS);
    const l = gatedLufs(slice);
    if (Number.isFinite(l)) return round1(l);
  }
  const info = sound[item.src];
  if (typeof info?.shortLufs === "number" && Number.isFinite(info.shortLufs)) {
    return round1(info.shortLufs);
  }
  return null;
}

/** Decodes every `SourceSound.blocks` entry once for fast per-clip and per-track lookup. */
export function decodeSoundMap(sound: Readonly<Record<string, SourceSound>>): Map<string, Float32Array> {
  const out = new Map<string, Float32Array>();
  for (const [id, info] of Object.entries(sound)) {
    if (typeof info?.blocks === "string" && info.blocks.length > 0) {
      out.set(id, decodeLoudnessBlocks(info.blocks));
    }
  }
  return out;
}

/** Compact bracket annotation for one audio clip in `editor_view`, e.g. `[gain -22..-10 dB ducked, src -9.0 → plays -31.0..-19.0 LUFS]`. */
export function formatAudioClipTag(
  tl: Timeline,
  item: Item,
  decoded: ReadonlyMap<string, Float32Array>,
  sound: Readonly<Record<string, SourceSound>>,
): string {
  const g = clipGainInfo(item, tl.fps);
  const parts: string[] = [];
  if (g.ducked) {
    parts.push(`gain ${fmtDb(g.minEffectiveDb)}..${fmtDb(g.maxEffectiveDb)} dB ducked`);
  } else {
    const total = g.minEffectiveDb;
    if (Math.abs(g.normDb) >= 0.05) {
      parts.push(`gain ${fmtDb(total - g.normDb)} dB + norm ${fmtDb(g.normDb)} dB`);
    } else if (Math.abs(total) >= 0.05) {
      parts.push(`gain ${fmtDb(total)} dB`);
    } else {
      parts.push("0 dB");
    }
  }
  if (g.fadeInS || g.fadeOutS) {
    parts.push(`fade ${g.fadeInS ?? 0}s/${g.fadeOutS ?? 0}s`);
  }
  const srcLufs = clipSourceLufs(tl, item, decoded, sound);
  const info = sound[item.src];
  if (srcLufs !== null) {
    if (g.ducked) {
      const lo = round1(srcLufs + g.minEffectiveDb);
      const hi = round1(srcLufs + g.maxEffectiveDb);
      parts.push(`src ${srcLufs.toFixed(1)} → plays ${lo.toFixed(1)}..${hi.toFixed(1)} LUFS`);
    } else {
      const plays = round1(srcLufs + g.minEffectiveDb);
      parts.push(`src ${srcLufs.toFixed(1)} → plays ${plays.toFixed(1)} LUFS`);
    }
  } else if (info?.line) {
    parts.push("measuring…");
  }
  return `[${parts.join(", ")}]`;
}

function overlapsAny(a0: number, a1: number, spans: readonly [number, number][]): boolean {
  for (const [b0, b1] of spans) {
    if (a0 < b1 && b0 < a1) return true;
  }
  return false;
}

function itemEnergySlice(
  tl: Timeline,
  it: Item,
  decoded: ReadonlyMap<string, Float32Array>,
  sound: Readonly<Record<string, SourceSound>>,
  fps: number,
): number[] {
  const src = tl.sources[it.src];
  const sfps = src?.fps && src.fps > 0 ? src.fps : fps;
  const spd = typeof it.speed === "number" && Number.isFinite(it.speed) && it.speed > 0 ? it.speed : 1;
  const fromS = Math.max(0, it.in / sfps);
  const durS = Math.max(0, (it.len / fps) * spd);
  const blocks = decoded.get(it.src);
  if (blocks && blocks.length > 0) {
    const slice = blocksInRange(blocks, fromS, durS);
    if (slice.length) return slice;
  }
  const info = sound[it.src];
  if (typeof info?.shortLufs === "number" && Number.isFinite(info.shortLufs)) {
    return [lufsToEnergy(info.shortLufs)];
  }
  return [];
}

/**
 * Builds the `Sound:` mix readout lines for `editor_view`: per-track measured playing LUFS,
 * A1 render voice-bus auto-calibration projection toward -16 LUFS, and concrete balance warnings
 * whenever an overlapping non-speech track sits too close to or louder than voice.
 */
export function summarizeTimelineSound(
  tl: Timeline,
  sound: Readonly<Record<string, SourceSound>>,
  decoded: ReadonlyMap<string, Float32Array>,
  window?: { fromS: number; toS: number },
): string[] {
  const fps = tl.fps > 0 ? tl.fps : 30;
  const audioTrackIds = trackIdsOf(tl.tracks, "A");
  const speechSpans = speechSpansOf(tl);

  // Render calibrates A1 once across the entire track, so always compute the voice-bus gain unwindowed.
  const fullA1Blocks: number[] = [];
  if (tl.tracks.A1 && !tl.tracks.A1.mute) {
    for (const it of tl.tracks.A1.items) {
      if (it.enabled === false || it.len <= 0) continue;
      const g = clipGainInfo(it, fps);
      const scale = 10 ** (g.maxEffectiveDb / 10);
      for (const e of itemEnergySlice(tl, it, decoded, sound, fps)) fullA1Blocks.push(e * scale);
    }
  }
  const fullA1Played = gatedLufs(fullA1Blocks);
  const a1BusGain = Number.isFinite(fullA1Played)
    ? voiceBusGainDb(fullA1Played, VOICE_TARGET_LUFS, { respectAttenuation: hasIntentionalVoiceAttenuation(tl) })
    : 0;

  type TrackStat = {
    id: string;
    name: string;
    clips: number;
    rawBlocks: number[];
    playedBlocks: number[];
    duckedBlocks: number[];
    anyDucked: boolean;
    isSpeech: boolean;
    isBed: boolean;
    overlapsSpeech: boolean;
    measuring: boolean;
  };

  const stats: TrackStat[] = [];
  let anyMeasuring = false;

  for (const tid of audioTrackIds) {
    const tr = tl.tracks[tid];
    if (!tr || tr.mute || !tr.items.length) continue;
    const items = tr.items.filter((it) => {
      if (it.enabled === false || it.len <= 0) return false;
      if (!window) return true;
      return (it.rec + it.len) / fps > window.fromS && it.rec / fps < window.toS;
    });
    if (!items.length) continue;

    const isSpeech = isSpeechTrack(tid, tr as Track & { role?: string; speech?: boolean; tags?: string[] });
    const rawBlocks: number[] = [];
    const playedBlocks: number[] = [];
    const duckedBlocks: number[] = [];
    let anyDucked = false;
    let isBed = tid === "A2";
    let overlapsSpeech = false;
    let measuring = false;

    for (const it of items) {
      if (!isSpeech && overlapsAny(it.rec, it.rec + it.len, speechSpans)) {
        overlapsSpeech = true;
      }
      if (!isBed && !isSpeech) {
        const durS = it.len / fps;
        if (durS >= 4 || looksLikeMusicClip(tl.sources[it.src], { hintParts: [it.src], durS })) {
          isBed = true;
        }
      }
      const g = clipGainInfo(it, fps);
      if (g.ducked) anyDucked = true;

      const info = sound[it.src];
      if (info?.line && !decoded.get(it.src)?.length && typeof info.shortLufs !== "number") {
        measuring = true;
        anyMeasuring = true;
      }

      const slice = itemEnergySlice(tl, it, decoded, sound, fps);
      if (!slice.length) continue;

      const playScale = 10 ** (g.maxEffectiveDb / 10);
      const duckScale = 10 ** (g.minEffectiveDb / 10);
      for (const e of slice) {
        rawBlocks.push(e);
        playedBlocks.push(e * playScale);
        duckedBlocks.push(e * duckScale);
      }
    }

    stats.push({
      id: tid,
      name: tr.name || tid,
      clips: items.length,
      rawBlocks,
      playedBlocks,
      duckedBlocks,
      anyDucked,
      isSpeech,
      isBed,
      overlapsSpeech,
      measuring,
    });
  }

  if (!stats.length) return [];

  const a1 = stats.find((s) => s.id === "A1");
  const a1Played = a1 ? gatedLufs(a1.playedBlocks) : -Infinity;
  const a1Rendered = Number.isFinite(a1Played)
    ? round1(a1Played + a1BusGain)
    : Number.isFinite(fullA1Played)
      ? round1(fullA1Played + a1BusGain)
      : null;

  const trackLines: string[] = [];
  const warnings: string[] = [];

  for (const s of stats) {
    const played = gatedLufs(s.playedBlocks);
    const ducked = gatedLufs(s.duckedBlocks);
    const raw = gatedLufs(s.rawBlocks);

    if (s.id === "A1") {
      if (Number.isFinite(played)) {
        const busNote =
          Math.abs(a1BusGain) >= 0.5
            ? ` → render voice bus ${fmtDb(a1BusGain)} dB → ${fmtLufs(a1Rendered!)}`
            : ` (render ~${fmtLufs(a1Rendered!)})`;
        const rawNote = Number.isFinite(raw) && Math.abs(raw - played) >= 0.5 ? `raw ${fmtLufs(raw)}, ` : "";
        trackLines.push(`${s.id} ("${s.name}"): ${rawNote}clips ${fmtLufs(played)}${busNote}`);
      } else if (s.measuring) {
        trackLines.push(`${s.id} ("${s.name}"): measuring loudness…`);
      }
      continue;
    }

    if (!Number.isFinite(played)) {
      if (s.measuring) trackLines.push(`${s.id} ("${s.name}"): measuring loudness…`);
      continue;
    }

    const underSpeech = s.anyDucked && Number.isFinite(ducked) ? round1(ducked) : round1(played);
    const levelText =
      s.anyDucked && Number.isFinite(ducked) && Math.abs(played - ducked) >= 0.5
        ? `plays ${fmtLufs(ducked)} ducked / ${fmtLufs(played)} open`
        : `plays ${fmtLufs(played)}`;

    let relNote = "";
    if (s.isSpeech) {
      relNote = " (speech)";
    } else if (a1Rendered !== null && s.overlapsSpeech) {
      const underLu = round1(a1Rendered - underSpeech);
      relNote =
        underLu >= 0
          ? ` (${underLu.toFixed(1)} LU under voice)`
          : ` (${Math.abs(underLu).toFixed(1)} LU LOUDER than voice!)`;
      if (s.isBed && underLu < 8) {
        const suggestedDelta = round1(a1Rendered - 15 - underSpeech);
        warnings.push(
          `Balance warning: ${s.id} ("${s.name}") plays at ${fmtLufs(underSpeech)} over speech while A1 voice renders at ${fmtLufs(a1Rendered)} (${underLu >= 0 ? `only ${underLu.toFixed(1)} LU below voice` : `${Math.abs(underLu).toFixed(1)} LU louder than voice`}) — music/beds under voice should sit ~14–18 LU below voice (about ${fmtDb(suggestedDelta)} dB change).`,
        );
      } else if (!s.isBed && underLu < 0) {
        const suggestedDelta = round1(a1Rendered - 6 - underSpeech);
        warnings.push(
          `Balance warning: ${s.id} ("${s.name}") SFX plays at ${fmtLufs(underSpeech)} over speech while A1 voice renders at ${fmtLufs(a1Rendered)} (${Math.abs(underLu).toFixed(1)} LU louder than voice) — SFX over speech should sit ~4–8 LU below voice (about ${fmtDb(suggestedDelta)} dB change).`,
        );
      }
    }
    trackLines.push(`${s.id} ("${s.name}"): ${levelText}${relNote}`);
  }

  if (!trackLines.length && !anyMeasuring) return [];

  const out: string[] = [];
  if (trackLines.length) {
    out.push(`Sound mix (measured LUFS; higher = louder; render calibrates A1 voice bus to ${VOICE_TARGET_LUFS} LUFS before mixing A2..A9): ${trackLines.join(" | ")}`);
  }
  for (const w of warnings) out.push(`- ${w}`);
  if (anyMeasuring) {
    out.push(`- Some audio sources are being measured right now — call editor_view again in a few seconds for their measured LUFS.`);
  }
  return out;
}

/**
 * Server-side fast reader of already-cached source loudness (LUFS) for `tl`'s audio sources (`readLoud` + probe `activeRmsDbfs` fallback).
 * Never queues remote work or blocks on an offline computer; unmeasured sources are simply omitted.
 */
export async function readCachedSourceLufs(tl: Timeline): Promise<Record<string, number>> {
  const ids = new Set<string>();
  for (const tid of trackIdsOf(tl.tracks, "A")) {
    for (const it of tl.tracks[tid]?.items ?? []) {
      if (it.src) ids.add(it.src);
    }
  }
  if (!ids.size) return {};

  const out: Record<string, number> = {};
  let probeStmt: ReturnType<ReturnType<typeof libraryDb>["prepare"]> | null = null;
  for (const id of ids) {
    try {
      const blocks = await readLoud(id);
      if (blocks && blocks.length > 0) {
        const l = gatedLufs(blocks);
        if (Number.isFinite(l)) {
          out[id] = round1(l);
          continue;
        }
      }
      // Short clip or unmeasured full blocks: fall back to probe activeRmsDbfs if present in DB
      probeStmt ??= libraryDb().prepare("SELECT probe FROM asset_versions WHERE id = ?");
      const row = probeStmt.get(id) as { probe: string | null } | undefined;
      if (row?.probe) {
        const p = JSON.parse(row.probe) as { activeRmsDbfs?: number };
        if (typeof p.activeRmsDbfs === "number" && Number.isFinite(p.activeRmsDbfs)) {
          out[id] = round1(p.activeRmsDbfs);
        }
      }
    } catch {
      /* unmeasured or unavailable source: fall back to preset defaults */
    }
  }
  return out;
}
