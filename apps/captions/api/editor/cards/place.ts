import { defaultTrackName, trackIdsOf, type Item, type Timeline, type TimelineSource, type VideoOverlayTrackId } from "../../../contracts/editor";
import { rulesAt } from "../broll";
import { noPicture } from "../timeline";
import { MAX_CARD_SECONDS, MIN_CARD_SECONDS, type CardMode } from "./state";

/** Whether a timeline source is owned by the cards step (`card-*` key or `cards/...` file), as opposed to visualizers (`visuals/...`) or plan-generated clips (`gen/...`). */
export const isCardSource = (key: string, src?: Pick<TimelineSource, "file">): boolean =>
  key.startsWith("card-") || Boolean(src?.file && src.file.startsWith("cards/"));

/**
 * Where a card goes on the cut, in code: a full-frame cutaway on the B-roll track over the first shot of its line, by
 * the B-roll step's own rules (broll.ts): never in the hook, never over the last line, 1.2 to 2.4 s, his face at the
 * head of the shot and the cutaway ending on his cut. A cutaway covers the picture and keeps his voice (preview.ts).
 * Overlay cards (`mode: "overlay"`) default to V3 and composite non-destructively over lower tracks.
 */

export interface Window {
  rec: number;
  len: number;
}

/** Effective playback speed of a timeline item: finite `> 0`, defaulting to `1`. */
export const clipSpeed = (i: Pick<Item, "speed">): number =>
  typeof i.speed === "number" && Number.isFinite(i.speed) && i.speed > 0 ? i.speed : 1;

/** Cut end in timeline frames: from V1 items when present, else max end across all tracks (for voice-only timelines). */
export function cutEndOf(tl: Timeline): number {
  const v1 = tl.tracks.V1.items;
  if (v1.length) return Math.max(0, ...v1.map((i) => i.rec + i.len));
  const all = Object.values(tl.tracks).flatMap((t) => (t ? t.items : []));
  return Math.max(0, ...all.map((i) => i.rec + i.len));
}

/** The room a card has over the line `lineId` (a marker's name), in timeline frames; null when there is none.
 * `whole`: a person's note asked for the whole line covered, so the card spans all V1 items of that line, hook and last line too. */
export function cardWindow(tl: Timeline, lineId: string, whole = false): Window | null {
  const at = tl.markers.find((m) => m.name === lineId)?.rec;
  if (at === undefined) return null;
  const r = rulesAt(tl.fps);
  if (whole) {
    const nextRecs = tl.markers.map((m) => m.rec).filter((rec) => rec > at);
    const nextMarker = nextRecs.length ? Math.min(...nextRecs) : Infinity;
    const lineItems = tl.tracks.V1.items.filter((i) => i.rec >= at && i.rec < nextMarker);
    if (!lineItems.length) return null;
    const end = Math.max(...lineItems.map((i) => Math.min(i.rec + i.len, nextMarker)));
    const maxLen = Math.floor(MAX_CARD_SECONDS * tl.fps);
    const len = Math.min(end - at, maxLen);
    return len < r.min ? null : { rec: at, len };
  }
  const shot = tl.tracks.V1.items.find((i) => i.rec === at);
  if (!shot) return null;
  // the last line is the call to action: from its marker on, nothing covers his face
  const ctaFrom = Math.max(...tl.markers.map((m) => m.rec));
  const b = Math.min(shot.rec + shot.len, ctaFrom);
  let a = Math.max(shot.rec + r.gap, r.hook);
  if (b - a > r.max) a = b - r.max;
  return b - a < r.min ? null : { rec: a, len: b - a };
}

export interface CardClip {
  /** the source's key on the timeline */
  key: string;
  text: string;
  /** the line it sits on, by the marker's name; null when the version no longer has its take */
  line: string | null;
  /** or a range in seconds on the cut (a request, routes.ts): placed there instead of over a line */
  at?: { from: number; to: number };
  source: TimelineSource;
  whole?: boolean;
  /** "overlay": transparent clip composited over lower tracks (default V3); "cutaway" (default): opaque cutaway on V2 */
  mode?: CardMode;
  /** target video overlay track V2..V9 (defaults to V3 for overlay, V2 for cutaway) */
  track?: VideoOverlayTrackId;
}

/** The source frame a range's start sits on, on the V1 shot it starts in (undefined over a gap): kept with the request. */
export function anchorOf(tl: Timeline, sec: number): { src: string; in: number } | undefined {
  const rec = Math.round(sec * tl.fps);
  const shot = tl.tracks.V1.items.find((i) => i.rec <= rec && rec < i.rec + i.len);
  if (!shot) return undefined;
  const sfps = tl.sources[shot.src]?.fps || tl.fps;
  const spd = clipSpeed(shot);
  const exact = sfps === tl.fps && spd === 1;
  const raw = exact ? shot.in + (rec - shot.rec) : Math.round(shot.in + ((rec - shot.rec) * sfps * spd) / tl.fps);
  const maxIn = shot.in + Math.max(0, (exact ? shot.len : Math.floor((shot.len * sfps * spd) / tl.fps)) - 1);
  return { src: shot.src, in: Math.max(shot.in, Math.min(maxIn, raw)) };
}

/** A card asked for over seconds, moved to where its footage now sits on `tl` (anchorOf); the seconds as they are when that footage is gone. */
export function placeAt(tl: Timeline, at: { from: number; to: number }, anchor?: { src: string; in: number }): { from: number; to: number } {
  if (!anchor) return at;
  const dur = at.to - at.from;
  const cutEndSec = cutEndOf(tl) / tl.fps;
  for (const i of tl.tracks.V1.items) {
    const sfps = tl.sources[i.src]?.fps || tl.fps;
    const spd = clipSpeed(i);
    const exact = sfps === tl.fps && spd === 1;
    const shotSrcLen = exact ? i.len : (i.len * sfps * spd) / tl.fps;
    if (i.src !== anchor.src || anchor.in < i.in || anchor.in >= i.in + shotSrcLen) continue;
    const rec = i.rec + Math.round(((anchor.in - i.in) * tl.fps) / (sfps * spd));
    const newFrom = rec / tl.fps;
    const tol = (exact ? 0.5 / tl.fps : 0.5 / tl.fps + 0.5 / (sfps * spd)) + 1e-6;
    if (Math.abs(newFrom - at.from) <= tol) return at;
    return { from: newFrom, to: Math.min(newFrom + dur, cutEndSec) };
  }
  // head-trim resilience: if the shot's head moved past anchor.in, snap to i.rec when the card still overlaps the shot
  for (const i of tl.tracks.V1.items) {
    if (i.src !== anchor.src || !(anchor.in < i.in)) continue;
    const sfps = tl.sources[i.src]?.fps || tl.fps;
    const spd = clipSpeed(i);
    const cardEndSrc = anchor.in + Math.round(dur * sfps * spd);
    if (i.in < cardEndSrc) {
      const newFrom = i.rec / tl.fps;
      const remaining = (cardEndSrc - i.in) / (sfps * spd);
      return { from: newFrom, to: Math.min(newFrom + remaining, cutEndSec) };
    }
  }
  return at;
}

/**
 * A range in seconds on the cut, in timeline frames; null when it starts before the cut or after its end. One that runs
 * past the end stops at the end: a cut made shorter keeps the card over what is left of its place, not without it.
 */
function rangeWindow(tl: Timeline, at: { from: number; to: number }): Window | null {
  const rec = Math.round(at.from * tl.fps);
  const end = Math.min(Math.round(at.to * tl.fps), cutEndOf(tl));
  return rec >= 0 && end > rec ? { rec, len: end - rec } : null;
}

/**
 * Lays the cards over `tl` (a copy comes back; the speaker track is untouched). Cards placed before are taken off
 * all video overlay tracks (V2..V9) first, so a version cut again gets them where its lines are now; one that lies
 * where it goes already keeps its clip as it is (what a hand set on it: its zoom, its fades). An opaque cutaway
 * on V2 removes/splits underlying B-roll on V2; overlay cards (`mode === "overlay"`) and cards on V3..V9 never alter
 * V2 or any lower track. Overlaps are enforced per track so simultaneous cards on separate tracks (e.g. V3 + V4) are allowed.
 */
export function placeCards(tl: Timeline, cards: CardClip[]): { timeline: Timeline; notes: string[] } {
  const out = structuredClone(tl);
  const notes: string[] = [];
  const own = new Set(Object.keys(out.sources).filter((k) => isCardSource(k, out.sources[k])));
  for (const k of own) delete out.sources[k];
  const was = new Map<string, { track: VideoOverlayTrackId; item: Item }[]>();
  for (const tid of trackIdsOf(out.tracks, "V", true) as VideoOverlayTrackId[]) {
    const tr = out.tracks[tid];
    if (!tr) continue;
    for (const item of tr.items) if (own.has(item.src)) was.set(item.src, [...(was.get(item.src) ?? []), { track: tid, item }]);
    tr.items = tr.items.filter((i) => !own.has(i.src));
  }
  const lineMin = rulesAt(out.fps).min;
  const rangeMin = Math.max(1, Math.round(MIN_CARD_SECONDS * out.fps));
  const cover = noPicture(out);
  const laidByTrack = new Map<VideoOverlayTrackId, Window[]>();
  const touched = new Set<VideoOverlayTrackId>();
  for (const c of cards) {
    const track: VideoOverlayTrackId = c.track ?? (c.mode === "overlay" ? "V3" : "V2");
    const w = c.at ? rangeWindow(out, c.at) : c.line ? cardWindow(out, c.line, c.whole) : null;
    // the clip is as long as its room was when it was drawn: it ends on his cut, as a cutaway does, however long the room is now
    // (a hair added before the floor: at 29.97 and 23.976 frames a second, n * fps / fps comes out just under n)
    const len = Math.min(w?.len ?? 0, Math.floor((c.source.dur * out.fps) / c.source.fps + 1e-6));
    const rec = w ? w.rec + w.len - len : 0;
    const laid = laidByTrack.get(track) ?? [];
    const replacesV2 = track === "V2" && c.mode !== "overlay";
    const existing = replacesV2 ? [] : (out.tracks[track]?.items ?? []);
    const min = c.at ? rangeMin : lineMin;
    if (
      !w ||
      len < min ||
      laid.some((p) => rec < p.rec + p.len && p.rec < rec + len) ||
      existing.some((i) => rec < i.rec + i.len && i.rec < rec + len)
    ) {
      notes.push(`no room for “${c.text || c.key}” in this cut`);
      continue;
    }
    laid.push({ rec, len });
    laidByTrack.set(track, laid);
    if (!out.tracks[track]) out.tracks[track] = { name: defaultTrackName(track), items: [] };
    // Non-destructive overlay rule: only wipe/split underlying B-roll on V2 for opaque cutaways on V2
    if (replacesV2) {
      out.tracks.V2.items = cover
        ? out.tracks.V2.items.flatMap((i) => around(i, rec, rec + len, out))
        : out.tracks.V2.items.filter((i) => i.rec + i.len <= rec || i.rec >= rec + len);
    }
    out.sources[c.key] = c.source;
    const before = was.get(c.key);
    const same = before?.length === 1 && before[0]!.track === track && before[0]!.item.rec === rec && before[0]!.item.len === len ? before[0]!.item : null;
    out.tracks[track]!.items.push(same ?? { src: c.key, in: 0, len, rec });
    touched.add(track);
  }
  for (const tid of touched) {
    out.tracks[tid]!.items.sort((a, b) => a.rec - b.rec);
  }
  return { timeline: out, notes };
}

/** What is left of a B-roll shot once timeline frames `a`..`b` are taken out of it: the part before, the part after (from the clip's later frames). */
function around(i: Item, a: number, b: number, tl: Timeline): Item[] {
  const end = i.rec + i.len;
  if (end <= a || i.rec >= b) return [i];
  const fps = tl.sources[i.src]?.fps ?? tl.fps;
  const spd = clipSpeed(i);
  return [
    ...(i.rec < a ? [{ ...i, len: a - i.rec }] : []),
    ...(end > b ? [{ ...i, rec: b, len: end - b, in: i.in + Math.round(((b - i.rec) * fps * spd) / tl.fps) }] : []),
  ];
}
