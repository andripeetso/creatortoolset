import { trackIdsOf, type Item, type QaReport, type Timeline, type TrackId } from "../../contracts/editor";
import type { EditPolicy } from "../../contracts/editor-policy";
import { READING, readS, wordCount } from "../../contracts/reading";
import { fitted, tiltLimit } from "./framing";

/** Checks on a draft, pure. Starting values: per edit via EditPolicy; failures are notes, never a block. */
export const QA = {
  /** a speaker shot shorter than this (timeline frames, fallback when no policy is supplied) reads as a flash */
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

/** The shortest B-roll cutaway at `fps`, in frames: policy.qaRules.minOverlayS (or QA.minBrollS) rounded up, so a cutaway at this length is never under it. */
export const brollMinFrames = (fps: number, policy?: Pick<EditPolicy, "qaRules"> | null) =>
  Math.ceil((policy?.qaRules.minOverlayS ?? QA.minBrollS) * fps - 1e-9);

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

/** Gaps and overlaps on a track; when `allowGaps` is true, intentional silence gaps are skipped while overlaps are still flagged. */
function breaks(tl: Timeline, t: TrackId, allowGaps = false): string[] {
  const out: string[] = [];
  let at = 0;
  for (const i of [...tl.tracks[t].items].sort((a, b) => a.rec - b.rec)) {
    if (!allowGaps && i.rec > at) out.push(`${t}: a gap of ${i.rec - at} frames at ${at}`);
    if (i.rec < at) out.push(`${t}: two clips overlap at ${i.rec}`);
    at = Math.max(at, end(i));
  }
  return out;
}

/** Every check on `tl`; `others` are the edit's other versions, by name, for the shared-voice check; optional `policy` scales clip/overlay/gap thresholds. */
export function qaOf(tl: Timeline, others: Record<string, Timeline> = {}, policy?: Pick<EditPolicy, "qaRules"> | null): QaReport {
  const allowAudioGaps = !!policy?.qaRules.allowAudioGaps;
  // a planned edit (plan.ts) plays a shot's own sound only where it asks, and cuts as short as its brief wants
  const notes = [...breaks(tl, "V1"), ...(tl.plan ? [] : breaks(tl, "A1", allowAudioGaps))];
  const minSpeakerFrames = policy ? Math.max(1, Math.round(policy.qaRules.minClipS * tl.fps)) : QA.minSpeakerFrames;
  for (const i of tl.plan ? [] : tl.tracks.V1.items) if (i.len < minSpeakerFrames) notes.push(`V1: a ${i.len}-frame speaker shot at ${i.rec} (under ${minSpeakerFrames})`);
  // what the viewer sees of a speaker shot once the pictures laid over it are taken off: a few frames of the speaker
  // left beside a cutaway flash like a short shot does, though no clip on the timeline is that short
  if (!tl.plan) {
    const covers = trackIdsOf(tl.tracks, "V", true).flatMap((t) => {
      const tr = tl.tracks[t];
      if (!tr || tr.hidden || tr.mute) return [];
      // a see-through source, a faded one and a picture-in-picture leave the speaker showing
      return tr.items.filter((i) => i.enabled !== false && !tl.sources[i.src]?.alpha && ((i as { opacity?: number }).opacity ?? 1) >= 1 && (i.zoom ?? 1) >= 1).map((i): [number, number] => [i.rec, end(i)]);
    });
    for (const i of tl.tracks.V1.items) {
      if (i.len < minSpeakerFrames) continue;
      let shown: [number, number][] = [[i.rec, end(i)]];
      for (const [c, d] of covers) shown = shown.flatMap(([a, b]): [number, number][] => (d <= a || c >= b ? [[a, b]] : [...(a < c ? [[a, c] as [number, number]] : []), ...(d < b ? [[d, b] as [number, number]] : [])]));
      for (const [a, b] of shown) if (b - a < minSpeakerFrames && b - a < i.len) notes.push(`V1: only ${b - a} frame${b - a === 1 ? "" : "s"} of the speaker show at ${a}, beside a cutaway (under ${minSpeakerFrames})`);
    }
  }
  const minOverlayS = policy?.qaRules.minOverlayS ?? QA.minBrollS;
  const minB = brollMinFrames(tl.fps, policy);
  const vTracks = trackIdsOf(tl.tracks, "V");
  const aTracks = trackIdsOf(tl.tracks, "A");
  for (const t of trackIdsOf(tl.tracks, "V", true)) {
    for (const i of tl.tracks[t]?.items ?? []) if (i.len < minB) notes.push(`${t}: a ${i.len}-frame B-roll shot at ${i.rec} (under ${minB} frames, ${minOverlayS} s)`);
  }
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

/** Loudness of the rendered voice (integrated LUFS and true peak, dBFS), measured by the caller; honors `policy.qaRules.targetLufs` when supplied. */
export function loudnessNotes(m: { lufs: number; truePeak: number }, policy?: Pick<EditPolicy, "qaRules"> | null): string[] {
  const targetLufs = policy?.qaRules.targetLufs ?? QA.lufs;
  const notes: string[] = [];
  // written as "not within" so a missing measurement (NaN) is flagged, not passed
  if (!(Math.abs(m.lufs - targetLufs) <= QA.lufsTol)) notes.push(`Voice is ${m.lufs.toFixed(1)} LUFS (target ${targetLufs} ± ${QA.lufsTol})`);
  if (!(m.truePeak <= QA.truePeakMaxDb)) notes.push(`Voice true peak is ${m.truePeak.toFixed(1)} dBFS (over ${QA.truePeakMaxDb})`);
  return notes;
}
