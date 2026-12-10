import type { EditPlan } from "../../contracts/edit-plan";
import type { SfxStyle } from "../../contracts/editor-policy";
import { SFX_TYPES, type SfxType } from "../../contracts/sfx";
import { isStillSource, type TimelineSource } from "../../contracts/editor";
import { SOUNDS } from "../../contracts/library";
import { libraryDb } from "../library/db";
import { nameWords, sfxTypeOf } from "../library/sfx-type";
import { probeShortAudioMetricsForKey, type ProbeSummary, type ShortAudioMetrics } from "../library/media/probe";
import { sourceOf } from "./timeline";

const isType = (x: string): x is SfxType => (SFX_TYPES as readonly string[]).includes(x);

/** Default minimum spacing (seconds) between unlayered punctual auto-SFX cues. */
export const SFX_GAP_S = 2;
/** Default max length (seconds) for punctual short cues (whoosh, hit, pop, click) when no per-cue `maxS` is given. */
export const SFX_MAX_S = 2;
/** Upper bound (seconds) for per-cue `maxS` (risers, ambiences, swells, drones). */
export const SFX_MAX_CUE_S = 30;
/** Default level under the voice when no per-cue gain or sfxStyle is specified. */
export const SFX_DB = -12;
/** Audio tracks available for layered SFX placement. */
export const SFX_TRACKS = ["A3", "A4", "A5", "A6", "A7", "A8", "A9"] as const;
export type SfxTrackId = (typeof SFX_TRACKS)[number];

/** Minimum separation (seconds) between same-type card-cue moments to prevent stacked hits. */
export const SFX_ANTISTACK_SAME_S = 0.25;
/** Minimum same-type separation (seconds) even when layering is enabled. */
const SFX_ANTISTACK_MIN_S = 0.04;

const SFX_AUTO_ROUTE_MAX_S = 8;
const SFX_EXTRA_WORDS = new Set(["sfx", "foley", "stinger", "ambience", "ambient", "fx", "soundeffect", "soundeffects"]);
const MUSIC_WORDS = new Set(["music", "bgm", "song", "songs", "soundtrack", "score", "instrumental", "underscore", "ost", "lofi", "melody", "backing", "jingle"]);

/**
 * Shared classifier for deciding whether a clip placed on `A2` is actually a misplaced SFX cue that should
 * route to `A3..A9`. Respects library music tags/folders (`soundKind === "music"`), local `Music/` folders,
 * music keywords (including short jingles/stings), and explicit caller gain on `A2`.
 */
export function looksLikeSfxOnMusicTrack(
  src: TimelineSource | undefined,
  opts: { hintParts: Array<string | undefined>; durS: number; explicitGain?: unknown },
): boolean {
  if (src && isStillSource(src)) return false;
  if (src?.soundKind === "effect") return true;
  if (src?.soundKind === "music") return false;
  const hintText = [...opts.hintParts, src?.name].filter(Boolean).join(" ");
  const words = nameWords(hintText);
  const inMusicFolder = /(?:^|[/\\])music(?:[/\\]|$)/i.test(src?.localPath ?? "");
  const hasMusicWord = src?.soundKind === "music" || inMusicFolder || words.some((w) => MUSIC_WORDS.has(w));
  const hasExplicitSfxWord = words.some((w) => SFX_EXTRA_WORDS.has(w)) || /\bsound[\s_-]?effects?\b/i.test(hintText);
  if (hasMusicWord && !hasExplicitSfxWord) return false;
  if (sfxTypeOf(hintText, 99) !== null || hasExplicitSfxWord) return true;
  if (typeof opts.explicitGain === "number" && Number.isFinite(opts.explicitGain)) return false;
  return opts.durS > 0 && opts.durS <= SFX_AUTO_ROUTE_MAX_S;
}

const MUSIC_CLIP_MIN_S = 20;

/**
 * Symmetric classifier for deciding whether a clip placed on `A3..A9` is actually a music bed/song rather than
 * a punctual SFX cue, so `timeline_audio_mix` applies music targets & speech ducking instead of boosting it to SFX level.
 */
export function looksLikeMusicClip(
  src: TimelineSource | undefined,
  opts: { hintParts: Array<string | undefined>; durS: number },
): boolean {
  if (src && isStillSource(src)) return false;
  if (src?.soundKind === "effect") return false;
  if (src?.soundKind === "music") return true;
  const hintText = [...opts.hintParts, src?.name].filter(Boolean).join(" ");
  const words = nameWords(hintText);
  const hasExplicitSfxWord = words.some((w) => SFX_EXTRA_WORDS.has(w)) || /\bsound[\s_-]?effects?\b/i.test(hintText);
  if (hasExplicitSfxWord || sfxTypeOf(hintText, 99) !== null) return false;
  const inMusicFolder = /(?:^|[/\\])music(?:[/\\]|$)/i.test(src?.localPath ?? "");
  if (inMusicFolder || words.some((w) => MUSIC_WORDS.has(w))) return true;
  const audioOnly = src ? src.mediaKind === "audio" || !(src.w > 0 && src.h > 0) : false;
  return audioOnly && opts.durS >= MUSIC_CLIP_MIN_S;
}

const SUSTAINED_TYPES = new Set<SfxType>(["riser"]);

/** Maps a free-form card cue kind (e.g. "pop", "whoosh", "tear", "impact", "chime") to ordered library `SfxType` candidates. */
export function sfxTypesForCueKind(kind: string): readonly SfxType[] {
  const k = kind.trim().toLowerCase();
  if (!k) return ["pop", "click", "ding"];
  switch (k) {
    case "pop":
    case "bubble":
    case "bloop":
    case "plop":
      return ["pop", "click", "ding"];
    case "whoosh":
    case "woosh":
    case "swoosh":
    case "whip":
    case "fly":
    case "zoom":
      return ["whoosh", "swipe", "transition"];
    case "swipe":
    case "slide":
    case "wipe":
      return ["swipe", "whoosh", "transition"];
    case "tear":
    case "rip":
    case "paper":
    case "crumple":
    case "page":
    case "flip":
      return ["paper", "swipe", "whoosh"];
    case "impact":
    case "hit":
    case "slam":
    case "thud":
    case "boom":
    case "punch":
    case "stomp":
    case "drop":
      return ["hit", "pop"];
    case "chime":
    case "ding":
    case "bell":
    case "sparkle":
    case "ping":
    case "coin":
    case "success":
    case "win":
      return ["ding", "notification", "pop"];
    case "click":
    case "tap":
    case "tick":
    case "snap":
    case "switch":
    case "toggle":
    case "button":
      return ["click", "pop"];
    case "riser":
    case "swell":
    case "build":
    case "buildup":
    case "sweep":
      return ["riser", "whoosh", "transition"];
    case "glitch":
    case "static":
    case "zap":
    case "buzz":
    case "error":
      return ["glitch", "click", "hit"];
    case "typing":
    case "type":
    case "key":
    case "keyboard":
      return ["typing", "click"];
    case "camera":
    case "shutter":
    case "flash":
    case "photo":
      return ["camera", "click", "hit"];
    case "notification":
    case "notify":
    case "alert":
    case "message":
    case "badge":
      return ["notification", "ding", "pop"];
    case "transition":
    case "reveal":
    case "appear":
    case "enter":
    case "exit":
      return ["transition", "whoosh", "pop"];
  }
  if (/tear|rip|paper|page/.test(k)) return ["paper", "swipe", "whoosh"];
  if (/impact|hit|slam|boom|punch|thud/.test(k)) return ["hit", "pop"];
  if (/chime|ding|bell|sparkle|ping/.test(k)) return ["ding", "notification", "pop"];
  if (/whoosh|woosh|swoosh|whip/.test(k)) return ["whoosh", "swipe", "transition"];
  if (/swipe|slide|wipe/.test(k)) return ["swipe", "whoosh", "transition"];
  if (/riser|swell|build/.test(k)) return ["riser", "whoosh", "transition"];
  if (/glitch|zap|static/.test(k)) return ["glitch", "click", "hit"];
  if (/camera|shutter|flash/.test(k)) return ["camera", "click", "hit"];
  if (/typ|key/.test(k)) return ["typing", "click"];
  if (/notif|alert|badge/.test(k)) return ["notification", "ding", "pop"];
  if (/click|tap|snap|tick/.test(k)) return ["click", "pop"];
  return ["pop", "click", "ding"];
}

/** Reference active RMS loudness (dBFS) used to level hot vs quiet SFX cues before policy gain. */
export const SFX_NORM_TARGET_DBFS = -18;
const SFX_NORM_MAX_DELTA_DB = 12;
const SFX_NORM_PEAK_CEILING_DB = -1.5;

/**
 * Computes per-clip loudness normalization delta (dB) so hot SFX (e.g. -10 dBFS) and quiet SFX
 * (e.g. -20 dBFS) hit consistent perceived loudness before relative policy gain is applied.
 * Clamped to [-12, +12] dB and bounded so sample peaks never exceed -1.5 dBFS.
 */
export function sfxNormalizationDb(
  activeRmsDbfs?: number,
  peakDbfs?: number,
  targetDbfs = SFX_NORM_TARGET_DBFS,
): number {
  if (typeof activeRmsDbfs !== "number" || !Number.isFinite(activeRmsDbfs) || activeRmsDbfs < -55) {
    return 0;
  }
  let delta = Math.max(-SFX_NORM_MAX_DELTA_DB, Math.min(SFX_NORM_MAX_DELTA_DB, targetDbfs - activeRmsDbfs));
  if (typeof peakDbfs === "number" && Number.isFinite(peakDbfs) && peakDbfs + delta > SFX_NORM_PEAK_CEILING_DB) {
    delta = Math.max(-SFX_NORM_MAX_DELTA_DB, SFX_NORM_PEAK_CEILING_DB - peakDbfs);
  }
  return Math.round(delta * 10) / 10;
}

/** A library sound the Editor may place: its timeline source and type (null: a general sound, placed on no moment). */
export interface SfxSound {
  src: TimelineSource;
  type: SfxType | null;
  /** Optional audio onset lead-in in seconds; when > 0, shifts placement earlier so the impact aligns with `moment.at`. */
  onsetS?: number;
  /** Optional measured active RMS loudness (dBFS) for per-SFX loudness normalization. */
  activeRmsDbfs?: number;
  /** Optional measured sample peak (dBFS) for peak-protected normalization. */
  peakDbfs?: number;
}

/** A moment a sound can mark, in seconds on the cut; `types` in the order to try them; higher `prio` is kept first. */
export interface SfxMoment {
  at: number;
  prio: number;
  types: readonly SfxType[];
  /** Optional per-cue max length in seconds (clamped up to SFX_MAX_CUE_S = 30 for risers, ambiences, swells, drones). */
  maxS?: number;
  /** Optional per-cue gain override in dB (clamped to [-40, 6]). */
  gainDb?: number;
  /** Allow this cue to overlap other cues by layering onto the next free audio track (A3..A9). */
  layer?: boolean;
  /** Optional raw cue kind (e.g. from `card.cue?.(at, kind, label)`). */
  kind?: string;
  /** Optional human-readable cue label (e.g. "gift lands"). */
  label?: string;
  /** Optional card id that emitted this cue. */
  cardId?: string;
  /** Origin tag for explicit card-script cues (prioritized and anti-stacked across A3..A9). */
  source?: "card-cue";
}

/** Policy and layering options for `placeSfx`. */
export interface PlaceSfxOptions {
  /** Policy SFX style: "none" skips all cues, "subtle" quieter, "cinematic" dynamic, "punchy_shortform" punchy. */
  style?: SfxStyle;
  /** Allow overlapping cues to layer across A3..A9 instead of dropping within `minGapS`. */
  allowOverlap?: boolean;
  /** Minimum gap (seconds) between unlayered punctual cues (default SFX_GAP_S = 2). */
  minGapS?: number;
  /** Audio track pool for layered placement (default A3..A9). */
  tracks?: readonly SfxTrackId[];
}

/** Resolves effective gain in dB for an SFX cue given policy `style`, per-cue `gainDb`, and cue type; null when style is "none". */
export function sfxGainDb(opts?: { style?: SfxStyle; gainDb?: number; type?: SfxType | null; types?: readonly SfxType[] }): number | null {
  if (opts?.style === "none") return null;
  if (typeof opts?.gainDb === "number" && Number.isFinite(opts.gainDb)) {
    return Math.max(-40, Math.min(6, opts.gainDb));
  }
  const t = opts?.type ?? opts?.types?.[0] ?? null;
  switch (opts?.style) {
    case "subtle":
      return t === "riser" || t === "transition" ? -20 : -18;
    case "cinematic":
      if (t === "hit") return -8;
      if (t === "riser") return -14;
      if (t === "whoosh" || t === "swipe" || t === "transition") return -13;
      if (t === "pop" || t === "click" || t === "ding") return -15;
      return -12;
    case "punchy_shortform":
      if (t === "hit") return -7;
      if (t === "riser") return -11;
      return -9;
    default:
      return SFX_DB;
  }
}

/** A sound's type: its type tag, else what the library's tagger reads from its name and length (a file not tagged yet). */
export function typeOf(tags: string[], name: string, seconds: number): SfxType | null {
  return tags.find(isType) ?? sfxTypeOf(name, seconds);
}

/** SQL predicate matching library assets tagged or filed as a given `SOUNDS` kind (`"music"` or `"effect"`). */
export const soundSql = (kind: keyof typeof SOUNDS) =>
  `(EXISTS (SELECT 1 FROM asset_tags t WHERE t.asset_id = a.id AND t.tag = '${SOUNDS[kind].tag}')
  OR a.id IN (SELECT ci.asset_id FROM collection_items ci JOIN collections c ON c.id = ci.collection_id
    WHERE c.library_id = a.library_id AND c.parent_id IS NULL AND c.name = '${SOUNDS[kind].folder}'))`;

const effectSql = soundSql("effect");

const ONSET_ALIGN_TYPES = new Set<SfxType>(["whoosh", "riser", "swipe", "hit", "pop", "transition"]);
const metricsCache = new Map<string, ShortAudioMetrics>();

/** The library's sounds with a measured length, newest first (as the music lookup), each with its type, onset, and active loudness. */
export function librarySounds(libraryId: string): SfxSound[] {
  const db = libraryDb();
  const rows = db
    .prepare(`SELECT v.id, a.title, v.probe, v.source_key FROM assets a JOIN asset_versions v ON v.id = a.current_version_id WHERE a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND ${effectSql} ORDER BY a.created_at DESC LIMIT 200`)
    .all(libraryId) as Array<{ id: string; title: string; probe: string | null; source_key: string | null }>;
  const tagsOf = db.prepare("SELECT tag FROM asset_tags WHERE asset_id = (SELECT asset_id FROM asset_versions WHERE id = ?)");
  const out: SfxSound[] = [];
  for (const r of rows) {
    if (!r.probe) continue;
    const probe = JSON.parse(r.probe) as ProbeSummary;
    const tags = (tagsOf.all(r.id) as Array<{ tag: string }>).map((t) => t.tag);
    const src = sourceOf(r.id, r.title, probe);
    if (src.dur <= 0) continue;
    src.soundKind = "effect";
    const cached = metricsCache.get(r.id);
    const onsetS =
      typeof probe.onsetS === "number" && Number.isFinite(probe.onsetS) && probe.onsetS > 0
        ? probe.onsetS
        : cached?.onsetS;
    const activeRmsDbfs =
      typeof probe.activeRmsDbfs === "number" && Number.isFinite(probe.activeRmsDbfs)
        ? probe.activeRmsDbfs
        : cached?.activeRmsDbfs;
    const peakDbfs =
      typeof probe.peakDbfs === "number" && Number.isFinite(probe.peakDbfs)
        ? probe.peakDbfs
        : cached?.peakDbfs;
    out.push({
      src,
      type: typeOf(tags, r.title, src.dur / src.fps),
      ...(typeof onsetS === "number" && onsetS > 0 ? { onsetS } : {}),
      ...(typeof activeRmsDbfs === "number" ? { activeRmsDbfs } : {}),
      ...(typeof peakDbfs === "number" ? { peakDbfs } : {}),
    });
  }
  return out;
}

/**
 * Lazily computes & caches `onsetS`, `activeRmsDbfs`, and `peakDbfs` on existing library SFX whose
 * `ProbeSummary` predates short-audio probing, persists back to `asset_versions.probe`, and returns `librarySounds(libraryId)`.
 */
export async function hydrateSoundOnsets(libraryId: string): Promise<SfxSound[]> {
  const db = libraryDb();
  const rows = db
    .prepare(`SELECT v.id, v.probe, v.source_key FROM assets a JOIN asset_versions v ON v.id = a.current_version_id WHERE a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND ${effectSql} ORDER BY a.created_at DESC LIMIT 200`)
    .all(libraryId) as Array<{ id: string; probe: string | null; source_key: string | null }>;
  const updateProbe = db.prepare("UPDATE asset_versions SET probe = ? WHERE id = ?");
  for (const r of rows) {
    if (!r.probe || !r.source_key) continue;
    const probe = JSON.parse(r.probe) as ProbeSummary;
    const hasOnset = typeof probe.onsetS === "number" && Number.isFinite(probe.onsetS);
    const hasRms = typeof probe.activeRmsDbfs === "number" && Number.isFinite(probe.activeRmsDbfs);
    if (hasOnset && hasRms) continue;
    if (metricsCache.has(r.id)) continue;
    if (probe.duration <= 0 || probe.duration > 15) continue;
    const measured = await probeShortAudioMetricsForKey(r.source_key, probe.duration);
    if (!measured) continue;
    metricsCache.set(r.id, measured);
    try {
      updateProbe.run(
        JSON.stringify({
          ...probe,
          onsetS: measured.onsetS,
          ...(measured.activeRmsDbfs !== undefined ? { activeRmsDbfs: measured.activeRmsDbfs } : {}),
          ...(measured.peakDbfs !== undefined ? { peakDbfs: measured.peakDbfs } : {}),
        }),
        r.id,
      );
    } catch {
      /* read-only or concurrent DB error: in-memory cache still holds it */
    }
  }
  return librarySounds(libraryId);
}

/**
 * The moments a plan's sound marks: a text's pop-in and the entries the plan designed (flash, whip, dissolve). A plain
 * cut and a B-roll shot get none (a sound on each made a cut sound like a game), nor does the first shot.
 */
export function sfxMoments(plan: Pick<EditPlan, "shots" | "texts">): SfxMoment[] {
  const out: SfxMoment[] = [];
  for (const t of plan.texts ?? []) out.push({ at: t.at, prio: 3, types: ["pop", "click", "ding"] });
  for (const s of plan.shots) {
    if (s.at <= 0) continue;
    if (s.enter === "flash") out.push({ at: s.at, prio: 4, types: ["hit"] });
    else if (s.enter === "whip") out.push({ at: s.at, prio: 3, types: ["whoosh", "swipe"] });
    else if (s.enter === "dissolve") out.push({ at: s.at, prio: 2, types: ["transition"] });
  }
  return out;
}

export interface SfxPlaced {
  sound: TimelineSource;
  rec: number;
  len: number;
  /** Optional source in-frame trim when onset alignment precedes timeline frame 0. */
  in?: number;
  /** Audio track assigned in A3..A9; overlapping cues layer cleanly onto separate free tracks. */
  track: SfxTrackId;
  /** Effective gain in dB (per-cue override or policy-aware sfxStyle gain). */
  gainDb: number;
  /** Optional raw cue kind when placed from a card cue. */
  kind?: string;
  /** Optional cue label when placed from a card cue. */
  label?: string;
}

function cueMaxS(m: SfxMoment): number {
  if (typeof m.maxS === "number" && Number.isFinite(m.maxS) && m.maxS > 0) {
    return Math.min(SFX_MAX_CUE_S, m.maxS);
  }
  if (m.types.some((t) => SUSTAINED_TYPES.has(t))) return SFX_MAX_CUE_S;
  return SFX_MAX_S;
}

const isSustainedCue = (m: SfxMoment): boolean =>
  !!m.layer || (typeof m.maxS === "number" && Number.isFinite(m.maxS) && m.maxS > SFX_MAX_S) || m.types.some((t) => SUSTAINED_TYPES.has(t));

const sharesType = (a: SfxMoment, b: SfxMoment): boolean => a.types.some((t) => b.types.includes(t));

/**
 * Places sounds on the moments:
 * - Honors `opts.style === "none"` by returning `[]`.
 * - Supports per-cue `maxS` up to `SFX_MAX_CUE_S` (30 s) for risers, ambiences, swells, and drones (punctual cues default to `SFX_MAX_S = 2`).
 * - Prioritizes explicit `card-cue` moments, anti-stacks same-type collisions, aligns audio onsets, and layers distinct overlapping cues cleanly across `A3..A9`.
 * - Computes per-cue or `sfxStyle`-aware `gainDb`.
 */
export function placeSfx(
  moments: SfxMoment[],
  sounds: SfxSound[],
  fps: number,
  endFrames: number,
  opts?: PlaceSfxOptions,
): SfxPlaced[] {
  if (opts?.style === "none") return [];
  const minGapS = opts?.minGapS ?? SFX_GAP_S;
  const allowOverlap = !!opts?.allowOverlap;
  const tracks = opts?.tracks?.length ? opts.tracks : SFX_TRACKS;

  const canCoexist = (m: SfxMoment, k: SfxMoment): boolean => {
    const dt = Math.abs(k.at - m.at);
    // Anti-stack: never double-trigger the same SFX type at the exact same instant
    if (dt < SFX_ANTISTACK_MIN_S && sharesType(m, k)) return false;
    if (m.source === "card-cue" && k.source === "card-cue") {
      return sharesType(m, k) ? dt >= SFX_ANTISTACK_SAME_S : true;
    }
    if (allowOverlap || m.layer || k.layer) return true;
    if (isSustainedCue(m) || isSustainedCue(k)) {
      // Sustained cues (e.g. riser/swell/drone) layer cleanly with distinct cues (e.g. impact hit)
      if (!sharesType(m, k)) return true;
    }
    return dt >= minGapS;
  };

  const kept: SfxMoment[] = [];
  for (const m of [...moments].sort((a, b) => b.prio - a.prio || a.at - b.at)) {
    if (m.at < 0 || Math.round(m.at * fps) >= endFrames) continue;
    if (kept.every((k) => canCoexist(m, k))) kept.push(m);
  }
  kept.sort((a, b) => a.at - b.at || b.prio - a.prio);

  const occupied = new Map<SfxTrackId, [number, number][]>(tracks.map((t) => [t, []]));
  const uses = new Map<string, number>();
  const out: SfxPlaced[] = [];
  let prev: string | null = null;

  for (const m of kept) {
    let pick: SfxSound | undefined;
    for (const t of m.types) {
      const pool = sounds.filter((s) => s.type === t && s.src.versionId !== prev);
      if (!pool.length) continue;
      pick = pool.reduce((a, b) => ((uses.get(b.src.versionId) ?? 0) < (uses.get(a.src.versionId) ?? 0) ? b : a));
      break;
    }
    if (!pick) continue;
    const targetRec = Math.round(m.at * fps);
    const alignOnset = !pick.type || ONSET_ALIGN_TYPES.has(pick.type);
    const onsetS = alignOnset && typeof pick.onsetS === "number" && Number.isFinite(pick.onsetS) && pick.onsetS > 0 ? pick.onsetS : 0;
    const onsetFrames = Math.round(onsetS * fps);
    const rec = Math.max(0, targetRec - onsetFrames);
    const trimInTl = Math.max(0, onsetFrames - targetRec);
    const trimInSrc = trimInTl > 0 ? Math.round((trimInTl * pick.src.fps) / fps) : 0;
    const availFrames = Math.floor((Math.max(0, pick.src.dur - trimInSrc) / pick.src.fps) * fps);
    const maxS = cueMaxS(m);
    const len = Math.min(availFrames, Math.round(maxS * fps), endFrames - rec);
    if (len <= 0) continue;

    // Pick the first free track in A3..A9 that has no overlapping cue on [rec, rec + len)
    const freeTrack = tracks.find((tr) => occupied.get(tr)!.every(([a, b]) => b <= rec || a >= rec + len));
    if (!freeTrack) continue;

    const baseGainDb = sfxGainDb({ style: opts?.style, gainDb: m.gainDb, type: pick.type, types: m.types });
    if (baseGainDb === null) continue;
    const normDb =
      typeof m.gainDb === "number" && Number.isFinite(m.gainDb)
        ? 0
        : sfxNormalizationDb(pick.activeRmsDbfs, pick.peakDbfs);
    const gainDb = Math.round(Math.max(-40, Math.min(6, baseGainDb + normDb)) * 10) / 10;

    occupied.get(freeTrack)!.push([rec, rec + len]);
    uses.set(pick.src.versionId, (uses.get(pick.src.versionId) ?? 0) + 1);
    prev = pick.src.versionId;
    out.push({
      sound: pick.src,
      rec,
      len,
      ...(trimInSrc > 0 ? { in: trimInSrc } : {}),
      track: freeTrack,
      gainDb,
      ...(m.kind ? { kind: m.kind } : {}),
      ...(m.label ? { label: m.label } : {}),
    });
  }
  return out;
}
