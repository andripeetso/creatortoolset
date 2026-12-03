import { DEFAULT_EYELINE, isStillSource, TRACKS, type Item, type Timeline, type TrackId } from "../../contracts/editor";
import { editedSpan, playPlan, splitView, type ItemEdit, type TimelineItem, type TimelineView } from "../../contracts/edit-timeline";
import type { TimedWord } from "../library/transcribe";
import type { PathKey } from "./framing";
import { centreOn, fillZoom, fitted, pathIn, pickKey, tiltFor, tiltLimit, windowOf } from "./framing";

/**
 * A draft on Review's timeline, and the hand edits made there cut into the draft's next version with no AI.
 *
 * draftView is what Review draws under a version (contracts/edit-timeline.ts): every item keyed "<track>:<frame>".
 * applyEdits takes the same timeline and the edits made on that view, and returns the timeline they make. It reads
 * the edits through the functions Review's player reads them through (splitView, playPlan), so the frames the player
 * skips are the frames that go and the frames it holds are the frames a longer shot gains.
 *
 * What the render can play decides what is made (preview.ts: a speaker shot plays with its linked voice, B-roll over it):
 * - a speaker shot (V1): cut, taken out, an edge in (those words go, the rest moves up) or out (more of the take, the
 *   rest moves later); its voice goes with it;
 * - a voice (A1): cut, taken out, an edge in: the picture stays and plays silent there. It never moves or runs past its shot;
 * - B-roll and the other sound (V2, A2, A3): moved, trimmed, slipped, cut, copied, taken out. One dropped on another
 *   takes its place there. Under frames a speaker edit takes out it gets shorter at its end, its clip running on unbroken.
 * - a reframed speaker shot (a moment cut to 9:16, Item.path): its window held where the hand put it, or following
 *   another speaker or who talks again (Timeline.reframe), and that stays on the next versions' pieces of it.
 */

/** An edit that can't be made into a cut: the message is the whole line the person reads. */
export class EditRefused extends Error {}

const end = (i: { rec: number; len: number }) => i.rec + i.len;
/** Source frames as timeline frames, never more than there are. */
const recFrames = (n: number, sfps: number, fps: number) => Math.floor((n * fps) / sfps);
/** An OTIO marker colour (RED) as Review names it (Red). */
const colourName = (c: string) => (c ? c[0]!.toUpperCase() + c.slice(1).toLowerCase() : c);

/** The draft as Review's timeline. `words`: each source's transcript, for the words lane and each shot's label. */
export function draftView(tl: Timeline, words: Record<string, TimedWord[]> = {}): TimelineView {
  const off = (track: TrackId, i: Item) => i.enabled === false || !!tl.tracks[track].mute || (track === "V2" && !!tl.tracks.V2.hidden);
  const said: TimelineView["words"] = [];
  const line = new Map<number, string>(); // a shot's first words, by its frame
  for (const a of tl.tracks.A1.items) {
    if (off("A1", a)) continue;
    const sfps = tl.sources[a.src]?.fps || tl.fps;
    const s0 = a.in / sfps;
    const mine = (words[a.src] ?? []).filter((w) => w.e > s0 && w.s < s0 + a.len / tl.fps);
    for (const w of mine) {
      const rs = Math.max(a.rec, a.rec + Math.round((w.s - s0) * tl.fps));
      const re = Math.min(end(a), a.rec + Math.round((w.e - s0) * tl.fps));
      if (re > rs) said.push({ t: w.w, rs, re });
    }
    if (mine.length) line.set(a.rec, mine.slice(0, 7).map((w) => w.w).join(" "));
  }
  /** A reframed shot's window and the paths it can take, over its own frames (TimelineItem.window). */
  const windowIn = (i: Item, s: Timeline["sources"][string], sfps: number): TimelineItem["window"] => {
    const r = tl.reframe?.[i.src];
    if ((!i.path?.length && !r) || !s?.w) return undefined;
    const [inS, lenS] = [i.in / sfps, i.len / tl.fps];
    const follow = Object.fromEntries([["0", r?.auto], ...Object.entries(r?.speakers ?? {})].filter((e): e is [string, PathKey[]] => !!e[1]?.length).map(([k, keys]) => [k, pathIn(keys, inS, lenS)]));
    const w = Math.round(windowOf(s, tl.width, tl.height, i.zoom ?? fillZoom(s, tl.width, tl.height)) * 1e4) / 1e4;
    return { path: i.path ?? [{ t: 0, x: 0.5 }], from: Math.round(inS * 1000) / 1000, w, follow, ...(i.crop ? { crop: i.crop } : {}) };
  };
  const item = (track: TrackId, i: Item): TimelineItem => {
    const s = tl.sources[i.src];
    const sfps = s?.fps || tl.fps;
    const window = track === "V1" ? windowIn(i, s, sfps) : undefined;
    const name = s?.name ?? i.src;
    const text = track === "V1" || track === "A1" ? line.get(i.rec) : undefined;
    return {
      key: `${track}:${i.rec}`,
      track,
      rec: i.rec,
      len: i.len,
      label: text ?? name,
      ...(text ? { detail: name } : {}),
      src: i.src,
      ...(track === "V1" && i.zoom ? { zoom: i.zoom } : {}),
      ...(track === "V1" && i.pan ? { pan: i.pan } : {}),
      ...(track === "V1" && i.tilt ? { tilt: i.tilt } : {}),
      ins: Math.round((i.in / sfps) * 1000) / 1000,
      // a voice has no room of its own: it runs for as long as its shot does
      before: track === "A1" ? 0 : recFrames(i.in, sfps, tl.fps),
      after: track === "A1" || !s ? 0 : isStillSource(s) ? Math.round(tl.fps * 3600) : Math.max(0, recFrames(s.dur - i.in, sfps, tl.fps) - i.len),
      ...(off(track, i) ? { off: true } : {}),
      ...(window ? { window } : {}),
    };
  };
  return {
    name: tl.name,
    fps: tl.fps,
    duration: Math.max(0, ...TRACKS.flatMap((t) => tl.tracks[t].items.filter((i) => !off(t, i)).map(end))),
    width: tl.width,
    height: tl.height,
    tracks: TRACKS.filter((t) => t === "V1" || t === "A1" || tl.tracks[t].items.length).map((t) => ({
      id: t,
      name: tl.tracks[t].name,
      items: [...tl.tracks[t].items].sort((a, b) => a.rec - b.rec).map((i) => item(t, i)),
    })),
    markers: tl.markers.map((m) => ({ frame: m.rec, name: m.name, color: colourName(m.color) })),
    words: said.sort((a, b) => a.rs - b.rs),
    flags: [],
  };
}

/** Why these edits can't be made on this view, one line per edit; empty when they all can. */
function refusals(items: TimelineItem[], edits: ItemEdit[]): string[] {
  const pieceOf = (e: ItemEdit) => items.find((i) => i.key === e.key);
  const why: string[] = [];
  for (const e of edits) {
    const it = items.find((i) => i.key === e.key);
    if (!it) why.push(`${e.label} is not on this version's timeline`);
    else if (!(TRACKS as readonly string[]).includes(e.track ?? it.track) || (e.track && (e.track[0] !== it.track[0] || e.track === "V1" || e.track === "A1")))
      why.push(`${e.label}: this editor has no layer ${e.track ?? it.track}`);
    else if (e.zoom !== undefined && (it.track !== "V1" || pieceOf(e)?.window)) why.push(`${e.label}: a reframe can't be made into a version here`);
    // the draft's render plays no speed (preview.ts rendersOf): said, never dropped
    else if (e.speed) why.push(`${e.label}: a speed change can't be made into a version here; change its speed in the editor`);
    else if (e.grade) why.push(`${e.label}: a colour change can't be made into a version here`);
    else if (e.crop && !pieceOf(e)?.window) why.push(`${e.label} is not reframed`);
    else if (e.crop && "speaker" in e.crop && !pieceOf(e)!.window!.follow[e.crop.speaker])
      why.push(`${e.label}: ${e.crop.speaker ? `Speaker ${e.crop.speaker}` : "who talks"} can't be followed in this shot`);
    else if (it.track === "A1" && (e.move || (e.head ?? 0) > 0 || (e.tail ?? 0) > 0)) why.push(`${e.label}: a voice stays with its picture, it can only be cut or removed`);
    else if (!e.remove && it.len + (e.head ?? 0) + (e.tail ?? 0) < 1) why.push(`${e.label} is trimmed to nothing: remove it`);
  }
  return why;
}

/** `tl` with the hand edits made on its view (draftView) cut in. Throws EditRefused, naming every edit it can't make. */
export function applyEdits(tl: Timeline, edits: ItemEdit[]): Timeline {
  const cut = splitView(draftView(tl), edits);
  const items = cut.tracks.flatMap((t) => t.items);
  const why = refusals(items, edits);
  if (why.length) throw new EditRefused(why.join(". "));
  const editOf = new Map(edits.map((e) => [e.key, e]));
  const plan = playPlan(cut, edits);
  // the window centred on a click, until its subject is followed
  const clickedAt = (i: Item, x: number) => {
    const s = tl.sources[i.src];
    return s?.w ? centreOn(x, windowOf(s, tl.width, tl.height, i.zoom ?? fillZoom(s, tl.width, tl.height))) : 0.5;
  };
  // the frames that go, joined where they touch
  const skips: [number, number][] = [];
  for (const [a, b] of [...plan.skips].sort((x, y) => x[0] - y[0])) {
    const last = skips.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else skips.push([a, b]);
  }
  /** A frame of the filed cut on the new timeline: the holds before it added, the frames taken out before it gone. */
  const at = (r: number) =>
    r + plan.holds.reduce((n, h) => n + (h.at < r ? h.frames : 0), 0) - skips.reduce((n, [a, b]) => n + Math.max(0, Math.min(b, r) - a), 0);
  const muted = (r: number) => plan.mutes.some(([a, b]) => r >= a && r < b);
  const sfps = (src: string) => tl.sources[src]?.fps || tl.fps;
  const toSrc = (frames: number, src: string) => Math.round((frames * sfps(src)) / tl.fps);
  const inOf = (i: TimelineItem) => Math.round((i.ins ?? 0) * sfps(i.src!));
  // each track as it was set (hidden, muted), its clips made below
  const tracks = Object.fromEntries(TRACKS.map((t) => [t, { ...tl.tracks[t], items: [] as Item[] }])) as Timeline["tracks"];

  // the speaker and his voice: each shot as its edit leaves it, cut where its voice goes silent or comes back
  const voiceOf = (v: Item) => (v.link ? tl.tracks.A1.items.find((a) => a.link === v.link && a.rec === v.rec && a.len === v.len) : undefined);
  let links = 0;
  for (const p of cut.tracks.find((t) => t.id === "V1")?.items ?? []) {
    const e = editOf.get(p.key);
    if (e?.remove) continue;
    const orig = tl.tracks.V1.items.find((i) => i.rec <= p.rec && p.rec < end(i))!;
    const voice = voiceOf(orig);
    const [head, tail] = [e?.head ?? 0, e?.tail ?? 0];
    const start = p.rec - head; // its first frame in the filed cut's frames (before the shot when it was made longer)
    const len = p.len + head + tail;
    // counted from the draft's own item, as its voice is below: the two stay on the same source frame
    const srcAt = (k: number) => orig.in + toSrc(start + k - orig.rec, orig.src);
    const src = tl.sources[orig.src];
    if (srcAt(0) < 0 || (src && !isStillSource(src) && srcAt(len) > src.dur)) throw new EditRefused(`${e?.label ?? p.label}: no more footage there`);
    const [bodyA, bodyB] = [p.rec + Math.max(0, -head), end(p) - Math.max(0, -tail)];
    // a frame it gained takes the voice of the edge it was pulled from
    const silent = (k: number) => !voice || muted(Math.min(bodyB - 1, Math.max(bodyA, start + k)));
    const rec = at(p.rec);
    const { link: _link, crop: _crop, ...shot } = orig;
    if (e?.zoom !== undefined) {
      delete shot.zoom;
      delete shot.pan;
      delete shot.tilt;
      if (e.zoom > 1) {
        shot.zoom = e.zoom;
        const f = src?.w ? fitted(src, tl.width, tl.height) : null;
        const clamp = (v: number, lim: number) => Math.round(Math.max(-lim, Math.min(lim, v)) * 100) / 100;
        if (e.pan !== undefined) {
          const pan = f ? clamp(e.pan, tiltLimit(f.w, tl.width, e.zoom)) : e.pan;
          if (pan) shot.pan = pan;
        }
        if (e.tilt !== undefined) {
          const tilt = f ? clamp(e.tilt, tiltLimit(f.h, tl.height, e.zoom)) : e.tilt;
          if (tilt) shot.tilt = tilt;
        } else if (e.pan === undefined && src?.w) {
          const autoTilt = tiltFor(src, tl.width, tl.height, e.zoom, DEFAULT_EYELINE);
          if (autoTilt) shot.tilt = autoTilt;
        }
      }
    }
    // a reframed shot's window: the one set by hand (held, or another source path), else its own; `from`: the path's 0 in its take's seconds
    const crop = e?.crop ?? orig.crop;
    const set = e?.crop;
    const keys = !set ? (orig.path ? { path: orig.path, from: orig.in / sfps(orig.src) } : null)
      : "x" in set ? { path: [{ t: 0, x: set.x }], from: 0 }
        // a clicked subject: its path once a computer followed it (preview.ts), held on the click until then
        : "subject" in set ? { path: tl.reframe?.[orig.src]?.picked?.[pickKey(set.subject)] ?? [{ t: 0, x: clickedAt(orig, set.subject.x) }], from: 0 }
          : { path: set.speaker ? tl.reframe![orig.src]!.speakers[set.speaker]! : tl.reframe![orig.src]!.auto, from: 0 };
    const hand = crop && !("speaker" in crop && !crop.speaker) ? { crop } : {};
    for (let k0 = 0, k = 1; k <= len; k++) {
      if (k < len && silent(k) === silent(k0)) continue;
      // the window's path from where this piece starts in its take
      const path = keys && pathIn(keys.path, srcAt(k0) / sfps(orig.src) - keys.from, (k - k0) / tl.fps);
      const here = { in: srcAt(k0), len: k - k0, rec: rec + k0, ...(path?.length ? { path } : {}), ...hand };
      if (silent(k0)) tracks.V1.items.push({ ...shot, ...here });
      else {
        // the intro (intro.ts) stays the intro while it still opens the cut
        const link = orig.link === "intro" && rec + k0 === 0 ? "intro" : `c${++links}`;
        tracks.V1.items.push({ ...shot, ...here, link });
        tracks.A1.items.push({ ...voice!, in: voice!.in + toSrc(start + k0 - voice!.rec, voice!.src), len: k - k0, rec: rec + k0, link });
      }
      k0 = k;
    }
  }
  if (tl.tracks.V1.items.length && !tracks.V1.items.length) throw new EditRefused("Nothing would be left of the cut");

  // B-roll and the other sound, in the filed cut's frames: the ones left alone first, an edited one over what it lands on
  const laid = Object.fromEntries(TRACKS.map((t) => [t, [] as Item[]])) as Record<TrackId, Item[]>;
  const lay = (track: TrackId, top: Item) => {
    laid[track] = laid[track].flatMap((o) => {
      if (end(o) <= top.rec || o.rec >= end(top)) return [o];
      return [
        ...(top.rec > o.rec ? [{ ...o, len: top.rec - o.rec }] : []),
        ...(end(o) > end(top) ? [{ ...o, rec: end(top), len: end(o) - end(top), in: o.in + toSrc(end(top) - o.rec, o.src) }] : []),
      ];
    });
    laid[track].push(top);
  };
  /** The draft's own item a piece or a copy comes from (its gain goes with it). */
  const origin = (p: TimelineItem): Item | undefined => {
    let q = p;
    for (let n = 0; q.copyOf && n < 50; n++) q = items.find((i) => i.key === q.copyOf) ?? { ...q, copyOf: undefined };
    return tl.tracks[q.track as TrackId]?.items.find((i) => i.rec <= q.rec && q.rec < end(i));
  };
  // a sound put on A1 by hand, or an L/J cut slid or trimmed apart from its shot: carried as the other sound is
  const bound = new Set(tl.tracks.V1.items.map(voiceOf).filter((a): a is Item => !!a));
  const loose = (p: TimelineItem) => {
    const o = origin(p);
    return !o || !bound.has(o);
  };
  const overlays = items.filter((p) => p.track !== "V1" && (p.track !== "A1" || loose(p)) && !editOf.get(p.key)?.remove);
  for (const edited of [false, true]) {
    for (const p of overlays) {
      const e = editOf.get(p.key);
      if (!!e !== edited) continue;
      const span = editedSpan(p, e);
      const first = Math.max(0, inOf(p) + toSrc((e?.slip ?? 0) - (e?.head ?? 0), p.src!));
      const item: Item = { ...origin(p), src: p.src!, in: first, len: span.len, rec: Math.max(0, span.rec) };
      delete item.link;
      if (edited) lay((e!.track ?? p.track) as TrackId, item);
      else laid[p.track as TrackId].push(item);
    }
  }
  // then onto the new timeline: shorter by the frames taken out under it, longer by the frames gained, as far as its clip goes
  for (const t of TRACKS) {
    for (const o of laid[t]) {
      const [a, b] = [at(o.rec), at(end(o))];
      const gone = skips.find(([x, y]) => o.rec >= x && o.rec < y); // its start was under frames taken out
      const first = o.in + (gone ? toSrc(Math.min(gone[1], end(o)) - o.rec, o.src) : 0);
      const src = tl.sources[o.src];
      const len = Math.min(b - a, src && !isStillSource(src) ? recFrames(src.dur - first, sfps(o.src), tl.fps) : b - a);
      if (len > 0) tracks[t].items.push({ ...o, in: first, rec: a, len });
    }
  }
  if (!TRACKS.some((t) => tracks[t].items.length)) throw new EditRefused("Nothing would be left of the cut");
  for (const t of TRACKS) tracks[t].items.sort((x, y) => x.rec - y.rec);
  const used = new Set(TRACKS.flatMap((t) => tracks[t].items.map((i) => i.src)));
  return {
    // everything the timeline carries that a cut doesn't touch (its size, its processing, its reframe paths, its plan)
    ...tl,
    sources: Object.fromEntries(Object.entries(tl.sources).filter(([k]) => used.has(k))),
    tracks,
    markers: tl.markers.map((m) => ({ ...m, rec: at(m.rec) })),
    ...(tl.speakers ? { speakers: tl.speakers.map((x) => ({ ...x, rec: at(x.rec), len: at(x.rec + x.len) - at(x.rec) })).filter((x) => x.len > 0) } : {}),
  };
}
