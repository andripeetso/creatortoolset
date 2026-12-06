import path from "node:path";
import { defaultTrackName, isTrackId, timelineTrackIds, TRACKS, type AnyTrackId, type Item, type Timeline, type TimelineSource, type Track } from "../../contracts/editor";
import type { TimelineView } from "../../contracts/timeline-import";
import { pathIn } from "./framing";

/**
 * The next round from a timeline sent back: a draft exported to an editing app (OTIO, FCPXML, FCP 7 XML, EDL), changed
 * there, and read back through Review's parser (contracts/timeline-import.ts). What the editing app says is the truth:
 * every cut, clip, in point and track (V1..V9, A1..A9) as the file has it. What the file can't say (a shot's framing, a
 * reframed shot's window, a clip's gain, planned shot effects) comes from the draft's own item that clip was cut from,
 * the one of the same file and track whose frames it shares most. Newly added library or local clips are registered
 * cleanly in `sources` so editors can drop fresh footage in their NLE and round-trip back without losing work.
 *
 * OTIO, FCPXML, and FCP 7 XML carry all active V1..V9 and A1..A9 tracks; EDL carries its track(s) while keeping any
 * tracks the EDL does not carry.
 */

export type SentBackFormat = "otio" | "fcpxml" | "xml" | "edl";
/** The file's format, sniffed as the parser does. */
export const formatOf = (text: string): SentBackFormat => {
  const head = text.slice(0, 4000);
  return /^\s*\{/.test(head) ? "otio" : /<fcpxml[\s>]/.test(head) ? "fcpxml" : /<xmeml[\s>]/.test(head) ? "xml" : "edl";
};

export class SentBackRefused extends Error {}

const ALL_TRACKS: readonly AnyTrackId[] = [
  "V1", "V2", "V3", "V4", "V5", "V6", "V7", "V8", "V9",
  "A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9",
];

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".heic", ".heif", ".avif", ".tiff", ".tif", ".bmp"]);
const AUDIO_EXTS = new Set([".wav", ".mp3", ".m4a", ".aac", ".ogg", ".flac", ".aif", ".aiff", ".opus"]);

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
const end = (i: { rec: number; len: number }) => i.rec + i.len;
const stem = (p: string) => safeDecode(p.split(/[/\\]/).pop() ?? p).replace(/\.[^.]+$/, "").toLowerCase();

export type ExtraSourceMap = Record<string, { source: TimelineSource; path?: string }>;

/**
 * Resolves each imported file key (`paths`: key → path) to a source key in `sources`.
 * Existing draft sources match first (exact path, file stem, or library title), then optional `extra` library sources;
 * any newly added external/local clip is registered cleanly as a new `TimelineSource` instead of failing.
 */
function resolveSources(
  draft: Timeline,
  files: Record<string, string>,
  paths: Record<string, string>,
  lanes: TimelineView["tracks"],
  extra?: ExtraSourceMap,
): { keys: Record<string, string>; sources: Record<string, TimelineSource> } {
  const sources: Record<string, TimelineSource> = { ...draft.sources };
  const keys: Record<string, string> = {};
  const draftKeys = Object.keys(draft.sources);
  const extraEntries = extra ? Object.values(extra) : [];

  for (const [k, p] of Object.entries(paths)) {
    const pStem = stem(p);
    const hit =
      draftKeys.find((d) => files[d] === p) ??
      draftKeys.find((d) => files[d] && stem(files[d]!) === pStem) ??
      draftKeys.find((d) => draft.sources[d]!.name.toLowerCase() === pStem);
    if (hit) {
      keys[k] = hit;
      continue;
    }
    const extraHit =
      extraEntries.find((e) => e.path && e.path === p) ??
      extraEntries.find((e) => e.path && stem(e.path) === pStem) ??
      extraEntries.find((e) => e.source.name.toLowerCase() === pStem);
    if (extraHit) {
      const id = extraHit.source.versionId;
      sources[id] = extraHit.source;
      keys[k] = id;
      continue;
    }
    // Newly added local/external clip from the NLE: register cleanly in sources
    const base = safeDecode(p.split(/[/\\]/).pop() ?? p);
    const ext = path.extname(base).toLowerCase();
    const clipName = base.replace(/\.[^.]+$/, "") || base || "Clip";
    const slug = clipName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 32) || "clip";
    let newId = `local_${slug}`;
    for (let n = 2; newId in sources; n++) newId = `local_${slug}_${n}`;
    const itemsUsing = lanes.flatMap((l) => l.items.filter((i) => i.src === k && !i.off));
    const onAudioOnly = itemsUsing.length > 0 && itemsUsing.every((i) => i.track.startsWith("A"));
    const mediaKind: "video" | "audio" | "image" = IMAGE_EXTS.has(ext)
      ? "image"
      : AUDIO_EXTS.has(ext) || onAudioOnly
        ? "audio"
        : "video";
    const maxFrames = itemsUsing.reduce(
      (m, i) => Math.max(m, Math.ceil((i.ins ?? 0) * draft.fps) + i.len + (i.after ?? 0)),
      0,
    );
    sources[newId] = {
      versionId: newId,
      name: clipName,
      fps: draft.fps,
      tc: 0,
      dur: mediaKind === "image" ? 0 : Math.max(1, maxFrames),
      w: mediaKind === "audio" ? 0 : draft.width,
      h: mediaKind === "audio" ? 0 : draft.height,
      ...(mediaKind === "image" ? { sound: false } : {}),
      mediaKind,
      local: true,
      localPath: p,
    };
    keys[k] = newId;
  }
  return { keys, sources };
}

/** Timeline frames as the source's frames. */
const srcFrames = (sources: Record<string, TimelineSource>, fps: number, frames: number, src: string) =>
  Math.round((frames * (sources[src]?.fps || fps)) / fps);

/** The draft's item on `track` an imported clip was cut from: same source, the most source frames shared (else the nearest: more of the same take). */
function origin(draft: Timeline, sources: Record<string, TimelineSource>, track: AnyTrackId, it: Item): Item | undefined {
  let best: Item | undefined;
  let most = -Infinity;
  const last = (i: Item) => i.in + srcFrames(sources, draft.fps, i.len, i.src);
  for (const o of draft.tracks[track]?.items ?? []) {
    if (o.src !== it.src) continue;
    const shared = Math.min(last(o), last(it)) - Math.max(o.in, it.in);
    if (shared > most) [best, most] = [o, shared];
  }
  return best;
}

/**
 * The fields the file can't carry, from the clip's origin: a reframed shot's window re-cut to where the clip now starts,
 * a fade only where the clip still starts or ends where its origin did.
 */
function carried(draft: Timeline, sources: Record<string, TimelineSource>, track: AnyTrackId, it: Item): Item {
  const o = origin(draft, sources, track, it);
  if (!o) return it;
  const { src: _s, in: _i, len: _l, rec: _r, link: _k, path: winPath, fade_in, fade_out, ...rest } = o;
  const sfps = sources[it.src]?.fps || draft.fps;
  const moved = winPath?.length ? pathIn(winPath, (it.in - o.in) / sfps, it.len / draft.fps) : [];
  const ends = (i: Item) => i.in + srcFrames(sources, draft.fps, i.len, i.src);
  return { ...rest, ...it, ...(moved.length ? { path: moved } : {}), ...(fade_in && it.in === o.in ? { fade_in } : {}), ...(fade_out && ends(it) === ends(o) ? { fade_out } : {}) };
}

/**
 * The speaker (V1) and their voice (A1) linked as the renders play them (preview.ts: a shot plays the voice linked to it,
 * from the same frame): each shot cut where a voice starts or ends under it, each piece linked to the voice under it.
 * A voice under no shot stays on A1 unlinked (the files carry it; the preview has no picture to play it with), except a
 * take with no picture (a voice recording): the writers leave its shot out, so it gets its shot back, linked.
 */
function linked(draft: Timeline, sources: Record<string, TimelineSource>, v1: Item[], a1: Item[]): { V1: Item[]; A1: Item[] } {
  // a piece of an item: its window re-cut, a fade only on the piece at that end
  const cutAt = (i: Item, a: number, b: number): Item => {
    const { path: winPath, fade_in, fade_out, ...rest } = i;
    const sub = winPath?.length ? pathIn(winPath, (a - i.rec) / draft.fps, (b - a) / draft.fps) : [];
    return { ...rest, in: i.in + srcFrames(sources, draft.fps, a - i.rec, i.src), rec: a, len: b - a, ...(sub.length ? { path: sub } : {}), ...(fade_in && a === i.rec ? { fade_in } : {}), ...(fade_out && b === end(i) ? { fade_out } : {}) };
  };
  const V1: Item[] = [];
  const A1: Item[] = [];
  let n = 0;
  // the draft's intro (intro.ts): the piece of its video that still opens the cut stays the intro
  const intro = draft.tracks.V1.items.find((i) => i.link === "intro" && i.rec === 0)?.src;
  for (const v of v1) {
    const edges = [...new Set([v.rec, end(v), ...a1.flatMap((a) => [a.rec, end(a)]).filter((f) => f > v.rec && f < end(v))])].sort((x, y) => x - y);
    for (let k = 1; k < edges.length; k++) {
      const [a, b] = [edges[k - 1]!, edges[k]!];
      const voice = a1.find((x) => x.rec <= a && end(x) >= b);
      const { link: _l, ...pic } = cutAt(v, a, b);
      if (!voice) V1.push(pic);
      else {
        const link = a === 0 && v.src === intro ? "intro" : `c${++n}`;
        V1.push({ ...pic, link });
        A1.push({ ...cutAt(voice, a, b), link });
      }
    }
  }
  // the voice's frames under no shot
  const bare = (x: Item, a: number, b: number) => {
    const { link: _l, ...piece } = cutAt(x, a, b);
    if (sources[x.src]?.w) return void A1.push(piece);
    const link = `c${++n}`;
    const { fade_in: _fi, fade_out: _fo, gainDb: _g, ...shot } = piece;
    V1.push(carried(draft, sources, "V1", { ...shot, link }));
    A1.push({ ...piece, link });
  };
  for (const x of a1) {
    let at = x.rec;
    for (const v of v1.filter((v) => end(v) > x.rec && v.rec < end(x)).sort((p, q) => p.rec - q.rec)) {
      if (v.rec > at) bare(x, at, v.rec);
      at = Math.max(at, end(v));
    }
    if (at < end(x)) bare(x, at, end(x));
  }
  V1.sort((p, q) => p.rec - q.rec);
  for (const i of A1) if (!i.link) delete i.link;
  return { V1, A1: A1.sort((p, q) => p.rec - q.rec) };
}

/** Resolves each parsed lane to a canonical track id (V1..V9, A1..A9), preferring draft track names. */
function mapLaneIds(draft: Timeline, shown: TimelineView["tracks"], format: SentBackFormat): AnyTrackId[] {
  const draftTrackIds = timelineTrackIds(draft.tracks);
  const byName = (t: TimelineView["tracks"][number]): AnyTrackId | undefined => {
    if (!t.name) return undefined;
    const kind = t.id[0];
    return (
      draftTrackIds.find((k) => k[0] === kind && draft.tracks[k]?.name === t.name) ??
      ALL_TRACKS.find((k) => k[0] === kind && defaultTrackName(k) === t.name)
    );
  };
  const fallback = (t: TimelineView["tracks"][number]): AnyTrackId => {
    // In FCPXML, V1 embeds A1 on lane 0, so unnamed connected audio lanes -1..-8 map to A2..A9
    if (format === "fcpxml" && t.id.startsWith("A")) {
      const idx = Number(t.id.slice(1));
      if (Number.isInteger(idx) && idx >= 1 && idx < 9) return `A${idx + 1}` as AnyTrackId;
    }
    return t.id as AnyTrackId;
  };
  const named = shown.map((t) => byName(t) ?? fallback(t));
  if (new Set(named).size === named.length) return named;
  return shown.map((t) => fallback(t));
}

/**
 * The draft as the timeline sent back has it. `view`/`paths`: importTimeline and timelineSources of the file; `files`:
 * the draft's sources as the export wrote their paths. Throws SentBackRefused with the line the person reads.
 */
export function fromSentBack(
  draft: Timeline,
  files: Record<string, string>,
  view: TimelineView,
  paths: Record<string, string>,
  format: SentBackFormat,
  extra?: ExtraSourceMap,
): Timeline {
  if (Math.abs(view.fps - draft.fps) > 0.01) throw new SentBackRefused(`The timeline sent back runs at ${view.fps} fps and the draft at ${draft.fps}: export it at the draft's frame rate`);
  const shown = view.tracks.filter((t) => t.id !== "V0" && t.items.some((i) => !i.off));
  const ids = mapLaneIds(draft, shown, format);
  const lanes = shown
    .map((t, k) => ({ ...t, id: ids[k]! }))
    .filter((t) => isTrackId(t.id));

  const usedKeys = new Set(lanes.flatMap((t) => t.items.flatMap((i) => (i.src && !i.off ? [i.src] : []))));
  const { keys, sources } = resolveSources(
    draft,
    files,
    Object.fromEntries(Object.entries(paths).filter(([k]) => usedKeys.has(k))),
    lanes,
    extra,
  );

  const read = (id: AnyTrackId): Item[] =>
    (lanes.find((t) => t.id === id)?.items ?? []).flatMap((i) => {
      if (i.off) return [];
      if (!i.src || i.ins === undefined) throw new SentBackRefused(`${i.label} on ${id} has no file the draft knows`);
      const src = keys[i.src];
      const s = src ? sources[src] : undefined;
      if (!src || !s) throw new SentBackRefused(`${i.label} on ${id} has no file the draft knows`);
      const sfps = s.fps || draft.fps;
      // an EDL's source in is the file's own timecode: from the file's first frame, as the other formats give it
      const secs = format === "edl" ? i.ins - s.tc / sfps : i.ins;
      const it: Item = { src, in: Math.max(0, Math.round(secs * sfps)), len: i.len, rec: i.rec };
      return [carried(draft, sources, id, it)];
    });

  // Preserve base TRACKS plus any V3..V9 / A4..A9 tracks present in either draft or sent-back timeline
  const trackIdSet = new Set<AnyTrackId>([...TRACKS, ...timelineTrackIds(draft.tracks), ...lanes.map((l) => l.id as AnyTrackId)]);
  const tracks = {} as Timeline["tracks"];
  for (const t of timelineTrackIds(trackIdSet)) {
    const lane = lanes.find((l) => l.id === t);
    const existing = draft.tracks[t];
    tracks[t] = {
      ...(existing ?? { name: lane?.name || defaultTrackName(t), items: [] }),
      items: [],
    } as Track;
  }

  const shots = read("V1");
  const hasExplicitA1 = lanes.some((l) => l.id === "A1");
  // In FCPXML/EDL without a separate A1 lane, a shot's own sound is the voice where the draft had that take's voice (or a new clip with sound)
  const voiced =
    (format === "fcpxml" || format === "edl") && !hasExplicitA1
      ? shots
          .filter((v) => draft.tracks.A1.items.some((a) => a.src === v.src) || (!(v.src in draft.sources) && sources[v.src]?.sound !== false))
          .map(({ src, in: i, len, rec }) => carried(draft, sources, "A1", { src, in: i, len, rec }))
      : read("A1");
  const { V1, A1 } = linked(draft, sources, shots, voiced);
  tracks.V1.items = V1;
  tracks.A1.items = A1;

  const multiTrack = format === "otio" || format === "fcpxml" || format === "xml";
  // an app that splits a stereo voice into one track per channel (A1 left, A2 right) sent its copy too: it is the same clip
  const same = (a: Item, b: Item) => a.src === b.src && a.in === b.in && a.rec === b.rec && a.len === b.len;

  for (const t of timelineTrackIds(tracks)) {
    if (t === "V1" || t === "A1") continue;
    const inFile = lanes.some((l) => l.id === t);
    if (multiTrack || inFile) {
      const items = read(t);
      tracks[t]!.items = t.startsWith("A") ? items.filter((i) => !voiced.some((v) => same(v, i))) : items;
    } else if (draft.tracks[t]) {
      tracks[t]!.items = draft.tracks[t]!.items;
    }
  }

  // Drop empty optional overlay tracks (V3..V9, A4..A9) that were neither in draft nor populated
  for (const t of timelineTrackIds(tracks)) {
    if (!(TRACKS as readonly string[]).includes(t) && !tracks[t]!.items.length) delete tracks[t];
  }

  const totalItems = timelineTrackIds(tracks).reduce((n, t) => n + (tracks[t]?.items.length ?? 0), 0);
  if (!totalItems) throw new SentBackRefused("Nothing of the draft is left on the timeline sent back");

  const used = new Set(timelineTrackIds(tracks).flatMap((t) => tracks[t]!.items.map((i) => i.src)));
  const notes = new Map(draft.markers.map((m) => [m.name, m.note]));
  return {
    ...draft,
    sources: Object.fromEntries(Object.entries(sources).filter(([k]) => used.has(k))),
    tracks,
    // an EDL has no markers: the draft's stay
    markers: format === "edl" ? draft.markers : view.markers.map((m) => ({ rec: m.frame, name: m.name, color: (m.color ?? "Blue").toUpperCase(), note: notes.get(m.name) ?? "" })),
    // who speaks when was measured on the old cut's frames
    speakers: undefined,
  };
}

/** What changed, in a few words for the draft's notes: clips and length before and after. */
export function sentBackSummary(before: Timeline, after: Timeline): string {
  const clips = (t: Timeline) => timelineTrackIds(t.tracks).reduce((n, k) => n + (k === "A1" ? 0 : (t.tracks[k]?.items.length ?? 0)), 0);
  const secs = (t: Timeline) => Math.max(0, ...timelineTrackIds(t.tracks).flatMap((k) => (t.tracks[k]?.items ?? []).map(end))) / t.fps;
  return `${clips(before)} → ${clips(after)} clips, ${secs(before).toFixed(1)} → ${secs(after).toFixed(1)} s`;
}

