import { timelineTrackIds, type Item, type QaReport, type Timeline, type TrackId } from "../../contracts/editor";
import { READING, readS, wordCount } from "../../contracts/reading";
import { fitted, tiltLimit } from "./framing";

/** Checks on a draft, pure. Starting values: per edit later; failures are notes, never a block. */
export const QA = {
  /** a speaker shot shorter than this (timeline frames) reads as a flash */
  minSpeakerFrames: 13,
  /** a B-roll cutaway shorter than this many seconds reads as a flash; broll.ts never places a shorter one */
  minBrollS: 1.2,
  /** versions may share this much of a version's voice frames, in percent */
  maxSharedPct: 20,
  /** and no run of shared voice longer than this */
  maxSharedRunS: 5,
  /** integrated loudness the cut voice is held to, LUFS, and how far it may sit from it */
  lufs: -15,
  lufsTol: 1,
  /** true peak ceiling, dBFS */
  truePeakMaxDb: -1.5,
};

/** The shortest B-roll cutaway at `fps`, in frames: QA.minBrollS rounded up, so a cutaway at this length is never under it. */
export const brollMinFrames = (fps: number) => Math.ceil(QA.minBrollS * fps - 1e-9);

const end = (i: Item) => i.rec + i.len;
const fmt = (n: number) => String(Math.round(n * 10) / 10);

/** Source-frame ranges an A1 track plays, merged per source: what "the same voice" is measured on. */
function voiceOf(tl: Timeline): Map<string, [number, number][]> {
  const by = new Map<string, [number, number][]>();
  for (const i of tl.tracks.A1.items) {
    const sfps = tl.sources[i.src]?.fps ?? tl.fps;
    const r: [number, number] = [i.in, i.in + Math.round((i.len * sfps) / tl.fps)];
    by.set(i.src, [...(by.get(i.src) ?? []), r]);
  }
  for (const [src, rs] of by) {
    rs.sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const r of rs) {
      const last = merged[merged.length - 1];
      if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
      else merged.push([...r]);
    }
    by.set(src, merged);
  }
  return by;
}

/** The voice `a` shares with `b`: share of a's voice frames (percent) and the longest shared run (seconds of source). */
export function sharedVoice(a: Timeline, b: Timeline): { pct: number; longestS: number } {
  const va = voiceOf(a);
  const vb = voiceOf(b);
  let total = 0;
  let shared = 0;
  let longestS = 0;
  for (const [src, ra] of va) {
    const fps = a.sources[src]?.fps ?? a.fps;
    for (const [s, e] of ra) {
      total += e - s;
      for (const [s2, e2] of vb.get(src) ?? []) {
        const n = Math.min(e, e2) - Math.max(s, s2);
        if (n <= 0) continue;
        shared += n;
        longestS = Math.max(longestS, n / fps);
      }
    }
  }
  return { pct: total ? (shared / total) * 100 : 0, longestS };
}

/** Gaps and overlaps on a track that must play without a break. */
function breaks(tl: Timeline, t: TrackId): string[] {
  const out: string[] = [];
  let at = 0;
  for (const i of [...tl.tracks[t].items].sort((a, b) => a.rec - b.rec)) {
    if (i.rec > at) out.push(`${t}: a gap of ${i.rec - at} frames at ${at}`);
    if (i.rec < at) out.push(`${t}: two clips overlap at ${i.rec}`);
    at = Math.max(at, end(i));
  }
  return out;
}

/** Every check on `tl`; `others` are the edit's other versions, by name, for the shared-voice check. */
export function qaOf(tl: Timeline, others: Record<string, Timeline> = {}): QaReport {
  // a planned edit (plan.ts) plays a shot's own sound only where it asks, and cuts as short as its brief wants
  const notes = [...breaks(tl, "V1"), ...(tl.plan ? [] : breaks(tl, "A1"))];
  for (const i of tl.plan ? [] : tl.tracks.V1.items) if (i.len < QA.minSpeakerFrames) notes.push(`V1: a ${i.len}-frame speaker shot at ${i.rec} (under ${QA.minSpeakerFrames})`);
  const minB = brollMinFrames(tl.fps);
  const vTracks = timelineTrackIds(tl.tracks).filter((t) => t.startsWith("V"));
  const aTracks = timelineTrackIds(tl.tracks).filter((t) => t.startsWith("A"));
  for (const i of tl.tracks.V2.items) if (i.len < minB) notes.push(`V2: a ${i.len}-frame B-roll shot at ${i.rec} (under ${minB} frames, ${QA.minBrollS} s)`);
  for (const t of vTracks) {
    for (const i of tl.tracks[t]?.items ?? []) {
      const src = tl.sources[i.src];
      if (!src || !i.tilt) continue;
      if (Math.abs(i.tilt) > tiltLimit(fitted(src, tl.width, tl.height).h, tl.height, i.zoom ?? 1) + 0.5) notes.push(`${t}: the picture at ${i.rec} is moved past its edge`);
    }
  }
  const picture = Math.max(0, ...vTracks.flatMap((t) => (tl.tracks[t]?.items ?? []).map(end)));
  const sound = Math.max(0, ...aTracks.flatMap((t) => (tl.tracks[t]?.items ?? []).map(end)));
  if (sound > picture) notes.push(`The last ${sound - picture} frames have sound over black`);
  for (const t of tl.plan?.texts ?? []) {
    const needs = readS(t.text) + READING.entranceS;
    const n = wordCount(t.text);
    const at = `${Math.floor(t.at / 60)}:${String(Math.floor(t.at % 60)).padStart(2, "0")}`;
    if (t.dur < needs - 1e-6) notes.push(`Text at ${at} holds ${n} ${n === 1 ? "word" : "words"} for ${t.dur.toFixed(1)} s (needs ${needs.toFixed(1)} s)`);
  }
  const shared: QaReport["shared"] = [];
  for (const [name, other] of Object.entries(others)) {
    const s = sharedVoice(tl, other);
    if (!s.pct) continue;
    shared.push({ with: name, pct: Math.round(s.pct * 10) / 10, longestS: Math.round(s.longestS * 100) / 100 });
    if (s.pct > QA.maxSharedPct) notes.push(`Shares ${fmt(s.pct)} % of its voice with ${name} (over ${QA.maxSharedPct} %)`);
    if (s.longestS > QA.maxSharedRunS) notes.push(`Shares a ${fmt(s.longestS)} s run of voice with ${name} (over ${QA.maxSharedRunS} s)`);
  }
  return { ok: !notes.length, notes, shared };
}

/** Loudness of the rendered voice (integrated LUFS and true peak, dBFS), measured by the caller: the check is the numbers. */
export function loudnessNotes(m: { lufs: number; truePeak: number }): string[] {
  const notes: string[] = [];
  // written as "not within" so a missing measurement (NaN) is flagged, not passed
  if (!(Math.abs(m.lufs - QA.lufs) <= QA.lufsTol)) notes.push(`Voice is ${m.lufs.toFixed(1)} LUFS (target ${QA.lufs} ± ${QA.lufsTol})`);
  if (!(m.truePeak <= QA.truePeakMaxDb)) notes.push(`Voice true peak is ${m.truePeak.toFixed(1)} dBFS (over ${QA.truePeakMaxDb})`);
  return notes;
}
