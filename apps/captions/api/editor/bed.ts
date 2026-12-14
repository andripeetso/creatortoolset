import type { FootageIndex } from "../../contracts/edit-plan";
import {
  defaultTrackName,
  trackIdsOf,
  type AnyTrackId,
  type EditPolicy,
  type Item,
  type Key,
  type KeyProp,
  type Timeline,
  type TimelineSource,
  type Track,
} from "../../contracts/editor";
import type { ProbeSummary } from "../library/media/probe";
import { libraryDb } from "../library/db";
import { songFor } from "./plan";
import { CARD_ID_RE, normalizeCardCues, readCardCues, type CardCue } from "./cards/state";
import { librarySounds, placeSfx, SFX_TRACKS, sfxTypesForCueKind, type PlaceSfxOptions, type SfxMoment, type SfxSound } from "./sfx";
import { speechPhrases, type TimelineWord } from "./rhythm";
import type { EditMeta } from "./store";
import { sourceOf } from "./timeline";

/**
 * The sound of a cut around speech (the sound step, voice-mix.ts): a dynamically ducked music bed under the voice on
 * A2 (`gain_db` keyframes ducking under speech across A1 + speech-tagged A* tracks and swelling in silence) and sound
 * effects across A3..A9, from the edit's own Media Library, as a planned edit gets them (plan.ts). Laid once per draft:
 * what the person changes on A2 or A3..A9 by hand afterwards is theirs (the notes below mark what was laid).
 */

/** Notes this file writes start with these: a draft that has one got that part already. */
export const MUSIC_NOTE = "Sound: music bed";
export const SFX_NOTE = "Sound: sound effects";

/** The bed's ducked level under speech (base -10 dB + duck -12 dB = -22 dB). */
export const BED_DB = -22;
/** Default music bed level during silence / pauses (dB). */
export const BED_BASE_DB = -10;
/** Default attenuation under speech (dB, negative). */
export const BED_DUCK_DB = -12;
/** Default ramp-down time before speech starts (ms). */
export const BED_ATTACK_MS = 150;
/** Default ramp-up time after speech ends (ms). */
export const BED_RELEASE_MS = 400;
/** Seconds the bed fades out over at the cut's end. */
const BED_FADE_S = 1.5;

/** Timeline item carrying EDJ v2 property keyframes (e.g. `keys.gain_db`). */
export type KeyedItem = Item & { keys?: Partial<Record<KeyProp, Key[]>> };

/** Options for dynamic music-bed ducking. */
export interface BedDuckOptions {
  /** Base bed gain in dB during silence (default BED_BASE_DB = -10). */
  baseDb?: number;
  /** Duck amount in dB under speech, negative (default BED_DUCK_DB = -12). */
  duckDb?: number;
  /** Attack ramp time before speech in ms (default BED_ATTACK_MS = 150). */
  attackMs?: number;
  /** Release ramp time after speech in ms (default BED_RELEASE_MS = 400). */
  releaseMs?: number;
  /** Optional editing policy to tune ducking defaults by format. */
  policy?: Partial<Pick<EditPolicy, "format" | "sfxStyle">>;
  /** Optional explicit speech spans in timeline frames; when omitted, derived from active voice tracks. */
  speechSpans?: [number, number][];
  /** Optional projected timeline words for tight speech-activity ducking (swells music during spoken pauses). */
  words?: readonly TimelineWord[];
  /** Optional explicit list of voice track IDs (in addition to A1 and speech-tagged A* tracks). */
  voiceTracks?: readonly string[];
  /** Optional measured source integrated loudness (LUFS) so bed level targets real LUFS instead of a blind offset. */
  sourceLufs?: number;
}

const SPEECH_TRACK_NAME = /\b(voice|speech|dialogue|dialog|vocals?|narration|voiceover|vo|host|guest|speaker|mic|interview)\b/i;

/** Whether an audio track carries speech/dialogue (A1, explicitly listed, or speech-tagged by name/metadata). */
export function isSpeechTrack(id: string, track: Track & { role?: string; speech?: boolean; tags?: string[] }, extra?: ReadonlySet<string>): boolean {
  if (track.mute) return false;
  if (id === "A1") return true;
  if (extra?.has(id)) return true;
  if (track.speech === true) return true;
  if (typeof track.role === "string" && /^(speech|voice|dialogue|narration)$/i.test(track.role)) return true;
  if (Array.isArray(track.tags) && track.tags.some((t) => /^(speech|voice|dialogue|narration)$/i.test(t))) return true;
  if (id !== "A2" && typeof track.name === "string" && SPEECH_TRACK_NAME.test(track.name)) return true;
  return false;
}

/** Merges overlapping or nearby frame intervals whose gap is at most `gapFrames`. */
function mergeSpans(spans: readonly [number, number][], gapFrames: number): [number, number][] {
  const out: [number, number][] = [];
  for (const [a, b] of [...spans].filter(([s, e]) => e > s).sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1] + gapFrames) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/**
 * Collects active speech spans (in timeline frames) across ALL active voice tracks (`A1` plus any unmuted speech-tagged
 * `A*` tracks such as guest mics, dialogue stems, or voiceover tracks). When `opts.words` is provided, uses tight
 * spoken-phrase spans for clips covered by words (so music swells during pauses) and falls back to full clip spans for
 * un-transcribed speech clips.
 */
export function speechSpansOf(
  tl: Timeline,
  opts?: { voiceTracks?: readonly string[]; words?: readonly TimelineWord[] },
): [number, number][] {
  const extra = opts?.voiceTracks ? new Set(opts.voiceTracks) : undefined;
  const fps = tl.fps > 0 ? tl.fps : 30;
  const words = opts?.words?.length ? opts.words : undefined;
  const phraseSpans: [number, number][] = [];
  if (words) {
    const endS = Math.max(cutEnd(tl) / fps, words[words.length - 1]?.end ?? 0);
    for (const p of speechPhrases([...words], endS)) {
      const a = Math.max(0, Math.floor(p.from * fps));
      const b = Math.max(a + 1, Math.ceil(p.to * fps));
      phraseSpans.push([a, b]);
    }
  }
  const spans: [number, number][] = [...phraseSpans];
  for (const id of trackIdsOf(tl.tracks, "A")) {
    const track = tl.tracks[id] as (Track & { role?: string; speech?: boolean; tags?: string[] }) | undefined;
    if (!track || !isSpeechTrack(id, track, extra)) continue;
    for (const item of track.items) {
      if (item.enabled === false || item.len <= 0) continue;
      const a = item.rec;
      const b = item.rec + item.len;
      // If tight phrase spans already cover words inside this clip, let pauses inside it breathe; otherwise fall back to clip bounds.
      if (phraseSpans.length && phraseSpans.some(([pa, pb]) => pa < b && pb > a)) continue;
      spans.push([a, b]);
    }
  }
  return mergeSpans(spans, 0);
}

const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** Resolves bed ducking parameters from explicit options and optional editing policy. */
export function resolveDuckParams(opts?: BedDuckOptions): { baseDb: number; duckDb: number; attackMs: number; releaseMs: number } {
  let baseDb = BED_BASE_DB;
  let duckDb = BED_DUCK_DB;
  let attackMs = BED_ATTACK_MS;
  let releaseMs = BED_RELEASE_MS;
  let duckedTargetLufs = -32;
  let swellLu = 8;
  if (opts?.policy?.format === "podcast_interview") {
    baseDb = -12;
    duckDb = -14;
    duckedTargetLufs = -34;
  } else if (opts?.policy?.format === "documentary") {
    baseDb = -10;
    duckDb = -15;
    attackMs = 200;
    releaseMs = 500;
    duckedTargetLufs = -33;
    swellLu = 9;
  } else if (opts?.policy?.format === "montage_music") {
    baseDb = -6;
    duckDb = -8;
    duckedTargetLufs = -26;
    swellLu = 6;
  }
  if (typeof opts?.sourceLufs === "number" && Number.isFinite(opts.sourceLufs)) {
    const duckedDb = Math.max(-60, Math.min(12, Math.round((duckedTargetLufs - opts.sourceLufs) * 10) / 10));
    baseDb = Math.max(-60, Math.min(12, Math.round((duckedDb + swellLu) * 10) / 10));
    duckDb = Math.min(0, Math.round((duckedDb - baseDb) * 10) / 10);
  }
  return {
    baseDb: typeof opts?.baseDb === "number" && Number.isFinite(opts.baseDb) ? opts.baseDb : baseDb,
    duckDb: typeof opts?.duckDb === "number" && Number.isFinite(opts.duckDb) ? (opts.duckDb > 0 ? -opts.duckDb : opts.duckDb) : duckDb,
    attackMs: typeof opts?.attackMs === "number" && Number.isFinite(opts.attackMs) && opts.attackMs >= 0 ? opts.attackMs : attackMs,
    releaseMs: typeof opts?.releaseMs === "number" && Number.isFinite(opts.releaseMs) && opts.releaseMs >= 0 ? opts.releaseMs : releaseMs,
  };
}

/**
 * Generates sorted, source-frame `gain_db` ducking keyframes for a music bed item over `spans` (timeline frames).
 * Holds `baseDb` during silence, ramps down by `duckDb` over `attackMs` into speech, holds `baseDb + duckDb` while
 * speech is active, and ramps back to `baseDb` over `releaseMs` after speech ends. Gaps shorter than `attack + release`
 * stay ducked to prevent pumping.
 */
export function duckKeyframes(
  spans: readonly [number, number][],
  item: Pick<Item, "in" | "len" | "rec" | "speed">,
  tlFps: number,
  srcFps: number,
  opts?: { baseDb?: number; duckDb?: number; attackMs?: number; releaseMs?: number },
): Key[] {
  if (!spans.length || item.len <= 0 || tlFps <= 0 || srcFps <= 0) return [];
  const baseDb = r3(opts?.baseDb ?? BED_BASE_DB);
  const duckDb = opts?.duckDb ?? BED_DUCK_DB;
  const duckedDb = r3(baseDb + duckDb);
  const att = Math.max(1, ((opts?.attackMs ?? BED_ATTACK_MS) / 1000) * tlFps);
  const rel = Math.max(1, ((opts?.releaseMs ?? BED_RELEASE_MS) / 1000) * tlFps);
  const ducks = mergeSpans(spans, att + rel);
  const itemEnd = item.rec + item.len;
  const speed = typeof item.speed === "number" && Number.isFinite(item.speed) && item.speed > 0 ? item.speed : 1;
  const toSrc = (f: number) => r3(item.in + ((f - item.rec) * speed * srcFps) / tlFps);

  const byFrame = new Map<number, number>();
  const setPoint = (tlFrame: number, db: number, preferLower = false) => {
    const sf = toSrc(tlFrame);
    const prev = byFrame.get(sf);
    if (prev === undefined || !preferLower || db < prev) byFrame.set(sf, r3(db));
  };

  for (const [a, b] of ducks) {
    if (b + rel <= item.rec || a - att >= itemEnd) continue;
    const attStart = a - att;
    if (attStart >= item.rec) {
      setPoint(attStart, baseDb, true);
    } else if (a > item.rec) {
      const u = (item.rec - attStart) / att;
      setPoint(item.rec, baseDb + u * duckDb, true);
    }
    const sStart = Math.max(item.rec, a);
    const sEnd = Math.min(itemEnd, b);
    if (sStart <= sEnd) {
      setPoint(sStart, duckedDb, true);
      setPoint(sEnd, duckedDb, true);
    }
    if (b < itemEnd) {
      const relEnd = b + rel;
      if (relEnd <= itemEnd) {
        setPoint(relEnd, baseDb, false);
      } else {
        const u = (itemEnd - b) / rel;
        setPoint(itemEnd, duckedDb - u * duckDb, false);
      }
    }
  }

  return [...byFrame.entries()]
    .sort((x, y) => x[0] - y[0])
    .map(([frame, value]): Key => [frame, value, "linear"]);
}

/** The brief asks for music under the voice in so many words ("no music" is not asking). */
export const asksMusic = (brief: string) => /\b(music|song|soundtrack|backing track)\b/i.test(brief) && !/\b(no|without|not? any)\s+(\w+\s+)?(music|song|soundtrack)/i.test(brief);

/**
 * The bed for a cut around speech: the song the edit names, a song among its sources, the library's song whose title the
 * brief names, else, only when the brief asks for music, the library's newest song. None: no bed (never one unasked).
 */
export function bedSong(edit: EditMeta): { id: string; title: string; src: TimelineSource } | null {
  // songFor's index stands in for footage where someone speaks: it then never falls back to the newest song itself
  const speaking = { sources: edit.sources.map((id) => ({ id, speech: true })) } as unknown as FootageIndex;
  const song = songFor(edit, speaking) ?? (asksMusic(edit.brief) ? songFor(edit, { sources: [] } as unknown as FootageIndex) : null);
  if (!song) return null;
  const r = libraryDb().prepare("SELECT probe FROM asset_versions WHERE id = ?").get(song.id) as { probe: string | null } | undefined;
  return r?.probe ? { id: song.id, title: song.title, src: sourceOf(song.id, song.title, JSON.parse(r.probe) as ProbeSummary) } : null;
}

/** The cut's length in its frames: the end of its last item on any track. */
export const cutEnd = (tl: Timeline): number => Math.max(0, ...Object.values(tl.tracks).flatMap((t) => t.items.map((i) => i.rec + i.len)));

/** Options for reading or supplying per-card visual impact cues when extracting SFX moments. */
export interface CutMomentsOptions {
  /** Optional edit id to read persisted `cards/<variant>/<cardId>.cues.json` sidecars from disk. */
  editId?: string;
  /** Optional variant override (defaults to variant parsed from card source `file`, or `tl.name`). */
  variant?: string;
  /** Optional in-memory card cues keyed by cardId (e.g. "c1"), source key (e.g. "card-c1"), or source `file` path. */
  cardCues?: Readonly<Record<string, readonly CardCue[]>>;
}

const CARD_FILE_RE = /^cards\/([vms][1-9]\d?)\/(c(?:[1-9]|1\d|2[0-4]))\.[^/]+$/;
const CARD_KEY_RE = /^card-(c(?:[1-9]|1\d|2[0-4]))$/;

function parseCardRef(
  srcKey: string,
  src: TimelineSource | undefined,
  fallbackVariant?: string,
): { cardId?: string; variant?: string } {
  const fileMatch = src?.file ? CARD_FILE_RE.exec(src.file) : null;
  if (fileMatch) return { variant: fileMatch[1], cardId: fileMatch[2] };
  const keyMatch = CARD_KEY_RE.exec(srcKey);
  const cardId = keyMatch ? keyMatch[1] : CARD_ID_RE.test(srcKey) ? srcKey : undefined;
  return { cardId, variant: fallbackVariant };
}

function cuesForCardItem(
  item: Item,
  tl: Timeline,
  opts?: CutMomentsOptions,
): { cues: CardCue[]; cardId?: string } {
  if (!opts?.cardCues && !opts?.editId) return { cues: [] };
  const src = tl.sources[item.src];
  const fallbackVariant = opts.variant ?? tl.name;
  const ref = parseCardRef(item.src, src, fallbackVariant);
  const cardDurS = item.len / tl.fps;
  const srcDurS = src && src.fps > 0 && src.dur > 0 ? src.dur / src.fps : cardDurS;
  const maxS = Math.max(cardDurS, srcDurS);
  if (opts.cardCues) {
    const raw =
      (ref.cardId ? opts.cardCues[ref.cardId] : undefined) ??
      opts.cardCues[item.src] ??
      (src?.file ? opts.cardCues[src.file] : undefined);
    if (raw) return { cues: normalizeCardCues(raw, maxS), cardId: ref.cardId };
  }
  if (opts.editId && ref.cardId && ref.variant) {
    return { cues: readCardCues(opts.editId, ref.variant, ref.cardId, maxS), cardId: ref.cardId };
  }
  return { cues: [], cardId: ref.cardId };
}

/**
 * The moments sound effects mark on a cut around speech: exact prioritized visual impact cues for placed cards
 * (`cardStartS + cue.at`, across V2..V9), and a fallback pop where a cueless V2 card comes in. Cards are the edit's own
 * clips (`TimelineSource.file`). B-roll cutaways get none: they cover the speaker's jump cuts, and a whoosh on each one
 * made a talking-head cut sound like a game.
 */
export function cutMoments(tl: Timeline, opts?: CutMomentsOptions): SfxMoment[] {
  const fps = tl.fps;
  const out: SfxMoment[] = [];

  const pushCardCues = (i: Item, cues: readonly CardCue[], cardId?: string) => {
    const cardStartS = i.rec / fps;
    const cardDurS = i.len / fps;
    const srcFps = tl.sources[i.src]?.fps || fps;
    const inS = i.in > 0 && srcFps > 0 ? i.in / srcFps : 0;
    const speed = typeof i.speed === "number" && Number.isFinite(i.speed) && i.speed > 0 ? i.speed : 1;
    for (const cue of cues) {
      const relS = (cue.at - inS) / speed;
      if (relS < -1e-6 || relS > cardDurS + 1e-6) continue;
      out.push({
        at: r3(cardStartS + Math.max(0, relS)),
        prio: 5,
        types: sfxTypesForCueKind(cue.kind),
        kind: cue.kind,
        ...(cue.label ? { label: cue.label } : {}),
        ...(cardId ? { cardId } : {}),
        source: "card-cue",
      });
    }
  };

  for (const i of tl.tracks.V2.items) {
    if (i.enabled === false || !tl.sources[i.src]?.file) continue;
    const { cues, cardId } = cuesForCardItem(i, tl, opts);
    if (cues.length > 0) pushCardCues(i, cues, cardId);
    else out.push({ at: i.rec / fps, prio: 3, types: ["pop", "click", "ding"] });
  }

  // Also emit exact card-cue moments for overlay cards placed on V3..V9
  if (opts?.cardCues || opts?.editId) {
    for (const tid of trackIdsOf(tl.tracks, "V", true)) {
      if (tid === "V2") continue;
      const track = tl.tracks[tid];
      if (!track) continue;
      for (const i of track.items) {
        if (i.enabled === false || i.len <= 0) continue;
        const src = tl.sources[i.src];
        if (!src?.file && !CARD_KEY_RE.test(i.src) && !CARD_ID_RE.test(i.src)) continue;
        const { cues, cardId } = cuesForCardItem(i, tl, opts);
        if (cues.length > 0) pushCardCues(i, cues, cardId);
      }
    }
  }

  return out.sort((a, b) => a.at - b.at || b.prio - a.prio);
}

/**
 * Lays the music bed on A2 from the song's start, as long as the cut (or the song), fading out at the end, with
 * dynamic `gain_db` ducking keyframes computed from ALL active voice tracks (A1 + speech-tagged A* tracks).
 */
export function layBed(tl: Timeline, song: TimelineSource, opts?: BedDuckOptions): Timeline {
  const end = cutEnd(tl);
  const len = Math.min(end, Math.floor((song.dur / song.fps) * tl.fps));
  if (len <= 0) return tl;
  const params = resolveDuckParams(opts);
  const spans = opts?.speechSpans ?? speechSpansOf(tl, { voiceTracks: opts?.voiceTracks, words: opts?.words });
  const bedBase: KeyedItem = {
    src: song.versionId,
    in: 0,
    len,
    rec: 0,
    gainDb: params.baseDb,
    fade_out: Math.min(len, Math.round(BED_FADE_S * tl.fps)),
  };
  const gainKeys = duckKeyframes(spans, bedBase, tl.fps, song.fps, params);
  const bed: KeyedItem = gainKeys.length ? { ...bedBase, keys: { gain_db: gainKeys } } : bedBase;
  return { ...tl, sources: { ...tl.sources, [song.versionId]: song }, tracks: { ...tl.tracks, A2: { ...tl.tracks.A2, items: [bed] } } };
}

/**
 * Sound effects across A3..A9 at the cut's moments (placeSfx's spacing, layering, per-cue maxS, and policy-aware gain).
 */
export function laySfx(
  tl: Timeline,
  sounds: SfxSound[],
  opts?: PlaceSfxOptions & CutMomentsOptions & { moments?: SfxMoment[] },
): Timeline {
  const moments = opts?.moments ?? cutMoments(tl, opts);
  const placed = placeSfx(moments, sounds, tl.fps, cutEnd(tl), opts);
  if (!placed.length) return tl;
  const sources = { ...tl.sources };
  const tracks = { ...tl.tracks } as Record<AnyTrackId, Track | undefined>;
  const byTrack = new Map<AnyTrackId, Item[]>();
  for (const p of placed) {
    sources[p.sound.versionId] = p.sound;
    const list = byTrack.get(p.track) ?? [];
    list.push({ src: p.sound.versionId, in: p.in ?? 0, len: p.len, rec: p.rec, gainDb: p.gainDb });
    byTrack.set(p.track, list);
  }
  for (const [trackId, items] of byTrack) {
    const existing = tracks[trackId];
    tracks[trackId] = {
      name: existing?.name ?? defaultTrackName(trackId),
      ...(existing?.mute !== undefined ? { mute: existing.mute } : {}),
      ...(existing?.hidden !== undefined ? { hidden: existing.hidden } : {}),
      items,
    };
  }
  return { ...tl, sources, tracks: tracks as Timeline["tracks"] };
}

/**
 * A draft's bed and sound effects, each laid once: music when the edit asks for it (bedSong) and A2 is empty, sound effects
 * when its set is the library's (and policy sfxStyle !== "none") and there is a card to mark and A3 is empty.
 * Returns the draft unchanged when nothing was laid. A planned cut has its own (plan.ts).
 */
export function laySound(
  edit: EditMeta,
  d: { timeline: Timeline; notes: string[] },
  opts?: { songLufs?: number },
): { timeline: Timeline; notes: string[] } {
  if (d.timeline.plan || edit.plan) return d;
  let { timeline } = d;
  const notes = [...d.notes];
  if (!timeline.tracks.A2.items.length && !notes.some((n) => n.startsWith(MUSIC_NOTE))) {
    const song = bedSong(edit);
    if (song) {
      const bedOpts: BedDuckOptions = {
        ...(edit.policy ? { policy: edit.policy } : {}),
        ...(typeof opts?.songLufs === "number" && Number.isFinite(opts.songLufs) ? { sourceLufs: opts.songLufs } : {}),
      };
      timeline = layBed(timeline, song.src, Object.keys(bedOpts).length ? bedOpts : undefined);
      if (timeline.tracks.A2.items.length) notes.push(`${MUSIC_NOTE}: ${song.title}, under the voice`);
    }
  }
  const cueOpts: CutMomentsOptions = edit.id ? { editId: edit.id } : {};
  const sfxStyle = edit.policy?.sfxStyle;
  if (
    sfxStyle !== "none" &&
    edit.bundle.sfxSet === "library" &&
    !timeline.tracks.A3.items.length &&
    !notes.some((n) => n.startsWith(SFX_NOTE)) &&
    cutMoments(timeline, cueOpts).length
  ) {
    const lib = (libraryDb().prepare("SELECT a.library_id FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?").get(edit.sources[0] ?? "") as { library_id: string } | undefined)?.library_id;
    const laid = lib ? laySfx(timeline, librarySounds(lib), { ...cueOpts, ...(sfxStyle ? { style: sfxStyle } : {}) }) : timeline;
    const placedCount = SFX_TRACKS.reduce((n, tr) => n + (laid.tracks[tr]?.items.length ?? 0), 0);
    if (placedCount > 0) {
      timeline = laid;
      notes.push(`${SFX_NOTE}: ${placedCount} on the cards`);
    }
  }
  return timeline === d.timeline ? d : { timeline, notes };
}
