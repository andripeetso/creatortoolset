import type { EditPlan } from "../../contracts/edit-plan";
import type { SfxStyle } from "../../contracts/editor-policy";
import { SFX_TYPES, type SfxType } from "../../contracts/sfx";
import type { TimelineSource } from "../../contracts/editor";
import { SOUNDS } from "../../contracts/library";
import { libraryDb } from "../library/db";
import { sfxTypeOf } from "../library/sfx-type";
import type { ProbeSummary } from "../library/media/probe";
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

const SUSTAINED_TYPES = new Set<SfxType>(["riser"]);

/** A library sound the Editor may place: its timeline source and type (null: a general sound, placed on no moment). */
export interface SfxSound {
  src: TimelineSource;
  type: SfxType | null;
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

/** The library's sound effects, as the workspace's music is found: tagged `sound effect` or in the Sound effects folder. */
const effectSql = `(EXISTS (SELECT 1 FROM asset_tags t WHERE t.asset_id = a.id AND t.tag = '${SOUNDS.effect.tag}')
  OR a.id IN (SELECT ci.asset_id FROM collection_items ci JOIN collections c ON c.id = ci.collection_id
    WHERE c.library_id = a.library_id AND c.parent_id IS NULL AND c.name = '${SOUNDS.effect.folder}'))`;

/** The library's sounds with a measured length, newest first (as the music lookup), each with its type. */
export function librarySounds(libraryId: string): SfxSound[] {
  const db = libraryDb();
  const rows = db
    .prepare(`SELECT v.id, a.title, v.probe, v.source_key FROM assets a JOIN asset_versions v ON v.id = a.current_version_id WHERE a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND ${effectSql} ORDER BY a.created_at DESC LIMIT 200`)
    .all(libraryId) as Array<{ id: string; title: string; probe: string | null }>;
  const tagsOf = db.prepare("SELECT tag FROM asset_tags WHERE asset_id = (SELECT asset_id FROM asset_versions WHERE id = ?)");
  const out: SfxSound[] = [];
  for (const r of rows) {
    if (!r.probe) continue;
    const tags = (tagsOf.all(r.id) as Array<{ tag: string }>).map((t) => t.tag);
    const src = sourceOf(r.id, r.title, JSON.parse(r.probe) as ProbeSummary);
    if (src.dur <= 0) continue;
    out.push({ src, type: typeOf(tags, r.title, src.dur / src.fps) });
  }
  return out;
}

/** The version ids among `ids` whose asset is B-roll as the library sorted it. */
export function brollOf(ids: string[]): Set<string> {
  if (!ids.length) return new Set();
  const rows = libraryDb()
    .prepare(`SELECT v.id FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE a.roll = 'b' AND v.id IN (${ids.map(() => "?").join(", ")})`)
    .all(...ids) as Array<{ id: string }>;
  return new Set(rows.map((r) => r.id));
}

/**
 * The moments a plan's sound marks: a text's pop-in, a B-roll shot's start and end, and each shot's entry (flash, whip,
 * dissolve, cut). A cut at the very start and B-roll at the start have no entry, as the timeline gives none.
 */
export function sfxMoments(plan: Pick<EditPlan, "shots" | "texts">, broll: ReadonlySet<string>, endS: number): SfxMoment[] {
  const out: SfxMoment[] = [];
  for (const t of plan.texts ?? []) out.push({ at: t.at, prio: 3, types: ["pop", "click", "ding"] });
  for (const s of plan.shots) {
    const isBroll = "source" in s.src && broll.has(s.src.source);
    if (isBroll && s.at > 0) out.push({ at: s.at, prio: 2, types: ["whoosh", "swipe"] });
    if (isBroll && s.at + s.dur < endS - 0.01) out.push({ at: s.at + s.dur, prio: 2, types: ["whoosh", "swipe"] });
    if (s.at <= 0) continue;
    if (s.enter === "flash") out.push({ at: s.at, prio: 4, types: ["hit"] });
    else if (s.enter === "whip") out.push({ at: s.at, prio: 3, types: ["whoosh", "swipe"] });
    else if (s.enter === "dissolve") out.push({ at: s.at, prio: 2, types: ["transition"] });
    else if (s.enter === "cut") out.push({ at: s.at, prio: 1, types: ["transition"] });
  }
  return out;
}

export interface SfxPlaced {
  sound: TimelineSource;
  rec: number;
  len: number;
  /** Audio track assigned in A3..A9; overlapping cues layer cleanly onto separate free tracks. */
  track: SfxTrackId;
  /** Effective gain in dB (per-cue override or policy-aware sfxStyle gain). */
  gainDb: number;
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
 * - Allows overlapping / layered cues across `A3..A9` (when `opts.allowOverlap`, `m.layer`, or sustained/riser cues overlap distinct cues such as a 6s riser + 0.3s impact hit), while keeping unlayered auto-transition spam spaced by `minGapS` (default `SFX_GAP_S = 2`).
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
    if (allowOverlap || m.layer || k.layer) return true;
    if (isSustainedCue(m) || isSustainedCue(k)) {
      // Sustained cues (e.g. riser/swell/drone) layer cleanly with distinct cues (e.g. impact hit)
      if (!sharesType(m, k)) return true;
    }
    return Math.abs(k.at - m.at) >= minGapS;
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
    const rec = Math.round(m.at * fps);
    const maxS = cueMaxS(m);
    const len = Math.min(Math.round((pick.src.dur / pick.src.fps) * fps), Math.round(maxS * fps), endFrames - rec);
    if (len <= 0) continue;

    // Pick the first free track in A3..A9 that has no overlapping cue on [rec, rec + len)
    const freeTrack = tracks.find((tr) => occupied.get(tr)!.every(([a, b]) => b <= rec || a >= rec + len));
    if (!freeTrack) continue;

    const gainDb = sfxGainDb({ style: opts?.style, gainDb: m.gainDb, type: pick.type, types: m.types });
    if (gainDb === null) continue;

    occupied.get(freeTrack)!.push([rec, rec + len]);
    uses.set(pick.src.versionId, (uses.get(pick.src.versionId) ?? 0) + 1);
    prev = pick.src.versionId;
    out.push({ sound: pick.src, rec, len, track: freeTrack, gainDb });
  }
  return out;
}
