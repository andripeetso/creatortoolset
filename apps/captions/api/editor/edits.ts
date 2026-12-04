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

const ADD_TRACKS = ["V2", "A2", "A3"];

/** A clip added by hand: where it can't go, why; undefined when it can. */
function addWhy(tl: Timeline, e: ItemEdit, cutEnd: number): string | undefined {
  const a = e.add!;
  const src = tl.sources[a.src];
  const sfps = src?.fps || tl.fps;
  if (!ADD_TRACKS.includes(a.track) || e.key.split(":")[0] !== a.track) return `${e.label}: a clip can only be added to V2, A2 or A3`;
  if (!src) return `${e.label}: no source ${a.src} on this timeline`;
  if (![a.in, a.rec, a.len].every(Number.isInteger) || a.rec < 0) return `${e.label} starts before the timeline or has no valid frames`;
  if (a.in < 0 || a.len < 1 || (!isStillSource(src) && a.in + a.len > src.dur)) return `${e.label}: no more footage there`;
  if (recFrames(a.len, sfps, tl.fps) < 1) return `${e.label} is too short to show`;
  // the same end a card's range is kept to (cards/place.ts rangeWindow)
  if (a.rec + recFrames(a.len, sfps, tl.fps) > cutEnd) return `${e.label} runs past the end of the cut`;
  return undefined;
}

/** A new take on a speaker shot: why it can't be made; undefined when it can. `items` is the cut view. */
function takeWhy(tl: Timeline, items: TimelineItem[], edits: ItemEdit[], e: ItemEdit): string | undefined {
  const t = e.take!;
  const it = items.find((i) => i.key === e.key)!;
  const src = tl.sources[t.src];
  if (it.track !== "V1") return `${e.label}: a new take can only replace a speaker shot`;
  if (!src) return `${e.label}: no source ${t.src} on this timeline`;
  if (isStillSource(src)) return `${e.label}: a still can't be a new take`;
  if (t.in < 0 || t.len < 1 || t.in + t.len > src.dur) return `${e.label}: no more footage there`;
  if (e.remove) return `${e.label} is taken out, so it can't get a new take`;
  if (e.split?.length) return `${e.label}: a new take replaces the whole shot, so it can't also be cut`;
  if (e.head || e.tail) return `${e.label}: a new take replaces the whole shot, so it can't also be trimmed`;
  if (items.some((v) => v.track === "A1" && v.rec < it.rec + it.len && it.rec < v.rec + v.len && edits.some((x) => x.key === v.key)))
    return `${e.label}: its voice is cut, so it can't get a new take`;
  return undefined;
}

/** Why these edits can't be made on this view, one line per edit; empty when they all can. */
function refusals(tl: Timeline, items: TimelineItem[], edits: ItemEdit[]): string[] {
  const pieceOf = (e: ItemEdit) => items.find((i) => i.key === e.key);
  const why: string[] = [];
  const cutEnd = Math.max(0, ...items.filter((i) => i.track === "V1").map(end));
  for (const e of edits) {
    if (e.add) {
      const w = addWhy(tl, e, cutEnd);
      if (w) why.push(w);
      continue;
    }
    const it = items.find((i) => i.key === e.key);
    if (!it) why.push(`${e.label} is not on this version's timeline`);
    else if (!(TRACKS as readonly string[]).includes(e.track ?? it.track) || (e.track && (e.track[0] !== it.track[0] || e.track === "V1" || e.track === "A1")))
      why.push(`${e.label}: this editor has no layer ${e.track ?? it.track}`);
    else if (e.zoom !== undefined && (it.track !== "V1" || pieceOf(e)?.window)) why.push(`${e.label}: a reframe can't be made into a version here`);
    // the draft's render plays no speed (preview.ts rendersOf): said, never dropped
    else if (e.speed) why.push(`${e.label}: a speed change can't be made into a version here; change its speed in the editor`);
    else if (e.grade) why.push(`${e.label}: a colour change can't be made into a version here`);
    else if (e.take) {
      const w = pieceOf(e)?.window ? `${e.label}: a reframed shot can't get a new take here` : takeWhy(tl, items, edits, e);
      if (w) why.push(w);
    }
    else if (e.crop && !pieceOf(e)?.window) why.push(`${e.label} is not reframed`);
    else if (e.crop && "speaker" in e.crop && !pieceOf(e)!.window!.follow[e.crop.speaker])
      why.push(`${e.label}: ${e.crop.speaker ? `Speaker ${e.crop.speaker}` : "who talks"} can't be followed in this shot`);
    else if (it.track === "A1" && (e.move || (e.head ?? 0) > 0 || (e.tail ?? 0) > 0)) why.push(`${e.label}: a voice stays with its picture, it can only be cut or removed`);
    else if (!e.remove && it.len + (e.head ?? 0) + (e.tail ?? 0) < 1) why.push(`${e.label} is trimmed to nothing: remove it`);
  }
  return why;
}

/**
 * What changed between two timelines, per track, in seconds: "V2 Roll: moved 1.00 s later", "V1 Take A: removed (was at
 * 0.00 s)", "A2 Music: added at 4.00 s". Clips are matched by source: same start in the source first, else the same
 * source where they overlap. [] = nothing changed.
 */
export function timelineDiff(before: Timeline, after: Timeline): string[] {
  const fps = after.fps || before.fps;
  const sec = (f: number) => `${(Math.abs(f) / fps).toFixed(2)} s`;
  const name = (tl: Timeline, i: Item) => tl.sources[i.src]?.name ?? i.src;
  const out: string[] = [];
  for (const t of TRACKS) {
    const was = [...before.tracks[t].items];
    const now = [...after.tracks[t].items];
    const pairs: [Item, Item][] = [];
    // each clip goes with the nearest candidate: an added clip from the same source at the same start stays apart
    const match = (ok: (b: Item, a: Item) => boolean) => {
      for (const b of [...was]) {
        const near = (a: Item) => Math.abs(a.rec - b.rec);
        const cands = now.filter((a) => a.src === b.src && ok(b, a));
        if (!cands.length) continue;
        const a = cands.reduce((p, q) => (near(q) < near(p) ? q : p));
        pairs.push([b, a]);
        now.splice(now.indexOf(a), 1);
        was.splice(was.indexOf(b), 1);
      }
    };
    match((b, a) => a.in === b.in); // same start in its source: moved, or trimmed at the end
    match((b, a) => a.rec < b.rec + b.len && b.rec < a.rec + a.len); // else where it overlaps: trimmed at the start
    for (const [b, a] of pairs) {
      const [dStart, dEnd] = [a.rec - b.rec, a.rec + a.len - (b.rec + b.len)];
      const moved = a.in === b.in && dStart !== 0;
      const later = (d: number) => `${sec(d)} ${d < 0 ? "earlier" : "later"}`;
      const what = [
        moved && `moved ${later(dStart)}`,
        !moved && dStart && `start ${later(dStart)}`,
        !moved && dEnd && `end ${later(dEnd)}`,
        moved && dEnd - dStart && `length ${dEnd - dStart > 0 ? "+" : "-"}${sec(dEnd - dStart)}`,
      ].filter(Boolean);
      if (what.length) out.push(`${t} ${name(after, a)}: ${what.join(", ")}`);
    }
    for (const b of was) out.push(`${t} ${name(before, b)}: removed (was at ${sec(b.rec)})`);
    for (const a of now) out.push(`${t} ${name(after, a)}: added at ${sec(a.rec)}`);
  }
  return out;
}

/** `tl` with the hand edits made on its view (draftView) cut in. Throws EditRefused, naming every edit it can't make. */
export function applyEdits(tl: Timeline, edits: ItemEdit[]): Timeline {
  const cut = splitView(draftView(tl), edits);
  const items = cut.tracks.flatMap((t) => t.items);
  const why = refusals(tl, items, edits);
  if (why.length) throw new EditRefused(why.join(". "));
  const sfps = (src: string) => tl.sources[src]?.fps || tl.fps;
  // a new take is a shot whose length changes: as much as a tail edit of that length (its frames held or skipped after)
  const made = edits.map((e): ItemEdit => (e.take ? { ...e, tail: recFrames(e.take.len, sfps(e.take.src), tl.fps) - items.find((i) => i.key === e.key)!.len } : e));
  const editOf = new Map(made.map((e) => [e.key, e]));
  const plan = playPlan(cut, made);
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
    const orig0 = tl.tracks.V1.items.find((i) => i.rec <= p.rec && p.rec < end(i))!;
    // a new take: the shot and its voice are cut from it, from the frame the shot starts at (its length is the tail edit)
    const take = e?.take;
    const orig = take ? { ...orig0, src: take.src, in: take.in, rec: p.rec } : orig0;
    const voice = take && voiceOf(orig0) ? { ...voiceOf(orig0)!, src: take.src, in: take.in, rec: p.rec } : voiceOf(orig0);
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
  // clips added by hand go on last, over what they land on (placeCards' cutaway rule: what is under them is cut or split)
  for (const e of edits) if (e.add) lay(e.add.track as TrackId, { src: e.add.src, in: e.add.in, len: recFrames(e.add.len, sfps(e.add.src), tl.fps), rec: e.add.rec, ...(e.gain ? { gainDb: e.gain } : {}) });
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
