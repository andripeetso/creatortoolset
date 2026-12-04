import type { Item, Timeline, TimelineSource } from "../../../contracts/editor";
import { rulesAt } from "../broll";
import { noPicture } from "../timeline";

/**
 * Where a card goes on the cut, in code: a full-frame cutaway on the B-roll track over the first shot of its line, by
 * the B-roll step's own rules (broll.ts): never in the hook, never over the last line, 1.2 to 2.4 s, his face at the
 * head of the shot and the cutaway ending on his cut. A cutaway covers the picture and keeps his voice (preview.ts).
 */

export interface Window {
  rec: number;
  len: number;
}

/** The room a card has over the line `lineId` (a marker's name), in timeline frames; null when there is none.
 * `whole`: a person's note asked for the whole line covered, so the card takes its whole shot, hook and last line too. */
export function cardWindow(tl: Timeline, lineId: string, whole = false): Window | null {
  const at = tl.markers.find((m) => m.name === lineId)?.rec;
  const shot = tl.tracks.V1.items.find((i) => i.rec === at);
  if (!shot) return null;
  if (whole) return { rec: shot.rec, len: shot.len };
  // the last line is the call to action: from its marker on, nothing covers his face
  const ctaFrom = Math.max(...tl.markers.map((m) => m.rec));
  const r = rulesAt(tl.fps);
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
}

/** The source frame a range's start sits on, on the V1 shot it starts in (undefined over a gap): kept with the request. */
export function anchorOf(tl: Timeline, sec: number): { src: string; in: number } | undefined {
  const rec = Math.round(sec * tl.fps);
  const shot = tl.tracks.V1.items.find((i) => i.rec <= rec && rec < i.rec + i.len);
  if (!shot) return undefined;
  const sfps = tl.sources[shot.src]?.fps || tl.fps;
  return { src: shot.src, in: Math.round(shot.in + ((rec - shot.rec) * sfps) / tl.fps) };
}

/** A card asked for over seconds, moved to where its footage now sits on `tl` (anchorOf); the seconds as they are when that footage is gone. */
export function placeAt(tl: Timeline, at: { from: number; to: number }, anchor?: { src: string; in: number }): { from: number; to: number } {
  if (!anchor) return at;
  for (const i of tl.tracks.V1.items) {
    const sfps = tl.sources[i.src]?.fps || tl.fps;
    if (i.src !== anchor.src || anchor.in < i.in || anchor.in >= i.in + (i.len * sfps) / tl.fps) continue;
    const rec = i.rec + Math.round(((anchor.in - i.in) * tl.fps) / sfps);
    return { from: rec / tl.fps, to: rec / tl.fps + (at.to - at.from) };
  }
  return at;
}

/** A range in seconds on the cut, in timeline frames; null when it starts before the cut or runs past its end. */
function rangeWindow(tl: Timeline, at: { from: number; to: number }): Window | null {
  const rec = Math.round(at.from * tl.fps);
  const end = Math.round(at.to * tl.fps);
  const cutEnd = Math.max(0, ...tl.tracks.V1.items.map((i) => i.rec + i.len));
  return rec >= 0 && end > rec && end <= cutEnd ? { rec, len: end - rec } : null;
}

/**
 * Lays the cards over `tl` (a copy comes back; the speaker track is untouched). Cards placed before are taken off
 * first, so a version cut again gets them where its lines are now. A B-roll cutaway under a card goes. A card with no
 * room, or whose take is no longer in the version, is left out with a note; so is one that would cover a card laid before it.
 */
export function placeCards(tl: Timeline, cards: CardClip[]): { timeline: Timeline; notes: string[] } {
  const out = structuredClone(tl);
  const notes: string[] = [];
  const own = new Set(Object.keys(out.sources).filter((k) => out.sources[k]!.file));
  for (const k of own) delete out.sources[k];
  let v2 = out.tracks.V2.items.filter((i) => !own.has(i.src));
  const min = rulesAt(out.fps).min;
  const cover = noPicture(out);
  const laid: Window[] = [];
  for (const c of cards) {
    const w = c.at ? rangeWindow(out, c.at) : c.line ? cardWindow(out, c.line, c.whole) : null;
    // the clip is as long as its room was when it was drawn: it ends on his cut, as a cutaway does, however long the room is now
    // (a hair added before the floor: at 29.97 and 23.976 frames a second, n * fps / fps comes out just under n)
    const len = Math.min(w?.len ?? 0, Math.floor((c.source.dur * out.fps) / c.source.fps + 1e-6));
    const rec = w ? w.rec + w.len - len : 0;
    if (!w || len < min || laid.some((p) => rec < p.rec + p.len && p.rec < rec + len)) {
      notes.push(`no room for “${c.text}” in this cut`);
      continue;
    }
    laid.push({ rec, len });
    // a cutaway under a card goes; in a cut with no picture the B-roll is the whole picture, so only the part under the card goes
    v2 = cover ? v2.flatMap((i) => around(i, rec, rec + len, out)) : v2.filter((i) => i.rec + i.len <= rec || i.rec >= rec + len);
    out.sources[c.key] = c.source;
    v2.push({ src: c.key, in: 0, len, rec });
  }
  out.tracks.V2.items = v2.sort((a, b) => a.rec - b.rec);
  return { timeline: out, notes };
}

/** What is left of a B-roll shot once timeline frames `a`..`b` are taken out of it: the part before, the part after (from the clip's later frames). */
function around(i: Item, a: number, b: number, tl: Timeline): Item[] {
  const end = i.rec + i.len;
  if (end <= a || i.rec >= b) return [i];
  const fps = tl.sources[i.src]?.fps ?? tl.fps;
  return [
    ...(i.rec < a ? [{ ...i, len: a - i.rec }] : []),
    ...(end > b ? [{ ...i, rec: b, len: end - b, in: i.in + Math.round(((b - i.rec) * fps) / tl.fps) }] : []),
  ];
}
