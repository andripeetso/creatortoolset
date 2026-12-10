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
 * Fetches `/api/editor/sound` in chunks of 50 and, if any source just started measuring (`line` without
 * blocks/`shortLufs`), polls only those pending sources briefly (up to `maxWaitMs`) so fast local
 * measurements return real LUFS on the very first call instead of falling back to blind offsets.
 */
export async function fetchSoundMap(
  post: (ids: string[]) => Promise<Record<string, SourceSound> | null>,
  ids: readonly string[],
  maxWaitMs = 2500,
): Promise<Record<string, SourceSound>> {
  const unique = [...new Set(ids.filter((id) => id && !id.startsWith("local_")))];
  const out: Record<string, SourceSound> = {};
  const fetchBatch = async (batch: string[]) => {
    for (let i = 0; i < batch.length; i += 50) {
      const chunk = await post(batch.slice(i, i + 50)).catch(() => null);
      if (chunk && typeof chunk === "object") Object.assign(out, chunk);
    }
  };
  await fetchBatch(unique);
  const isPending = (id: string) => {
    const info = out[id];
    return !!info?.line && !info.blocks && typeof info.shortLufs !== "number" && !info.error;
  };
  let pending = unique.filter(isPending);
  if (!pending.length || maxWaitMs <= 0) return out;
  const deadline = Date.now() + maxWaitMs;
  while (pending.length && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, Math.min(500, Math.max(50, deadline - Date.now()))));
    await fetchBatch(pending);
    pending = pending.filter(isPending);
  }
  return out;
}

export interface AudioBalanceFinding {
  track: string;
  rec: number;
  detail: string;
}

/** Shared per-track level + balance warning formatter used by both `analyzeTimelineSound` (`editor_view`/Critique) and `enrichNleStateSound` (`nle_state`). */
function formatTrackBalance(opts: {
  id: string;
  name: string;
  played: number;
  ducked: number;
  anyDucked: boolean;
  isSpeech: boolean;
  isBed: boolean;
  overlapsSpeech: boolean;
  voiceLufs: number | null;
  voiceLabel: string;
  voiceVerb: string;
  prefix: string;
}): { line: string; warning?: string } {
  const underSpeech = opts.anyDucked && Number.isFinite(opts.ducked) ? round1(opts.ducked) : round1(opts.played);
  const levelText =
    opts.anyDucked && Number.isFinite(opts.ducked) && Math.abs(opts.played - opts.ducked) >= 0.5
      ? `${opts.prefix}${fmtLufs(opts.ducked)} ducked / ${fmtLufs(opts.played)} open`
      : `${opts.prefix}${fmtLufs(opts.played)}`;

  if (opts.isSpeech) {
    return { line: `${opts.id} ("${opts.name}"): ${levelText}${opts.id === "A1" ? "" : " (speech)"}` };
  }

  let relNote = "";
  let warning: string | undefined;
  if (opts.voiceLufs !== null && opts.overlapsSpeech) {
    const underLu = round1(opts.voiceLufs - underSpeech);
    relNote =
      underLu >= 0
        ? ` (${underLu.toFixed(1)} LU under ${opts.voiceLabel})`
        : ` (${Math.abs(underLu).toFixed(1)} LU LOUDER than ${opts.voiceLabel}!)`;
    if (opts.isBed && underLu < 8) {
      const delta = round1(opts.voiceLufs - 15 - underSpeech);
      warning = `Balance warning: ${opts.id} ("${opts.name}") plays at ${fmtLufs(underSpeech)} over speech while ${opts.voiceVerb} ${fmtLufs(opts.voiceLufs)} (${underLu >= 0 ? `only ${underLu.toFixed(1)} LU below voice` : `${Math.abs(underLu).toFixed(1)} LU louder than voice`}) — music/beds under voice should sit ~14–18 LU below voice (about ${fmtDb(delta)} dB change).`;
    } else if (!opts.isBed && underLu < 0) {
      const delta = round1(opts.voiceLufs - 6 - underSpeech);
      warning = `Balance warning: ${opts.id} ("${opts.name}") SFX plays at ${fmtLufs(underSpeech)} over speech while ${opts.voiceVerb} ${fmtLufs(opts.voiceLufs)} (${Math.abs(underLu).toFixed(1)} LU louder than voice) — SFX over speech should sit ~4–8 LU below voice (about ${fmtDb(delta)} dB change).`;
    }
  }
  return { line: `${opts.id} ("${opts.name}"): ${levelText}${relNote}`, ...(warning ? { warning } : {}) };
}

/**
 * Computes per-track sound lines, structured balance warnings, and measuring flag for `tl`.
 * Shared by `summarizeTimelineSound` (for `editor_view`) and `audioBalanceFindings` (for `renderChecks` / Critique).
 */
function analyzeTimelineSound(
  tl: Timeline,
  sound: Readonly<Record<string, SourceSound>>,
  decoded: ReadonlyMap<string, Float32Array>,
  window?: { fromS: number; toS: number },
): { trackLines: string[]; findings: AudioBalanceFinding[]; anyMeasuring: boolean } {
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
    firstOverlapRec: number;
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
    let firstOverlapRec = items[0]!.rec;
    let measuring = false;

    for (const it of items) {
      if (!isSpeech && overlapsAny(it.rec, it.rec + it.len, speechSpans)) {
        if (!overlapsSpeech) firstOverlapRec = it.rec;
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
      firstOverlapRec,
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

  if (!stats.length) return { trackLines: [], findings: [], anyMeasuring: false };

  const a1 = stats.find((s) => s.id === "A1");
  const a1Played = a1 ? gatedLufs(a1.playedBlocks) : -Infinity;
  const a1Rendered = Number.isFinite(a1Played)
    ? round1(a1Played + a1BusGain)
    : Number.isFinite(fullA1Played)
      ? round1(fullA1Played + a1BusGain)
      : null;

  const trackLines: string[] = [];
  const findings: AudioBalanceFinding[] = [];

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

    const formatted = formatTrackBalance({
      id: s.id,
      name: s.name,
      played,
      ducked,
      anyDucked: s.anyDucked,
      isSpeech: s.isSpeech,
      isBed: s.isBed,
      overlapsSpeech: s.overlapsSpeech,
      voiceLufs: a1Rendered,
      voiceLabel: "voice",
      voiceVerb: "A1 voice renders at",
      prefix: "plays ",
    });
    if (formatted.warning) findings.push({ track: s.id, rec: s.firstOverlapRec, detail: formatted.warning });
    trackLines.push(formatted.line);
  }

  return { trackLines, findings, anyMeasuring };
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
  const { trackLines, findings, anyMeasuring } = analyzeTimelineSound(tl, sound, decoded, window);
  if (!trackLines.length && !anyMeasuring) return [];

  const out: string[] = [];
  if (trackLines.length) {
    out.push(`Sound mix (measured LUFS; higher = louder; render calibrates A1 voice bus to ${VOICE_TARGET_LUFS} LUFS before mixing A2..A9): ${trackLines.join(" | ")}`);
  }
  for (const f of findings) out.push(`- ${f.detail}`);
  if (anyMeasuring) {
    out.push(`- Some audio sources are being measured right now — call editor_view again in a few seconds for their measured LUFS.`);
  }
  return out;
}

/**
 * Deterministic voice-vs-music/SFX balance check for Critique (`renderChecks`), using cached
 * per-source loudness without blocking on unmeasured files.
 */
export async function audioBalanceFindings(tl: Timeline): Promise<AudioBalanceFinding[]> {
  const cached = await readCachedSourceLufs(tl);
  if (!Object.keys(cached).length) return [];
  const sound: Record<string, SourceSound> = {};
  for (const [id, lufs] of Object.entries(cached)) {
    sound[id] = { shortLufs: lufs };
  }
  return analyzeTimelineSound(tl, sound, new Map()).findings;
}

/**
 * Enriches an `nle_state` result in place with per-clip measured LUFS (`src_lufs`, `plays_lufs`)
 * and a `sound_mix` summary (track levels + balance warnings) using `/api/editor/sound` data.
 */
export function enrichNleStateSound(
  result: Record<string, unknown>,
  sound: Readonly<Record<string, SourceSound>>,
  decoded: ReadonlyMap<string, Float32Array>,
): void {
  const tracks = result.tracks;
  if (!tracks || typeof tracks !== "object" || Array.isArray(tracks)) return;

  type NleClip = Record<string, unknown>;
  type NleTrack = { name?: string; locked?: boolean; mute?: boolean; clips?: NleClip[] };

  const audioEntries = Object.entries(tracks as Record<string, NleTrack>).filter(([id]) => /^A\d+$/.test(id));
  if (!audioEntries.length) return;

  // Build speech spans (in seconds) from unmuted A1 + speech-named A* tracks
  const speechSpans: [number, number][] = [];
  for (const [id, tr] of audioEntries) {
    if (tr.mute) continue;
    const fakeTrack = { name: tr.name ?? id, items: [] } as Track;
    if (!isSpeechTrack(id, fakeTrack)) continue;
    for (const c of tr.clips ?? []) {
      if (c.off || c.muted) continue;
      const rec = typeof c.rec === "number" ? c.rec : 0;
      const len = typeof c.len === "number" ? c.len : 0;
      if (len > 0) speechSpans.push([rec, rec + len]);
    }
  }

  type TrackAccum = {
    id: string;
    name: string;
    isSpeech: boolean;
    isBed: boolean;
    overlapsSpeech: boolean;
    anyDucked: boolean;
    measuring: boolean;
    playedBlocks: number[];
    duckedBlocks: number[];
  };
  const stats: TrackAccum[] = [];
  let anyMeasuring = false;

  for (const [id, tr] of audioEntries) {
    if (tr.mute) continue;
    const clips = Array.isArray(tr.clips) ? tr.clips : [];
    if (!clips.length) continue;
    const isSpeech = isSpeechTrack(id, { name: tr.name ?? id, items: [] } as Track);
    let isBed = id === "A2";
    let overlapsSpeech = false;
    let anyDucked = false;
    let measuring = false;
    const playedBlocks: number[] = [];
    const duckedBlocks: number[] = [];

    for (const c of clips) {
      if (c.off || c.muted) continue;
      const srcKey = typeof c.src_key === "string" ? c.src_key : "";
      const rec = typeof c.rec === "number" ? c.rec : 0;
      const len = typeof c.len === "number" ? c.len : 0;
      const inS = typeof c.in === "number" ? c.in : undefined;
      const speed = typeof c.speed === "number" && c.speed > 0 ? c.speed : 1;
      if (!isSpeech && speechSpans.some(([s0, s1]) => rec < s1 && s0 < rec + len)) overlapsSpeech = true;
      if (!isBed && !isSpeech && len >= 4) isBed = true;

      const gainDb = typeof c.gain_db === "number" && Number.isFinite(c.gain_db) ? c.gain_db : 0;
      const normDb = typeof c.norm_db === "number" && Number.isFinite(c.norm_db) ? c.norm_db : 0;
      const range = Array.isArray(c.gain_range) && c.gain_range.length === 2 ? (c.gain_range as [number, number]) : null;
      const minEff = (range ? range[0] : gainDb) + normDb;
      const maxEff = (range ? range[1] : gainDb) + normDb;
      const ducked = maxEff - minEff >= 1;
      if (ducked) anyDucked = true;

      const info = srcKey ? sound[srcKey] : undefined;
      const blocks = srcKey ? decoded.get(srcKey) : undefined;
      let slice: number[] = [];
      if (blocks && blocks.length > 0) {
        slice = inS !== undefined && len > 0 ? blocksInRange(blocks, inS, len * speed) : Array.from(blocks);
      } else if (typeof info?.shortLufs === "number" && Number.isFinite(info.shortLufs)) {
        slice = [lufsToEnergy(info.shortLufs)];
      } else if (info?.line) {
        measuring = true;
        anyMeasuring = true;
      }

      if (slice.length) {
        const srcLufs = gatedLufs(slice);
        if (Number.isFinite(srcLufs)) {
          const rSrc = round1(srcLufs);
          c.src_lufs = rSrc;
          c.plays_lufs = ducked ? [round1(rSrc + minEff), round1(rSrc + maxEff)] : round1(rSrc + minEff);
        }
        const playScale = 10 ** (maxEff / 10);
        const duckScale = 10 ** (minEff / 10);
        for (const e of slice) {
          playedBlocks.push(e * playScale);
          duckedBlocks.push(e * duckScale);
        }
      }
    }

    stats.push({ id, name: tr.name || id, isSpeech, isBed, overlapsSpeech, anyDucked, measuring, playedBlocks, duckedBlocks });
  }

  const a1 = stats.find((s) => s.id === "A1");
  const a1Played = a1 ? gatedLufs(a1.playedBlocks) : -Infinity;
  const a1Lufs = Number.isFinite(a1Played) ? round1(a1Played) : null;

  const trackSummary: string[] = [];
  const warnings: string[] = [];
  for (const s of stats) {
    const played = gatedLufs(s.playedBlocks);
    const ducked = gatedLufs(s.duckedBlocks);
    if (!Number.isFinite(played)) {
      if (s.measuring) trackSummary.push(`${s.id} ("${s.name}"): measuring…`);
      continue;
    }
    const formatted = formatTrackBalance({
      id: s.id,
      name: s.name,
      played,
      ducked,
      anyDucked: s.anyDucked,
      isSpeech: s.isSpeech,
      isBed: s.isBed,
      overlapsSpeech: s.overlapsSpeech,
      voiceLufs: a1Lufs,
      voiceLabel: "A1",
      voiceVerb: "A1 plays at",
      prefix: "",
    });
    if (formatted.warning) warnings.push(formatted.warning);
    trackSummary.push(formatted.line);
  }

  if (trackSummary.length || warnings.length || anyMeasuring) {
    result.sound_mix = {
      tracks: trackSummary,
      ...(warnings.length ? { warnings } : {}),
      ...(anyMeasuring ? { measuring: true } : {}),
    };
  }
}

/**
 * Reads cached integrated loudness (LUFS) for one library version (`readLoud` + SQLite `probe.activeRmsDbfs` fallback).
 * Returns undefined when unmeasured or unavailable. Never queues remote work.
 */
export async function readCachedOneLufs(
  id: string,
  probeStmt?: ReturnType<ReturnType<typeof libraryDb>["prepare"]>,
): Promise<number | undefined> {
  if (!id || id.startsWith("local_")) return undefined;
  try {
    const blocks = await readLoud(id);
    if (blocks && blocks.length > 0) {
      const l = gatedLufs(blocks);
      if (Number.isFinite(l)) return round1(l);
    }
    const stmt = probeStmt ?? libraryDb().prepare("SELECT probe FROM asset_versions WHERE id = ?");
    const row = stmt.get(id) as { probe: string | null } | undefined;
    if (row?.probe) {
      const p = JSON.parse(row.probe) as { activeRmsDbfs?: number };
      if (typeof p.activeRmsDbfs === "number" && Number.isFinite(p.activeRmsDbfs)) {
        return round1(p.activeRmsDbfs);
      }
    }
  } catch {
    /* unmeasured or unavailable source: fall back to preset defaults */
  }
  return undefined;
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
  let probeStmt: ReturnType<ReturnType<typeof libraryDb>["prepare"]> | undefined;
  for (const id of ids) {
    try {
      probeStmt ??= libraryDb().prepare("SELECT probe FROM asset_versions WHERE id = ?");
    } catch {
      probeStmt = undefined;
    }
    const lufs = await readCachedOneLufs(id, probeStmt);
    if (lufs !== undefined) out[id] = lufs;
  }
  return out;
}
