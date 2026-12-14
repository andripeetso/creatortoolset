import { DEFAULT_EYELINE, defaultTrackName, isOverlayTrack, isStillSource, isTrackId, timelineTrackIds, TRACKS, type AnyTrackId, type EdjTrans, type Item, type Timeline, type TimelineSource, type Track } from "../../contracts/editor";
import { editedSpan, isEdgeCrop, playPlan, resolveClipKeys, splitView, type EdgeCrop, type ItemEdit, type TakeSwap, type TimelineItem, type TimelineView } from "../../contracts/edit-timeline";
import type { TimedWord } from "../library/transcribe";
import { coverZoom } from "./broll";
import { isSpeechTrack } from "./bed";
import type { PathKey } from "./framing";
import { centreOn, fillZoom, fitted, panLimit, pathIn, pickKey, tiltFor, tiltLimit, windowOf } from "./framing";
import { looksLikeMusicClip, looksLikeSfxOnMusicTrack, SFX_DB, SFX_TRACKS, type SfxTrackId } from "./sfx";

/**
 * A draft on Review's timeline, and the hand/agent edits cut into the draft's next version with no AI.
 *
 * draftView is what Review draws under a version (contracts/edit-timeline.ts): every item keyed "<track>:<frame>".
 * applyEdits takes the same timeline and the edits made on that view, and returns the timeline they make.
 * Supports unified editing across V1..V9 and A1..A9: add on any track (including blank timelines), V1 reorder/move/
 * speed/fades/transitions/crop/opacity/zoom/pan/tilt/rot, V2..V9 framing/opacity/rot/crop/fades/transitions/speed,
 * and independent A1 move/trim/extend for L/J-cuts and voiceovers.
 */

/** An edit that can't be made into a cut: the message is the whole line the person reads. */
export class EditRefused extends Error {}

type RichItem = Item & { rot?: number; opacity?: number; trans?: EdjTrans };

const end = (i: { rec: number; len: number }) => i.rec + i.len;
/** Source frames as timeline frames, never more than there are. */
const recFrames = (n: number, sfps: number, fps: number) => Math.floor((n * fps) / sfps);
/** Total timeline frames a take swap occupies (sum of each cut segment when multi-segment). */
const takeFrames = (tl: Timeline, t: TakeSwap): number => {
  const fps = tl.sources[t.src]?.fps || tl.fps;
  return t.cuts?.length
    ? t.cuts.reduce((n, [a, b]) => n + recFrames(b - a, fps, tl.fps), 0)
    : recFrames(t.len, fps, tl.fps);
};
/** Keeps fade_in and fade_out non-negative and within `len` so render filters never receive out-of-range fades. */
export function clampFades(item: Item, len: number): void {
  let fi = item.fade_in && item.fade_in > 0 ? Math.min(item.fade_in, len) : 0;
  let fo = item.fade_out && item.fade_out > 0 ? Math.min(item.fade_out, len) : 0;
  if (fi + fo > len) {
    const scale = len / (fi + fo);
    fi = Math.floor(fi * scale);
    fo = Math.floor(fo * scale);
  }
  if (fi > 0) item.fade_in = fi;
  else delete item.fade_in;
  if (fo > 0) item.fade_out = fo;
  else delete item.fade_out;
}
/** Subtract sorted non-overlapping [c0, c1) cuts from [a, b), returning remaining kept sub-spans. */
function subtractSpans(a: number, b: number, cuts: [number, number][]): [number, number][] {
  let out: [number, number][] = [[a, b]];
  for (const [c0, c1] of cuts) {
    out = out.flatMap(([x0, x1]): [number, number][] =>
      c1 <= x0 || c0 >= x1
        ? [[x0, x1]]
        : [...(c0 > x0 ? [[x0, c0] as [number, number]] : []), ...(c1 < x1 ? [[c1, x1] as [number, number]] : [])],
    );
  }
  return out.filter(([x0, x1]) => x1 > x0);
}
/** Apply unified visual/audio properties from an edit onto a timeline item. */
function applyItemMods(
  item: RichItem,
  e: ItemEdit | undefined,
  src: TimelineSource | undefined,
  tl: Timeline,
  track: AnyTrackId,
  keyCtx?: { srcIn: number; lenFrames: number; speed?: number },
): void {
  if (!e) return;
  const video = track[0] === "V";
  const audio = track[0] === "A";
  if (video) {
    if (e.zoom !== undefined || e.pan !== undefined || e.tilt !== undefined) {
      const f = src?.w && tl.width > 0 && tl.height > 0 ? fitted(src, tl.width, tl.height) : null;
      const clamp2 = (v: number, lim: number) => Math.round(Math.max(-lim, Math.min(lim, v)) * 100) / 100;
      const clampZoom = (v: number) => (Number.isFinite(v) ? Math.max(0.05, Math.min(10, v)) : 1);
      if (e.zoom !== undefined) {
        const z = clampZoom(e.zoom);
        delete item.zoom;
        delete item.pan;
        delete item.tilt;
        if (z !== 1) item.zoom = z;
        if (e.pan !== undefined && Number.isFinite(e.pan)) {
          const pan = f ? clamp2(e.pan, panLimit(f.w, tl.width, z)) : e.pan;
          if (pan) item.pan = pan;
        }
        if (e.tilt !== undefined && Number.isFinite(e.tilt)) {
          const tilt = f ? clamp2(e.tilt, tiltLimit(f.h, tl.height, z)) : e.tilt;
          if (tilt) item.tilt = tilt;
        } else if (track === "V1" && z > 1 && e.pan === undefined && src?.w) {
          const autoTilt = tiltFor(src, tl.width, tl.height, z, DEFAULT_EYELINE);
          if (autoTilt) item.tilt = autoTilt;
        }
      } else {
        const z = clampZoom(item.zoom ?? 1);
        if (item.zoom !== undefined) {
          if (z === 1) delete item.zoom;
          else item.zoom = z;
        }
        if (e.pan !== undefined) {
          const pan = Number.isFinite(e.pan) ? (f ? clamp2(e.pan, panLimit(f.w, tl.width, z)) : e.pan) : 0;
          if (pan === 0) delete item.pan;
          else item.pan = pan;
        }
        if (e.tilt !== undefined) {
          const tilt = Number.isFinite(e.tilt) ? (f ? clamp2(e.tilt, tiltLimit(f.h, tl.height, z)) : e.tilt) : 0;
          if (tilt === 0) delete item.tilt;
          else item.tilt = tilt;
        }
      }
    }
    if (e.rot !== undefined) {
      if (e.rot === 0) delete item.rot;
      else item.rot = e.rot;
    }
    if (e.opacity !== undefined) {
      if (e.opacity === 1) delete item.opacity;
      else item.opacity = e.opacity;
    }
    const ec = e.edgeCrop ?? (Array.isArray(e.crop) ? e.crop : undefined);
    if (ec) {
      if (ec.every((x) => x === 0)) delete item.crop;
      else (item as { crop?: Item["crop"] | EdgeCrop }).crop = ec;
    }
  }
  if (audio) {
    const g = e.gain !== undefined ? e.gain : e.gainDb;
    if (g !== undefined && Number.isFinite(g)) {
      const keyed = item as RichItem & { gain_db?: number };
      const gainKeys = keyed.keys?.gain_db;
      if (Array.isArray(gainKeys) && gainKeys.length > 0 && !(e.keys && e.keys.gain_db !== undefined)) {
        const finiteKeyVals = gainKeys.map((k) => k[1]).filter((v) => typeof v === "number" && Number.isFinite(v));
        const prevBase =
          typeof item.gainDb === "number" && Number.isFinite(item.gainDb)
            ? item.gainDb
            : typeof keyed.gain_db === "number" && Number.isFinite(keyed.gain_db)
              ? keyed.gain_db
              : finiteKeyVals.length
                ? Math.max(...finiteKeyVals)
                : 0;
        const delta = g - prevBase;
        if (Math.abs(delta) > 1e-6) {
          keyed.keys = {
            ...keyed.keys,
            gain_db: gainKeys.map(([f, v, ease]) => [
              f,
              Math.round(clampAudioGain((Number.isFinite(v) ? v : 0) + delta) * 100) / 100,
              ease ?? "ease",
            ]),
          };
        }
      }
      delete keyed.gain_db;
      if (g === 0 && track !== "A2") delete item.gainDb;
      else item.gainDb = g;
    }
  }
  if (e.keys !== undefined && (video || audio)) {
    const resolved = resolveClipKeys(e.keys, {
      srcIn: keyCtx?.srcIn ?? item.in,
      lenFrames: keyCtx?.lenFrames ?? item.len,
      tlFps: tl.fps,
      srcFps: src?.fps || tl.fps,
      speed: keyCtx?.speed ?? item.speed,
      trackKind: video ? "V" : "A",
      existing: item.keys,
    });
    if (resolved) item.keys = resolved;
    else delete item.keys;
  }
  if (e.fade_in !== undefined) {
    if (e.fade_in === 0) delete item.fade_in;
    else item.fade_in = e.fade_in;
  }
  if (e.fade_out !== undefined) {
    if (e.fade_out === 0) delete item.fade_out;
    else item.fade_out = e.fade_out;
  }
  if (e.trans !== undefined) {
    if (e.trans === null) delete item.trans;
    else item.trans = e.trans;
  }
}
/** An OTIO marker colour (RED) as Review names it (Red). */
const colourName = (c: string) => (c ? c[0]!.toUpperCase() + c.slice(1).toLowerCase() : c);

/** The draft as Review's timeline. `words`: each source's transcript, for the words lane and each shot's label. */
export function draftView(tl: Timeline, words: Record<string, TimedWord[]> = {}): TimelineView {
  const trackIds = timelineTrackIds(tl.tracks);
  const off = (track: AnyTrackId, i: Item) =>
    i.enabled === false || !!tl.tracks[track]?.mute || (track.startsWith("V") && track !== "V1" && !!tl.tracks[track]?.hidden);
  const said: TimelineView["words"] = [];
  const line = new Map<number, string>(); // a shot's first words, by its frame
  for (const a of tl.tracks.A1.items) {
    if (off("A1", a)) continue;
    const sfps = tl.sources[a.src]?.fps || tl.fps;
    const spd = typeof a.speed === "number" && Number.isFinite(a.speed) && a.speed > 0 ? a.speed : 1;
    const s0 = a.in / sfps;
    const mine = (words[a.src] ?? []).filter((w) => w.e > s0 && w.s < s0 + (a.len / tl.fps) * spd);
    for (const w of mine) {
      const rs = Math.max(a.rec, a.rec + Math.round(((w.s - s0) / spd) * tl.fps));
      const re = Math.min(end(a), a.rec + Math.round(((w.e - s0) / spd) * tl.fps));
      if (re > rs) said.push({ t: w.w, rs, re });
    }
    if (mine.length) line.set(a.rec, mine.slice(0, 7).map((w) => w.w).join(" "));
  }
  /** A reframed shot's window and the paths it can take, over its own frames (TimelineItem.window). */
  const windowIn = (i: Item, s: Timeline["sources"][string], sfps: number): TimelineItem["window"] => {
    const r = tl.reframe?.[i.src];
    if ((!i.path?.length && !r) || !s?.w) return undefined;
    const spd = typeof i.speed === "number" && Number.isFinite(i.speed) && i.speed > 0 ? i.speed : 1;
    const [inS, lenS] = [i.in / sfps, (i.len / tl.fps) * spd];
    const follow = Object.fromEntries([["0", r?.auto], ...Object.entries(r?.speakers ?? {})].filter((e): e is [string, PathKey[]] => !!e[1]?.length).map(([k, keys]) => [k, pathIn(keys, inS, lenS)]));
    const w = Math.round(windowOf(s, tl.width, tl.height, i.zoom ?? fillZoom(s, tl.width, tl.height)) * 1e4) / 1e4;
    const winCrop = i.crop && !Array.isArray(i.crop) ? i.crop : undefined;
    return { path: i.path ?? [{ t: 0, x: 0.5 }], from: Math.round(inS * 1000) / 1000, w, follow, ...(winCrop ? { crop: winCrop } : {}) };
  };
  const item = (track: AnyTrackId, i: Item): TimelineItem => {
    const s = tl.sources[i.src];
    const sfps = s?.fps || tl.fps;
    const window = track === "V1" ? windowIn(i, s, sfps) : undefined;
    const name = s?.name ?? i.src;
    const text = track === "V1" || track === "A1" ? line.get(i.rec) : undefined;
    const video = track[0] === "V";
    return {
      key: `${track}:${i.rec}`,
      track,
      rec: i.rec,
      len: i.len,
      label: text ?? name,
      ...(text ? { detail: name } : {}),
      src: i.src,
      ...(video && i.zoom ? { zoom: i.zoom } : {}),
      ...(video && i.pan ? { pan: i.pan } : {}),
      ...(video && i.tilt ? { tilt: i.tilt } : {}),
      ins: Math.round((i.in / sfps) * 1000) / 1000,
      before: recFrames(i.in, sfps, tl.fps),
      after: !s ? 0 : isStillSource(s) ? Math.round(tl.fps * 3600) : Math.max(0, recFrames(s.dur - i.in, sfps, tl.fps) - i.len),
      ...(off(track, i) ? { off: true } : {}),
      ...(window ? { window } : {}),
    };
  };
  return {
    name: tl.name,
    fps: tl.fps,
    duration: Math.max(0, ...trackIds.flatMap((t) => (tl.tracks[t]?.items ?? []).filter((i) => !off(t, i)).map(end))),
    width: tl.width,
    height: tl.height,
    tracks: trackIds.filter((t) => t === "V1" || t === "A1" || (tl.tracks[t]?.items.length ?? 0) > 0).map((t) => ({
      id: t,
      name: tl.tracks[t]!.name,
      items: [...tl.tracks[t]!.items].sort((a, b) => a.rec - b.rec).map((i) => item(t, i)),
    })),
    markers: tl.markers.map((m) => ({ frame: m.rec, name: m.name, color: colourName(m.color) })),
    words: said.sort((a, b) => a.rs - b.rs),
    flags: [],
  };
}

/** A clip added by hand: where it can't go, why; undefined when it can. When `cutEnd` > 0 is given, overlay tracks stay within the cut. */
function addWhy(tl: Timeline, e: ItemEdit, cutEnd?: number): string | undefined {
  const a = e.add!;
  const src = tl.sources[a.src];
  const sfps = src?.fps || tl.fps;
  if (!isTrackId(a.track) || e.key.split(":")[0] !== a.track) return `${e.label}: track must be V1..V9 or A1..A9`;
  if (!src) return `${e.label}: no source ${a.src} on this timeline`;
  if (a.track.startsWith("V") && (!(src.w > 0 && src.h > 0) || src.mediaKind === "audio")) return `${e.label}: source ${a.src} has no picture for ${a.track}`;
  if (a.track.startsWith("A")) {
    if (isStillSource(src)) return `${e.label}: a still can't be added to ${a.track}`;
    if ((src as { sound?: boolean }).sound === false) return `${e.label}: source ${a.src} has no sound for ${a.track}`;
  }
  if (![a.in, a.rec, a.len].every(Number.isInteger) || a.rec < 0) return `${e.label} starts before the timeline or has no valid frames`;
  if (a.in < 0 || a.len < 1 || (!isStillSource(src) && a.in + a.len > src.dur)) return `${e.label}: no more footage there`;
  if (recFrames(a.len, sfps, tl.fps) < 1) return `${e.label} is too short to show`;
  // V1/A1 adds (and adds onto a blank timeline where cutEnd === 0) define or extend the cut; overlay adds stay within an existing cut.
  if (cutEnd !== undefined && cutEnd > 0 && isOverlayTrack(a.track) && a.rec + recFrames(a.len, sfps, tl.fps) > cutEnd) {
    return `${e.label} runs past the end of the cut`;
  }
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
  if (!(src.w > 0 && src.h > 0) || src.mediaKind === "audio") return `${e.label}: source ${t.src} has no picture for a new take`;
  const sfps = src.fps || tl.fps;
  if (t.cuts?.length) {
    let prevB = 0;
    for (const [a, b] of t.cuts) {
      if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b <= a || b > src.dur) return `${e.label}: no more footage there`;
      if (a < prevB) return `${e.label}: take cuts must be in order without overlapping`;
      if (recFrames(b - a, sfps, tl.fps) < 1) return `${e.label}: new take is too short to show`;
      prevB = b;
    }
  } else {
    if (t.in < 0 || t.len < 1 || t.in + t.len > src.dur) return `${e.label}: no more footage there`;
    if (recFrames(t.len, sfps, tl.fps) < 1) return `${e.label}: new take is too short to show`;
  }
  if (e.remove) return `${e.label} is taken out, so it can't get a new take`;
  if (e.split?.length || it.from !== undefined || items.some((x) => x.from === it.key))
    return `${e.label}: a new take replaces the whole shot, so it can't also be cut`;
  if (e.head || e.tail) return `${e.label}: a new take replaces the whole shot, so it can't also be trimmed`;
  if (items.some((v) => v.track === "A1" && v.rec < it.rec + it.len && it.rec < v.rec + v.len && edits.some((x) => x.key === v.key)))
    return `${e.label}: its voice is cut, so it can't get a new take`;
  const orig0 = tl.tracks.V1.items.find((i) => i.rec <= it.rec && it.rec < end(i));
  const matchedVoice = orig0?.link
    ? tl.tracks.A1.items.find((a) => a.link === orig0.link && a.rec === orig0.rec && a.len === orig0.len)
    : undefined;
  if (orig0 && !matchedVoice && (orig0.link || tl.tracks.A1.items.some((a) => a.rec < end(orig0) && orig0.rec < end(a))))
    return `${e.label}: its voice is offset from its picture (L/J-cut), so it can't get a new take`;
  return undefined;
}

/** Why these edits can't be made on this view, one line per edit; empty when they all can. */
function refusals(tl: Timeline, items: TimelineItem[], edits: ItemEdit[]): string[] {
  const pieceOf = (e: ItemEdit) => items.find((i) => i.key === e.key);
  const why: string[] = [];
  for (const e of edits) {
    if (e.add) {
      const w = addWhy(tl, e);
      if (w) why.push(w);
      continue;
    }
    const it = items.find((i) => i.key === e.key);
    if (!it) {
      why.push(`${e.label} is not on this version's timeline`);
      continue;
    }
    if (e.track && (it.track === "V1" || it.track === "A1")) {
      why.push(`${e.label}: ${it.track === "A1" ? "a voice" : "a V1 shot"} can't move to another lane`);
      continue;
    }
    if (!isTrackId(e.track ?? it.track) || (e.track && (e.track[0] !== it.track[0] || !isOverlayTrack(e.track)))) {
      why.push(`${e.label}: this editor has no layer ${e.track ?? it.track}`);
      continue;
    }
    if (e.zoom !== undefined && (it.track[0] !== "V" || (it.track === "V1" && pieceOf(e)?.window))) {
      why.push(`${e.label}: a reframe can't be made into a version here`);
      continue;
    }
    if (e.speed !== undefined && !(typeof e.speed === "number" && Number.isFinite(e.speed) && e.speed >= 0.25 && e.speed <= 4)) {
      why.push(`${e.label}: speed must be between 0.25 and 4`);
      continue;
    }
    if (e.reorder !== undefined && (it.track !== "V1" || !Number.isInteger(e.reorder) || e.reorder < 0)) {
      why.push(`${e.label}: reorder must be a non-negative V1 slot index`);
      continue;
    }
    if (e.grade) {
      why.push(`${e.label}: a colour change can't be made into a version here`);
      continue;
    }
    if (e.take) {
      const w = pieceOf(e)?.window ? `${e.label}: a reframed shot can't get a new take here` : takeWhy(tl, items, edits, e);
      if (w) {
        why.push(w);
        continue;
      }
    }
    if (e.crop) {
      if (Array.isArray(e.crop)) {
        if (it.track[0] !== "V" || !isEdgeCrop(e.crop)) {
          why.push(`${e.label}: crop must be [left, top, right, bottom] in [0, 1) on a video track`);
          continue;
        }
      } else {
        if (!pieceOf(e)?.window) {
          why.push(`${e.label} is not reframed`);
          continue;
        }
        if ("speaker" in e.crop && !pieceOf(e)!.window!.follow[e.crop.speaker]) {
          why.push(`${e.label}: ${e.crop.speaker ? `Speaker ${e.crop.speaker}` : "who talks"} can't be followed in this shot`);
          continue;
        }
      }
    }
    if (!e.remove && it.len + (e.head ?? 0) + (e.tail ?? 0) < 1) {
      why.push(`${e.label} is trimmed to nothing: remove it`);
    }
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
  const cropEq = (x: unknown, y: unknown) => JSON.stringify(x ?? null) === JSON.stringify(y ?? null);
  const out: string[] = [];
  const trackIds = timelineTrackIds([...timelineTrackIds(before.tracks), ...timelineTrackIds(after.tracks)]);
  for (const t of trackIds) {
    const was = [...(before.tracks[t]?.items ?? [])];
    const now = [...(after.tracks[t]?.items ?? [])];
    const pairs: [RichItem, RichItem][] = [];
    // each clip goes with the nearest candidate: an added clip from the same source at the same start stays apart
    const match = (ok: (b: Item, a: Item) => boolean) => {
      for (const b of [...was]) {
        const near = (a: Item) => Math.abs(a.rec - b.rec);
        const cands = now.filter((a) => a.src === b.src && ok(b, a));
        if (!cands.length) continue;
        const a = cands.reduce((p, q) => (near(q) < near(p) ? q : p));
        pairs.push([b as RichItem, a as RichItem]);
        now.splice(now.indexOf(a), 1);
        was.splice(was.indexOf(b), 1);
      }
    };
    match((b, a) => a.in === b.in); // same start in its source: moved, or trimmed at the end
    match((b, a) => a.rec < b.rec + b.len && b.rec < a.rec + a.len); // else where it overlaps: trimmed at the start, slipped, or same-source take
    for (const [b, a] of pairs) {
      const [dStart, dEnd] = [a.rec - b.rec, a.rec + a.len - (b.rec + b.len)];
      const dIn = a.in - b.in;
      const moved = dIn === 0 && dStart !== 0;
      const later = (d: number) => `${sec(d)} ${d < 0 ? "earlier" : "later"}`;
      const sfps = after.sources[a.src]?.fps || before.sources[b.src]?.fps || fps;
      const srcSec = (f: number) => `${(Math.abs(f) / sfps).toFixed(2)} s`;
      // Distinguish same-source take swaps and slips from simple head trims (where source out-point is unchanged)
      const pureHeadTrim = dStart === 0 && dEnd !== 0 && Math.abs((a.in + (a.len * sfps) / fps) - (b.in + (b.len * sfps) / fps)) <= 1.5;
      const slipMsg = dStart === 0 && dIn !== 0 && !pureHeadTrim
        ? (t === "V1" || t === "A1" ? `different take (${dIn > 0 ? "+" : "-"}${srcSec(dIn)})` : `slipped ${dIn > 0 ? "+" : "-"}${srcSec(dIn)}`)
        : false;
      const bGain = b.gainDb ?? 0;
      const aGain = a.gainDb ?? 0;
      const bZoom = b.zoom ?? 1;
      const aZoom = a.zoom ?? 1;
      const bSpeed = b.speed ?? 1;
      const aSpeed = a.speed ?? 1;
      const bOpacity = b.opacity ?? 1;
      const aOpacity = a.opacity ?? 1;
      const bRot = b.rot ?? 0;
      const aRot = a.rot ?? 0;
      const aCrop = a.crop as Item["crop"] | EdgeCrop | undefined;
      const what = [
        moved && `moved ${later(dStart)}`,
        !moved && dStart && `start ${later(dStart)}`,
        slipMsg,
        !moved && dEnd && `end ${later(dEnd)}`,
        moved && dEnd - dStart && `length ${dEnd - dStart > 0 ? "+" : "-"}${sec(dEnd - dStart)}`,
        aGain !== bGain && (aGain === 0 ? "gain reset to 0 dB" : `gain ${aGain > 0 ? "+" : ""}${aGain} dB`),
        aZoom !== bZoom && (aZoom === 1 ? "zoom reset" : `zoom ${aZoom}x`),
        (a.pan ?? 0) !== (b.pan ?? 0) && `pan ${a.pan ?? 0}`,
        (a.tilt ?? 0) !== (b.tilt ?? 0) && `tilt ${a.tilt ?? 0}`,
        aRot !== bRot && (aRot === 0 ? "rot reset" : `rot ${aRot}°`),
        aOpacity !== bOpacity && (aOpacity === 1 ? "opacity reset" : `opacity ${aOpacity}`),
        aSpeed !== bSpeed && (aSpeed === 1 ? "speed reset" : `speed ${aSpeed}x`),
        !cropEq(b.crop, aCrop) &&
          (!aCrop
            ? "crop reset"
            : Array.isArray(aCrop)
              ? `crop [${aCrop.join(",")}]`
              : "x" in aCrop
                ? `crop x=${aCrop.x}`
                : "subject" in aCrop
                  ? "crop subject"
                  : `crop speaker ${aCrop.speaker}`),
        (a.fade_in ?? 0) !== (b.fade_in ?? 0) && ((a.fade_in ?? 0) ? `fade in ${sec(a.fade_in!)}` : "fade in removed"),
        (a.fade_out ?? 0) !== (b.fade_out ?? 0) && ((a.fade_out ?? 0) ? `fade out ${sec(a.fade_out!)}` : "fade out removed"),
        !cropEq(b.trans, a.trans) && (a.trans ? `transition ${a.trans.type} ${sec(a.trans.len)}` : "transition removed"),
        !cropEq(b.keys, a.keys) && (a.keys && Object.keys(a.keys).length ? `keys ${Object.keys(a.keys).join(", ")}` : "keys removed"),
        (a.enabled !== false) !== (b.enabled !== false) && (a.enabled !== false ? "enabled" : "disabled"),
      ].filter(Boolean);
      if (what.length) out.push(`${t} ${name(after, a)}: ${what.join(", ")}`);
    }
    for (const b of was) out.push(`${t} ${name(before, b)}: removed (was at ${sec(b.rec)})`);
    for (const a of now) out.push(`${t} ${name(after, a)}: added at ${sec(a.rec)}`);
  }
  return out;
}

const AUDIO_GAIN_MIN_DB = -60;
const AUDIO_GAIN_MAX_DB = 12;
const isSfxTrack = (t: string): t is SfxTrackId => (SFX_TRACKS as readonly string[]).includes(t);
const clampAudioGain = (g: number) => Math.max(AUDIO_GAIN_MIN_DB, Math.min(AUDIO_GAIN_MAX_DB, g));

function looksLikeSfxAdd(tl: Timeline, e: ItemEdit): boolean {
  const a = e.add;
  if (!a || a.track !== "A2") return false;
  const src = tl.sources[a.src];
  const colonIdx = e.key.indexOf(":");
  const keySuffix = colonIdx >= 0 ? e.key.slice(colonIdx + 1) : e.key;
  const sfps = src?.fps || tl.fps || 30;
  const spd = typeof e.speed === "number" && Number.isFinite(e.speed) && e.speed > 0 ? e.speed : 1;
  const durS = sfps > 0 && a.len > 0 ? a.len / (sfps * spd) : 0;
  const explicitGain = (e as { gain?: unknown; gainDb?: unknown; gain_db?: unknown }).gain ?? (e as { gainDb?: unknown }).gainDb ?? (e as { gain_db?: unknown }).gain_db;
  return looksLikeSfxOnMusicTrack(src, { hintParts: [e.label, keySuffix, a.src], durS, explicitGain });
}

/**
 * Pure sanitizer for agent/hand `ItemEdit[]` batches before `applyEdits`:
 * - Reroutes SFX-like `A2` adds onto the first non-overlapping lane in `A3..A9` (rewriting both `add.track` and `key` prefix).
 * - Applies default SFX gain (`opts.defaultSfxGainDb ?? SFX_DB`, -12 dB) to SFX adds (`A3..A9` or rerouted from `A2`) with no explicit gain.
 * - Clamps any explicit audio `gain` / `gainDb` to `[-60, 12]`.
 */
export function sanitizeItemEdits(
  tl: Timeline,
  edits: ItemEdit[],
  opts?: { defaultSfxGainDb?: number },
): { edits: ItemEdit[]; notes: string[] } {
  const notes: string[] = [];
  const defaultGain = clampAudioGain(
    typeof opts?.defaultSfxGainDb === "number" && Number.isFinite(opts.defaultSfxGainDb) ? opts.defaultSfxGainDb : SFX_DB,
  );

  const addSpan = (e: ItemEdit): [number, number] => {
    const a = e.add!;
    const sfps = tl.sources[a.src]?.fps || tl.fps || 30;
    const baseLen = recFrames(a.len, sfps, tl.fps);
    const spd = typeof e.speed === "number" && Number.isFinite(e.speed) && e.speed > 0 ? e.speed : 1;
    const recLen = Math.max(1, e.speed !== undefined ? Math.round(baseLen / spd) : baseLen);
    return [a.rec, a.rec + recLen];
  };

  // Seed occupied intervals on A3..A9 from existing timeline items and explicit A3..A9 adds in this batch
  const occupied = new Map<SfxTrackId, [number, number][]>(
    SFX_TRACKS.map((tid) => [tid, (tl.tracks[tid]?.items ?? []).map((it): [number, number] => [it.rec, end(it)])]),
  );
  const rerouteIdx = new Set<number>();
  const usedKeys = new Set<string>();
  edits.forEach((e, i) => {
    if (e.add && looksLikeSfxAdd(tl, e)) {
      rerouteIdx.add(i);
    } else {
      usedKeys.add(e.key);
      if (e.add && isSfxTrack(e.add.track)) {
        occupied.get(e.add.track)!.push(addSpan(e));
      }
    }
  });

  const isSpeechLane = (tid: string): boolean => {
    const tr = tl.tracks[tid as AnyTrackId];
    return !!tr && isSpeechTrack(tid, tr as Track & { role?: string; speech?: boolean; tags?: string[] });
  };

  const pickSfxTrack = (rec: number, endRec: number): SfxTrackId => {
    for (const tid of SFX_TRACKS) {
      if (isSpeechLane(tid)) continue;
      const spans = occupied.get(tid)!;
      if (!spans.some(([s0, s1]) => s0 < endRec && rec < s1)) {
        spans.push([rec, endRec]);
        return tid;
      }
    }
    const fallback = SFX_TRACKS.find((tid) => !isSpeechLane(tid)) ?? "A3";
    occupied.get(fallback)!.push([rec, endRec]);
    return fallback;
  };

  const out: ItemEdit[] = edits.map((e, i) => {
    const next: ItemEdit = e.add ? { ...e, add: { ...e.add } } : { ...e };
    let effectiveTrack = next.add ? next.add.track : (next.track ?? next.key.split(":")[0] ?? "");

    // 1. Track hygiene: reroute SFX-like A2 adds to first free A3..A9 lane (updating both add.track and key prefix)
    if (next.add && rerouteIdx.has(i)) {
      const [rec, endRec] = addSpan(next);
      const chosenTrack = pickSfxTrack(rec, endRec);
      const colonIdx = next.key.indexOf(":");
      const suffix = colonIdx >= 0 ? next.key.slice(colonIdx + 1) : next.key;
      let nextKey = `${chosenTrack}:${suffix}`;
      if (usedKeys.has(nextKey)) {
        let n = 2;
        while (usedKeys.has(`${chosenTrack}:${suffix}${n}`)) n++;
        nextKey = `${chosenTrack}:${suffix}${n}`;
      }
      usedKeys.add(nextKey);
      next.key = nextKey;
      next.add.track = chosenTrack;
      effectiveTrack = chosenTrack;
      notes.push(`Rerouted SFX "${next.label}" from A2 to ${chosenTrack}`);
    }

    // 2. Audio mix defaults & gain clamping
    if (effectiveTrack.startsWith("A")) {
      const addRecord = next.add as (typeof next.add & { gain?: number | null; gainDb?: number | null }) | undefined;
      const rawGain = next.gain ?? next.gainDb ?? addRecord?.gain ?? addRecord?.gainDb;
      if (rawGain === undefined || rawGain === null) {
        if (next.add && isSfxTrack(effectiveTrack) && !isSpeechLane(effectiveTrack)) {
          const src = tl.sources[next.add.src];
          const sfps = src?.fps || tl.fps || 30;
          const spd = typeof next.speed === "number" && Number.isFinite(next.speed) && next.speed > 0 ? next.speed : 1;
          const durS = sfps > 0 && next.add.len > 0 ? next.add.len / (sfps * spd) : 0;
          if (!looksLikeMusicClip(src, { hintParts: [next.label, next.add.src], durS })) {
            next.gain = defaultGain;
            notes.push(`Applied default SFX gain ${defaultGain} dB to "${next.label}" on ${effectiveTrack}`);
          }
        }
      } else if (typeof rawGain === "number" && Number.isFinite(rawGain)) {
        const clamped = clampAudioGain(rawGain);
        if (clamped !== rawGain) {
          next.gain = clamped;
          delete next.gainDb;
          if (addRecord && "gain" in addRecord) delete addRecord.gain;
          if (addRecord && "gainDb" in addRecord) delete addRecord.gainDb;
          notes.push(`Clamped gain on "${next.label}" from ${rawGain} dB to ${clamped} dB`);
        } else if (next.gain === undefined && next.gainDb === undefined) {
          next.gain = clamped;
          if (addRecord && "gain" in addRecord) delete addRecord.gain;
          if (addRecord && "gainDb" in addRecord) delete addRecord.gainDb;
        }
      }
    }

    return next;
  });

  return { edits: out, notes };
}

/** `tl` with the hand/agent edits made on its view (draftView) cut in. Throws EditRefused, naming every edit it can't make. */
export function applyEdits(tl: Timeline, edits: ItemEdit[]): Timeline {
  const cut = splitView(draftView(tl), edits);
  const items = cut.tracks.flatMap((t) => t.items);
  const why = refusals(tl, items, edits);
  if (why.length) throw new EditRefused(why.join(". "));
  const sfps = (src: string) => tl.sources[src]?.fps || tl.fps;
  const editOfRaw = new Map(edits.map((e) => [e.key, e]));

  // Detect bound A1 voices that are being moved, extended, slipped, or retimed independently (L/J-cuts & voiceovers).
  const voiceOf = (v: Item) => (v.link ? tl.tracks.A1.items.find((a) => a.link === v.link && a.rec === v.rec && a.len === v.len) : undefined);
  const detachedVoices = new Set<Item>();
  for (const a of cut.tracks.find((t) => t.id === "A1")?.items ?? []) {
    const ae = editOfRaw.get(a.key);
    if (!ae) continue;
    if (ae.move || (ae.head ?? 0) > 0 || (ae.tail ?? 0) > 0 || ae.slip || ae.speed !== undefined) {
      const origA = tl.tracks.A1.items.find((i) => i.rec <= a.rec && a.rec < end(i));
      if (origA) detachedVoices.add(origA);
    }
  }

  // Convert take swaps and V1 speed edits into equivalent length deltas for playPlan ripple calculation,
  // and omit detached A1 edits from playPlan mutes so they run through the independent overlay lane.
  const made = edits.flatMap((e): ItemEdit[] => {
    const it = items.find((i) => i.key === e.key);
    if (!it) return [e];
    if (it.track === "A1") {
      const origA = tl.tracks.A1.items.find((i) => i.rec <= it.rec && it.rec < end(i));
      if (origA && detachedVoices.has(origA)) return [];
    }
    if (e.take) return [{ ...e, tail: takeFrames(tl, e.take) - it.len }];
    if (it.track === "V1" && e.speed !== undefined) {
      const orig0 = tl.tracks.V1.items.find((i) => i.rec <= it.rec && it.rec < end(i));
      const oldSpd = orig0?.speed ?? 1;
      const rawLen = it.len + (e.head ?? 0) + (e.tail ?? 0);
      const newLen = Math.max(1, Math.round((rawLen * oldSpd) / e.speed));
      const { speed: _s, ...rest } = e;
      return [{ ...rest, head: 0, tail: newLen - it.len }];
    }
    return [e];
  });
  const editOf = new Map(edits.map((e) => [e.key, e]));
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
  // each track as it was set (hidden, muted), plus any dynamically created tracks (V1..V9, A1..A9)
  const targetTrackIds = timelineTrackIds([
    ...TRACKS,
    ...timelineTrackIds(tl.tracks),
    ...edits.flatMap((e) => [e.track, e.add?.track].filter((t): t is string => typeof t === "string")),
  ]);
  const tracks = Object.fromEntries(
    targetTrackIds.map((t): [AnyTrackId, Track] => [t, { ...(tl.tracks[t] ?? { name: defaultTrackName(t) }), items: [] as Item[] }]),
  ) as Timeline["tracks"];

  // Non-overlapping layInto helper shared by V1 moves, overlays, and adds
  const layInto = (list: Item[], top: Item): Item[] => [
    ...list.flatMap((o) => {
      if (end(o) <= top.rec || o.rec >= end(top)) return [o];
      const pieces: Item[] = [];
      if (top.rec > o.rec) {
        const left: Item = { ...o, len: top.rec - o.rec };
        delete left.fade_out;
        clampFades(left, left.len);
        pieces.push(left);
      }
      if (end(o) > end(top)) {
        const src = tl.sources[o.src];
        const spd = o.speed ?? 1;
        const right: Item = {
          ...o,
          rec: end(top),
          len: end(o) - end(top),
          in: src && isStillSource(src) ? o.in : o.in + Math.round(((end(top) - o.rec) * spd * sfps(o.src)) / tl.fps),
        };
        delete right.fade_in;
        clampFades(right, right.len);
        pieces.push(right);
      }
      return pieces;
    }),
    top,
  ];

  // V1 shots and their linked A1 voices (grouped per shot so V1 reorder/move carries linked voices cleanly)
  const a1Cut = cut.tracks.find((t) => t.id === "A1")?.items ?? [];
  type ShotGroup = { vItems: RichItem[]; aItems: RichItem[]; reorder?: number; move?: number };
  const v1Groups: ShotGroup[] = [];
  let links = 0;
  for (const p of cut.tracks.find((t) => t.id === "V1")?.items ?? []) {
    const e = editOf.get(p.key);
    if (e?.remove) continue;
    const orig0 = tl.tracks.V1.items.find((i) => i.rec <= p.rec && p.rec < end(i))!;
    const rawOrigVoice = voiceOf(orig0);
    const origVoice = rawOrigVoice && !detachedVoices.has(rawOrigVoice) ? rawOrigVoice : undefined;
    const take = e?.take;
    const takeSrcObj = take ? tl.sources[take.src] : undefined;
    const takeMuted = !!take && (takeSrcObj as { sound?: boolean } | undefined)?.sound === false;
    const rec = at(p.rec);
    const { link: _link, crop: _crop, ...shotBase } = orig0 as RichItem;
    const shot: RichItem = { ...shotBase };
    if (take) {
      shot.src = take.src;
      if (take.src !== orig0.src) {
        delete shot.zoom;
        delete shot.pan;
        delete shot.tilt;
        delete shot.path;
        // Preserve aspect fillZoom when swapping to a take whose aspect ratio differs from the timeline
        if (takeSrcObj) Object.assign(shot, coverZoom(takeSrcObj, tl));
      }
    } else {
      if (p.rec > orig0.rec) delete shot.fade_in;
      if (end(p) < end(orig0)) delete shot.fade_out;
    }
    const src = tl.sources[shot.src];
    applyItemMods(shot, e, src, tl, "V1");

    const group: ShotGroup = { vItems: [], aItems: [], ...(e?.reorder !== undefined ? { reorder: e.reorder } : {}), ...(e?.move ? { move: e.move } : {}) };

    // multi-segment take swap: emit one V1 (+ linked A1 when voiced) piece per [start, end] cut, chained consecutively
    if (take?.cuts?.length) {
      const takeFps = sfps(take.src);
      const voiceBase = origVoice && !takeMuted ? { ...origVoice, src: take.src } : undefined;
      let cursor = rec;
      take.cuts.forEach(([segIn, segEnd], idx) => {
        const segLen = recFrames(segEnd - segIn, takeFps, tl.fps);
        const isFirst = idx === 0;
        const isLast = idx === take.cuts!.length - 1;
        const vItem: RichItem = { ...shot, in: segIn, len: segLen, rec: cursor };
        if (!isFirst) delete vItem.fade_in;
        if (!isLast) delete vItem.fade_out;
        clampFades(vItem, segLen);
        if (!voiceBase) {
          group.vItems.push(vItem);
        } else {
          const link = orig0.link === "intro" && cursor === 0 ? "intro" : `c${++links}`;
          vItem.link = link;
          group.vItems.push(vItem);
          const aItem: RichItem = { ...voiceBase, in: segIn, len: segLen, rec: cursor, link };
          if (!isFirst) delete aItem.fade_in;
          if (!isLast) delete aItem.fade_out;
          clampFades(aItem, segLen);
          group.aItems.push(aItem);
        }
        cursor += segLen;
      });
      v1Groups.push(group);
      continue;
    }

    const orig = take ? { ...orig0, src: take.src, in: take.in, rec: p.rec } : orig0;
    const voice = take ? (origVoice && !takeMuted ? { ...origVoice, src: take.src, in: take.in, rec: p.rec } : undefined) : origVoice;
    const [head, tail] = take ? [0, takeFrames(tl, take) - p.len] : [e?.head ?? 0, e?.tail ?? 0];
    const slip = take ? 0 : (e?.slip ?? 0);
    const oldSpd = orig0.speed ?? 1;
    const newSpd = e?.speed !== undefined ? e.speed : oldSpd;
    const rawLen = p.len + head + tail;
    const len = e?.speed !== undefined ? Math.max(1, Math.round((rawLen * oldSpd) / newSpd)) : rawLen;
    if (e?.speed !== undefined) {
      if (newSpd === 1) delete shot.speed;
      else shot.speed = newSpd;
    }
    const start = p.rec - head; // its first frame in the filed cut's frames (before the shot when it was made longer)
    const srcStart = orig.in + Math.round(((start - orig.rec + slip) * oldSpd * sfps(orig.src)) / tl.fps);
    const srcAt = (k: number) => srcStart + Math.round((k * newSpd * sfps(orig.src)) / tl.fps);
    if (srcAt(0) < 0 || (src && !isStillSource(src) && srcAt(len) > src.dur)) throw new EditRefused(`${e?.label ?? p.label}: no more footage there`);
    if (e?.keys !== undefined) {
      const resolved = resolveClipKeys(e.keys, {
        srcIn: srcStart,
        lenFrames: len,
        tlFps: tl.fps,
        srcFps: sfps(orig.src),
        speed: newSpd,
        trackKind: "V",
        existing: take && take.src !== orig0.src ? undefined : orig0.keys,
      });
      if (resolved) shot.keys = resolved;
      else delete shot.keys;
    }
    const [bodyA, bodyB] = [p.rec + Math.max(0, -head), end(p) - Math.max(0, -tail)];
    const cutFrameFor = (k: number) => Math.min(bodyB - 1, Math.max(bodyA, start + Math.floor((k * newSpd) / oldSpd)));
    // a frame it gained takes the voice of the edge it was pulled from
    const silent = (k: number) => !voice || muted(cutFrameFor(k));
    const a1EditAt = (k: number): ItemEdit | undefined => {
      const r = cutFrameFor(k);
      const ap = a1Cut.find((a) => a.rec <= r && r < end(a));
      return ap ? editOf.get(ap.key) : undefined;
    };
    const gainAt = (k: number): number | undefined => {
      const ae = a1EditAt(k);
      const g = ae ? (ae.gain !== undefined ? ae.gain : ae.gainDb) : undefined;
      if (g !== undefined) return g === 0 ? undefined : g;
      return voice?.gainDb;
    };
    // a reframed shot's window: the one set by hand (held, or another source path), else its own; `from`: the path's 0 in its take's seconds
    const isWinCrop = e?.crop !== undefined && !Array.isArray(e.crop);
    const crop = isWinCrop ? e!.crop : Array.isArray(e?.crop) ? undefined : take && take.src !== orig0.src ? undefined : (orig.crop && !Array.isArray(orig.crop) ? orig.crop : undefined);
    const set = isWinCrop ? (e!.crop as NonNullable<Item["crop"]>) : undefined;
    const keys = !set ? (shot.path ? { path: shot.path, from: orig.in / sfps(orig.src) } : null)
      : "x" in set ? { path: [{ t: 0, x: set.x }], from: 0 }
        // a clicked subject: its path once a computer followed it (preview.ts), held on the click until then
        : "subject" in set ? { path: tl.reframe?.[orig.src]?.picked?.[pickKey(set.subject)] ?? [{ t: 0, x: clickedAt(orig, set.subject.x) }], from: 0 }
          : { path: set.speaker ? tl.reframe![orig.src]!.speakers[set.speaker]! : tl.reframe![orig.src]!.auto, from: 0 };
    const hand = crop && !Array.isArray(crop) && !("speaker" in crop && !crop.speaker) ? { crop } : {};
    for (let k0 = 0, k = 1; k <= len; k++) {
      if (k < len && silent(k) === silent(k0) && (silent(k) || gainAt(k) === gainAt(k0))) continue;
      const isFirst = k0 === 0;
      const isLast = k === len;
      const segLen = k - k0;
      // the window's path from where this piece starts in its take
      const path = keys && pathIn(keys.path, srcAt(k0) / sfps(orig.src) - keys.from, (segLen * newSpd) / tl.fps);
      const here = { in: srcAt(k0), len: segLen, rec: rec + k0, ...(path?.length ? { path } : {}), ...hand };
      const vItem: RichItem = { ...shot, ...here };
      if (!isFirst) delete vItem.fade_in;
      if (!isLast) delete vItem.fade_out;
      clampFades(vItem, segLen);
      if (silent(k0)) group.vItems.push(vItem);
      else {
        // the intro (intro.ts) stays the intro while it still opens the cut
        const link = orig.link === "intro" && rec + k0 === 0 ? "intro" : `c${++links}`;
        vItem.link = link;
        group.vItems.push(vItem);
        const ae = a1EditAt(k0);
        const g = gainAt(k0);
        const voiceSrcStart = voice!.in + Math.round(((start - voice!.rec + slip) * oldSpd * sfps(voice!.src)) / tl.fps);
        const aItem: RichItem = { ...voice!, in: voiceSrcStart + Math.round((k0 * newSpd * sfps(voice!.src)) / tl.fps), len: segLen, rec: rec + k0, link };
        if (e?.speed !== undefined) {
          if (newSpd === 1) delete aItem.speed;
          else aItem.speed = newSpd;
        }
        if (g !== undefined) aItem.gainDb = g;
        else delete aItem.gainDb;
        if (ae?.keys !== undefined) {
          const resolvedA = resolveClipKeys(ae.keys, {
            srcIn: aItem.in,
            lenFrames: segLen,
            tlFps: tl.fps,
            srcFps: sfps(voice!.src),
            speed: newSpd,
            trackKind: "A",
            existing: aItem.keys,
          });
          if (resolvedA) aItem.keys = resolvedA;
          else delete aItem.keys;
        }
        if (ae?.fade_in !== undefined) {
          if (ae.fade_in === 0) delete aItem.fade_in;
          else aItem.fade_in = ae.fade_in;
        }
        if (ae?.fade_out !== undefined) {
          if (ae.fade_out === 0) delete aItem.fade_out;
          else aItem.fade_out = ae.fade_out;
        }
        if (ae?.trans !== undefined) {
          if (ae.trans === null) delete aItem.trans;
          else aItem.trans = ae.trans;
        }
        if (!isFirst || (!take && p.rec > orig0.rec)) delete aItem.fade_in;
        if (!isLast || (!take && end(p) < end(orig0))) delete aItem.fade_out;
        clampFades(aItem, segLen);
        group.aItems.push(aItem);
      }
      k0 = k;
    }
    v1Groups.push(group);
  }

  // Apply V1 reorder (moving each shot with its linked A1 voice and repacking consecutively)
  type ReorderSegment = { srcStart: number; srcEnd: number; dstStart: number; delta: number };
  const reorderSegments: ReorderSegment[] = [];
  let reorderEnd = 0;
  if (v1Groups.some((g) => g.reorder !== undefined)) {
    const fixed = v1Groups.filter((g) => g.reorder === undefined);
    const moving = v1Groups
      .filter((g) => g.reorder !== undefined)
      .sort((a, b) => a.reorder! - b.reorder!);
    const ordered = [...fixed];
    for (const g of moving) {
      const idx = Math.max(0, Math.min(ordered.length, g.reorder!));
      ordered.splice(idx, 0, g);
    }
    let cursor = 0;
    for (const g of ordered) {
      const baseRec = g.vItems[0]?.rec ?? cursor;
      const preEnd = Math.max(baseRec, ...g.vItems.map(end));
      const shift = cursor - baseRec;
      if (preEnd > baseRec) {
        reorderSegments.push({ srcStart: baseRec, srcEnd: preEnd, dstStart: cursor, delta: shift });
      }
      for (const v of g.vItems) v.rec += shift;
      for (const a of g.aItems) a.rec += shift;
      const gEnd = Math.max(cursor, ...g.vItems.map(end));
      cursor = gEnd;
    }
    reorderEnd = cursor;
    reorderSegments.sort((a, b) => a.srcStart - b.srcStart);
    v1Groups.splice(0, v1Groups.length, ...ordered);
  }
  const remapRecPoint = (f: number): number => {
    if (!reorderSegments.length) return f;
    for (const seg of reorderSegments) {
      if (f >= seg.srcStart && f < seg.srcEnd) return f + seg.delta;
    }
    const maxSrcEnd = reorderSegments[reorderSegments.length - 1]!.srcEnd;
    if (f >= maxSrcEnd) return Math.max(0, reorderEnd + (f - maxSrcEnd));
    return f;
  };
  const remapSpanPieces = (s0: number, s1: number): Array<[number, number, number]> => {
    if (!reorderSegments.length || s1 <= s0) return s1 > s0 ? [[s0, s1, 0]] : [];
    const out: Array<[number, number, number]> = [];
    for (const seg of reorderSegments) {
      const a = Math.max(s0, seg.srcStart);
      const b = Math.min(s1, seg.srcEnd);
      if (b > a) out.push([a, b, seg.delta]);
    }
    const maxSrcEnd = reorderSegments[reorderSegments.length - 1]!.srcEnd;
    if (s1 > maxSrcEnd) {
      const a = Math.max(s0, maxSrcEnd);
      out.push([a, s1, reorderEnd - maxSrcEnd]);
    }
    return out.length ? out : [[s0, s1, 0]];
  };

  // Emit V1 groups (with explicit V1 move laid non-overlapping via layInto)
  const hasV1Move = v1Groups.some((g) => g.move);
  for (const g of v1Groups) {
    if (g.move) {
      const baseRec = g.vItems[0]?.rec ?? 0;
      const delta = Math.max(-baseRec, g.move);
      for (const v of g.vItems) {
        v.rec += delta;
        tracks.V1.items = layInto(tracks.V1.items, v);
      }
      for (const a of g.aItems) {
        a.rec += delta;
        tracks.A1.items = layInto(tracks.A1.items, a);
      }
    } else if (hasV1Move) {
      for (const v of g.vItems) tracks.V1.items = layInto(tracks.V1.items, v);
      for (const a of g.aItems) tracks.A1.items = layInto(tracks.A1.items, a);
    } else {
      tracks.V1.items.push(...g.vItems);
      tracks.A1.items.push(...g.aItems);
    }
  }
  const hasV1Adds = edits.some((e) => e.add?.track === "V1");
  if (tl.tracks.V1.items.length && !tracks.V1.items.length && !hasV1Adds) throw new EditRefused("Nothing would be left of the cut");

  // B-roll, audio overlays, and detached/loose A1 voices (L/J-cuts & voiceovers)
  const laid = Object.fromEntries(targetTrackIds.map((t) => [t, [] as RichItem[]])) as Record<AnyTrackId, RichItem[]>;
  const lay = (track: AnyTrackId, top: RichItem) => {
    // A3..A9 SFX mix concurrently (preview.ts sfxMix), so never split/truncate overlapping SFX items
    if (isSfxTrack(track)) laid[track].push(top);
    else laid[track] = layInto(laid[track], top) as RichItem[];
  };
  /** The draft's own item a piece or a copy comes from (its gain/props go with it). */
  const origin = (p: TimelineItem): Item | undefined => {
    let q = p;
    for (let n = 0; q.copyOf && n < 50; n++) q = items.find((i) => i.key === q.copyOf) ?? { ...q, copyOf: undefined };
    return tl.tracks[q.track as AnyTrackId]?.items.find((i) => i.rec <= q.rec && q.rec < end(i));
  };
  const bound = new Set(tl.tracks.V1.items.map(voiceOf).filter((a): a is Item => !!a && !detachedVoices.has(a)));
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
      const origItem = origin(p) as RichItem | undefined;
      const oldSpd = origItem?.speed ?? 1;
      const newSpd = e?.speed !== undefined ? e.speed : oldSpd;
      const rawIn = inOf(p) + Math.round((((e?.slip ?? 0) - (e?.head ?? 0)) * oldSpd * sfps(p.src!)) / tl.fps);
      const src = tl.sources[p.src!];
      const len = e?.speed !== undefined ? Math.max(1, Math.round((span.len * oldSpd) / newSpd)) : span.len;
      if (p.track === "A1" && (rawIn < 0 || (src && !isStillSource(src) && rawIn + Math.round((len * newSpd * sfps(p.src!)) / tl.fps) > src.dur))) {
        throw new EditRefused(`${e?.label ?? p.label}: no more footage there`);
      }
      const first = Math.max(0, rawIn);
      const targetTrack = (e?.track ?? p.track) as AnyTrackId;
      const item: RichItem = { ...origItem, src: p.src!, in: first, len, rec: Math.max(0, span.rec) };
      delete item.link;
      if (e?.speed !== undefined) {
        if (newSpd === 1) delete item.speed;
        else item.speed = newSpd;
      }
      applyItemMods(item, e, src, tl, targetTrack);
      if (e?.off === true) item.enabled = false;
      clampFades(item, item.len);
      if (edited) lay(targetTrack, item);
      else laid[p.track as AnyTrackId].push(item);
    }
  }
  // Remap overlays onto the post-edit timeline:
  // - Middle skips split an overlay cleanly into kept pieces (preserving source sync on the tail).
  // - V1 holds inside an overlay do NOT stretch the overlay's duration (len = kept span length, not at(end) - at(start)).
  // - V1 reorder shifts time-anchored overlays (V2..V9, A3..A9, loose A1, section-local A2) with their parent segments,
  //   while keeping continuous multi-segment A2 music beds intact.
  const pushPlaced = (t: AnyTrackId, placed: RichItem) => {
    if (t === "A1") tracks.A1.items = layInto(tracks.A1.items, placed);
    else tracks[t]!.items.push(placed);
  };
  for (const t of targetTrackIds) {
    for (const o of laid[t]) {
      const kept = subtractSpans(o.rec, end(o), skips);
      const src = tl.sources[o.src];
      const spd = o.speed ?? 1;
      kept.forEach(([s0, s1], idx) => {
        const isFirst = idx === 0 && s0 === o.rec;
        const isLast = idx === kept.length - 1 && s1 === end(o);
        const rec = at(s0);
        const spanLen = s1 - s0;
        const first = o.in + (src && isStillSource(src) ? 0 : Math.round(((s0 - o.rec) * spd * sfps(o.src)) / tl.fps));
        const maxLen = src && !isStillSource(src) ? recFrames(Math.floor((src.dur - first) / spd), sfps(o.src), tl.fps) : spanLen;
        const len = Math.min(spanLen, maxLen);
        if (len <= 0) return;
        const placed: RichItem = { ...o, in: first, rec, len };
        if (!isFirst) delete placed.fade_in;
        if (!isLast) delete placed.fade_out;
        clampFades(placed, len);
        if (!reorderSegments.length) {
          pushPlaced(t, placed);
          return;
        }
        // Keep continuous multi-segment A2 music beds and unlinked continuous A1 voiceovers intact across V1 reorders
        if (t === "A2" || t === "A1") {
          const touched = reorderSegments.filter((seg) => Math.min(rec + len, seg.srcEnd) > Math.max(rec, seg.srcStart));
          if (touched.length > 1) {
            pushPlaced(t, placed);
            return;
          }
        }
        const pieces = remapSpanPieces(rec, rec + len);
        for (const [pa, pb, delta] of pieces) {
          const pieceLen = pb - pa;
          const offsetFrames = pa - rec;
          const pieceIn =
            offsetFrames === 0 || (src && isStillSource(src))
              ? placed.in
              : placed.in + Math.round((offsetFrames * spd * sfps(o.src)) / tl.fps);
          const next: RichItem = { ...placed, in: pieceIn, rec: pa + delta, len: pieceLen };
          if (offsetFrames > 0) delete next.fade_in;
          if (pb < rec + len) delete next.fade_out;
          if (placed.path?.length && (offsetFrames > 0 || pieceLen < len)) {
            const shifted = pathIn(placed.path, (offsetFrames * spd) / tl.fps, (pieceLen * spd) / tl.fps);
            if (shifted.length) next.path = shifted;
            else delete next.path;
          }
          clampFades(next, pieceLen);
          pushPlaced(t, next);
        }
      });
    }
  }

  // Place V1/A1 hand adds first so they establish/extend timeline duration (including on blank timelines),
  // then validate and place overlay adds (V2..V9, A2..A9) against the post-edit timeline end.
  const placeAdd = (e: ItemEdit) => {
    const a = e.add!;
    const t = a.track as AnyTrackId;
    const src = tl.sources[a.src]!;
    const spd = e.speed ?? 1;
    const baseLen = recFrames(a.len, sfps(a.src), tl.fps);
    const len = e.speed !== undefined ? Math.max(1, Math.round(baseLen / spd)) : baseLen;
    const item: RichItem = {
      src: a.src,
      in: a.in,
      len,
      rec: a.rec,
      ...(t.startsWith("V") && e.zoom === undefined ? coverZoom(src, tl) : {}),
    };
    if (e.speed !== undefined && e.speed !== 1) item.speed = e.speed;
    applyItemMods(item, e, src, tl, t);
    clampFades(item, item.len);
    if (isSfxTrack(t)) tracks[t]!.items.push(item);
    else tracks[t]!.items = layInto(tracks[t]!.items, item);
  };
  const primaryAdds = edits.filter((e) => e.add && !isOverlayTrack(e.add.track));
  const overlayAdds = edits.filter((e) => e.add && isOverlayTrack(e.add.track));
  for (const e of primaryAdds) placeAdd(e);

  const postCutEnd = tracks.V1.items.length
    ? Math.max(0, ...tracks.V1.items.map(end))
    : Math.max(0, ...targetTrackIds.flatMap((t) => tracks[t]!.items.map(end)));
  const addEndWhy = overlayAdds.map((e) => addWhy(tl, e, postCutEnd)).filter((w): w is string => !!w);
  if (addEndWhy.length) throw new EditRefused(addEndWhy.join(". "));
  for (const e of overlayAdds) placeAdd(e);

  if (!targetTrackIds.some((t) => tracks[t]!.items.length)) throw new EditRefused("Nothing would be left of the cut");
  for (const t of targetTrackIds) tracks[t]!.items.sort((x, y) => x.rec - y.rec);
  const used = new Set(targetTrackIds.flatMap((t) => tracks[t]!.items.map((i) => i.src)));
  const remappedMarkers = tl.markers
    .map((m) => ({ ...m, rec: remapRecPoint(at(m.rec)) }))
    .sort((a, b) => a.rec - b.rec);
  const remappedSpeakers = tl.speakers
    ? tl.speakers
        .flatMap((x) => {
          const s0 = at(x.rec);
          const s1 = at(x.rec + x.len);
          if (s1 <= s0) return [];
          return remapSpanPieces(s0, s1).map(([pa, pb, delta]) => ({ ...x, rec: pa + delta, len: pb - pa }));
        })
        .filter((x) => x.len > 0)
        .sort((a, b) => a.rec - b.rec)
    : undefined;
  return {
    // everything the timeline carries that a cut doesn't touch (its size, its processing, its reframe paths, its plan)
    ...tl,
    sources: Object.fromEntries(Object.entries(tl.sources).filter(([k]) => used.has(k))),
    tracks,
    markers: remappedMarkers,
    ...(remappedSpeakers ? { speakers: remappedSpeakers } : {}),
  };
}
