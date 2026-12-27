import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_EYELINE,
  isStillSource,
  MOMENT_SHAPES,
  resolveEditPolicy,
  TRACKS,
  type EditIntro,
  type EditPolicy,
  type FramingMode,
  type Item,
  type Line,
  type Sentence,
  type Timeline,
  type TimelineSource,
  type TrackId,
  type VersionPlan,
} from "../../contracts/editor";
import { libraryDb } from "../library/db";
import { enqueueJob } from "../library/jobs";
import { mayHaveAudio, type ProbeSummary } from "../library/media/probe";
import { wordsOf, type TimedWord } from "../library/transcribe";
import { energyOf, sentencesOf } from "./analyze";
import { CUT, cutTake, frameEnergy, type CutSettings } from "./cut";
import { fillZoom, followPath, framingOf, reframeTimeline, speakerPath, speakerTargets, windowOf } from "./framing";
import { measurable } from "./media";
import { INTRO_SECONDS, introParts, secondsOf, withIntro } from "./intro";
import { clearPasses, markPasses } from "./passes";
import { draftPlan } from "./plan";
import { sayFor } from "./progress";
import { facesIn, turnsOf } from "./speakers";
import { describedSeeds, faceless, subjectTargets, trackSubject } from "./subject";
import { cutByHand, draftNames, editDir, handCut, plainWhy, type EditMeta, readDraft, readStep, saveDraft, saveStep } from "./store";
import type { Roll } from "./sync";
import type { StepContext } from "./worker";

/**
 * The AI Editor's draft step: one version's plan → a timeline. Each line's take is cut (cut.ts), its pieces laid end
 * to end on V1 (picture) and A1 (its own sound, linked), framed according to the active EditPolicy (framing.ts), a
 * marker per line.
 */

/**
 * The cut of an edit whose editing style says Natural pace: a pause shorter than half a second stays, and a line keeps
 * more air before and after it. Starting values nobody has measured on real footage. Every other edit gets the cut's
 * own settings (CUT), untouched.
 */
export const NATURAL_CUT: CutSettings = { ...CUT, minSilenceS: 0.5, keepTailS: 0.16, keepHeadS: 0.08, lineHeadS: 0.12, lineTailS: 0.2 };

export const TRACK_NAMES: Record<TrackId, string> = { V1: "Speaker", V2: "B-roll", A1: "Voice", A2: "Music", A3: "Sound effects" };

/** A start timecode "HH:MM:SS:FF" (";" before FF: drop frame) as frames at `fps`. */
export function timecodeFrames(tc: string | undefined, fps: number): number {
  const m = /^(\d\d):(\d\d):(\d\d)([:;])(\d\d)$/.exec(tc ?? "");
  if (!m) return 0;
  const [h, mi, s, ff] = [m[1], m[2], m[3], m[5]].map(Number) as [number, number, number, number];
  const base = Math.round(fps);
  const frames = ((h * 60 + mi) * 60 + s) * base + ff;
  if (m[4] !== ";") return frames;
  const minutes = h * 60 + mi; // drop frame: 2 numbers (4 at 59.94) skipped each minute but every tenth
  return frames - (base / 15) * (minutes - Math.floor(minutes / 10));
}

/** A library version as a timeline source, from its probe (still images have dur: 0 and mediaKind: "image"). */
export function sourceOf(versionId: string, name: string, p: ProbeSummary, kind?: string): TimelineSource {
  const still = kind === "image" || (p.duration === 0 && p.width > 0 && p.height > 0 && !p.acodec);
  const fps = p.fps || 30;
  const turned = p.rotation === 90 || p.rotation === 270;
  // a recording whose only picture is its cover art is sound only: a cover is not a picture to show
  const [w, h] = p.cover ? [0, 0] : turned ? [p.height, p.width] : [p.width, p.height];
  return {
    versionId,
    name,
    fps,
    tc: timecodeFrames(p.timecode, fps),
    ...(p.timecode?.includes(";") ? { drop: true } : {}),
    dur: still ? 0 : Math.round(p.duration * fps),
    w,
    h,
    ...(still || !mayHaveAudio(p) ? { sound: false } : {}),
    ...(typeof p.channels === "number" && Number.isInteger(p.channels) && p.channels > 0 ? { channels: p.channels } : {}),
    ...(still ? { mediaKind: "image" as const } : {}),
  };
}

/**
 * The cut with the edit's intro before it (intro.ts): this version's stretch of it, from the parts every version gets in
 * order (the same each time, so a version cut again opens on its own words). A clip not ready, or nothing left of it
 * for this version, leaves the cut as it is with a note.
 */
function introduced(tl: Timeline, intro: EditIntro, k: number, count: number, notes: string[]): Timeline {
  const db = libraryDb();
  const read = (id: string) => {
    const row = db.prepare("SELECT a.title, a.kind, v.probe FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?").get(id) as
      | { title: string; kind?: string | null; probe: string | null }
      | undefined;
    const probe = row?.probe ? (JSON.parse(row.probe) as ProbeSummary) : null;
    if (!row || !probe) return null;
    const src = sourceOf(id, row.title, probe, row.kind ?? undefined);
    return src.dur > 0 || isStillSource(src) ? src : null;
  };
  const src = read(intro.source);
  if (!src) {
    notes.push("Intro: its video is not ready in the Media Library, so this version starts without it");
    return tl;
  }
  const words = wordsOf(db, intro.source);
  const sents = words?.length ? sentencesOf(words, intro.source, 0) : secondsOf(isStillSource(src) ? intro.seconds ?? INTRO_SECONDS[0]! : src.dur / src.fps);
  const part = introParts(sents, Array.from({ length: count }, (_, i) => intro.seconds ?? INTRO_SECONDS[i % INTRO_SECONDS.length]!))[k];
  if (!part) {
    notes.push("Intro: the other versions use all of its video, so this version starts without it");
    return tl;
  }
  const reaction = intro.reaction ? read(intro.reaction) : null;
  if (intro.reaction && !reaction?.w) notes.push("Intro: the reaction has no picture ready, so the intro plays without it");
  return withIntro(tl, intro, part, src, reaction ?? undefined);
}

/** A cut whose takes have no picture: nothing to cut away from, so the B-roll is the whole picture. */
export function noPicture(tl: Timeline): boolean {
  // only a take the cut knows to be sound only (w 0): a source it has no record of is not one
  const items = tl.tracks?.V1?.items ?? [];
  return items.length > 0 && items.every((i) => tl.sources?.[i.src]?.w === 0);
}

export const emptyTracks = (): Timeline["tracks"] => Object.fromEntries(TRACKS.map((t) => [t, { name: TRACK_NAMES[t], items: [] as Item[] }])) as Timeline["tracks"];

export interface BuildInput {
  name: string;
  plan: VersionPlan;
  lines: Line[];
  sentences: Sentence[];
  sources: Record<string, TimelineSource>;
  words: Record<string, TimedWord[]>;
  energy: Record<string, Float32Array>;
  punch: number;
  eyeline: Record<string, number>;
  /** per camera take, its separate mic and second cameras (sync.ts rollsOf); their sources are in `sources` */
  rolls?: Record<string, Roll>;
  /** A complete read of the supplied script, including its intentional repeats and pauses. */
  wholeNarration?: boolean;
  cut?: CutSettings;
  /** the edit's working size (its style's); none = the first line's source's own size */
  size?: { w: number; h: number } | null;
  /** active editing policy: controls framingMode and whether punch-in splitting/toggling runs */
  policy?: EditPolicy;
  /** explicit framing mode override (defaults to policy.framingMode ?? "fill") */
  framingMode?: FramingMode;
}

/** Minimum time (s) a framing holds before an internal pause cut inside the same line toggles punch-in. */
export const PUNCH_HOLD_S = 4;
/** Longest uncut speaker segment (s) before buildTimeline splits at a natural word boundary to toggle punch-in. */
export const PUNCH_SPLIT_S = 6.5;
const MIN_SPLIT_PIECE_S = 2.5;

/**
 * Splits a long uncut speaker segment `[s, e]` (in `srcFps` frames) at natural word boundaries (sentence end, clause
 * punctuation, or breath pause) so long continuous takes still get punch-ins without cutting mid-word or breaking audio.
 */
function splitLongSegment(
  s: number,
  e: number,
  words: TimedWord[],
  srcFps: number,
  tlFps: number,
  holdS = PUNCH_HOLD_S,
  splitS = PUNCH_SPLIT_S,
): [number, number][] {
  if ((e - s) / srcFps < splitS || words.length < 2) return [[s, e]];
  const out: [number, number][] = [];
  let cur = s;
  const endS = e / srcFps;
  const minPieceS = Math.min(MIN_SPLIT_PIECE_S, holdS);
  while (endS - cur / srcFps >= splitS) {
    const curS = cur / srcFps;
    const rem = endS - curS;
    const loS = curS + holdS;
    const hiS = Math.min(endS - minPieceS, curS + splitS);
    if (hiS < loS) break;
    const target = Math.max(loS, Math.min(hiS, curS + rem / Math.max(2, Math.ceil(rem / splitS))));
    let bestMid = -1;
    let bestScore = -Infinity;
    for (let j = 0; j < words.length - 1; j++) {
      const a = words[j]!;
      const b = words[j + 1]!;
      const mid = (a.e + b.s) / 2;
      if (mid < loS || mid > hiS) continue;
      const gap = Math.max(0, b.s - a.e);
      const punct = /[.!?]["')\]]*$/.test(a.w) ? 3 : /[,;:—–-]["')\]]*$/.test(a.w) ? 1.5 : 0;
      const score = punct + Math.min(gap, 0.4) * 5 - Math.abs(mid - target) * 0.25;
      if (score > bestScore) {
        bestScore = score;
        bestMid = mid;
      }
    }
    if (bestMid < 0) break;
    const tlFrames = Math.max(Math.ceil(holdS * tlFps), Math.round((bestMid - curS) * tlFps));
    const midFrame = cur + Math.round((tlFrames * srcFps) / tlFps);
    if (midFrame <= cur || midFrame >= e || (e - midFrame) / srcFps < minPieceS - 0.15) break;
    out.push([cur, midFrame]);
    cur = midFrame;
  }
  out.push([cur, e]);
  return out;
}

/** Builds one version's timeline; the notes say what each line's cut removed or could not find. */
export function buildTimeline(i: BuildInput): { timeline: Timeline; notes: string[] } {
  const byN = new Map(i.sentences.map((s) => [s.n, s]));
  const text = new Map(i.lines.map((l) => [l.id, l.text]));
  const first = byN.get(i.plan.lines[0]?.take.first ?? -1);
  const lead = first ? i.sources[first.src] : undefined;
  const fps = lead?.fps || 30;
  const W = i.size?.w || lead?.w || 1080;
  const H = i.size?.h || lead?.h || 1920;
  const framingMode: FramingMode = i.framingMode ?? i.policy?.framingMode ?? "fill";
  const punchEnabled = i.policy ? i.policy.punchIn.enabled && i.punch > 1 : i.punch > 1;
  const punchScale = punchEnabled ? i.punch : 1;
  const punchHoldS = i.policy?.punchIn.minHoldS && i.policy.punchIn.minHoldS > 0 ? i.policy.punchIn.minHoldS : PUNCH_HOLD_S;
  const punchSplitS = i.policy?.punchIn.splitS && i.policy.punchIn.splitS > 0 ? i.policy.punchIn.splitS : PUNCH_SPLIT_S;
  const tl: Timeline = { name: i.name, fps, width: W, height: H, sources: {}, tracks: emptyTracks(), markers: [] };
  const notes: string[] = [];
  // Normalization sorts a full recording. Each source has one frame rate within this build.
  const energyBySource = new Map<string, Float32Array>();
  function framesFor(id: string, sourceFps: number) {
    let frames = energyBySource.get(id);
    if (!frames) {
      frames = frameEnergy(i.energy[id] ?? new Float32Array(), sourceFps);
      energyBySource.set(id, frames);
    }
    return frames;
  }
  let rec = 0;
  let shot = 0;
  let punchState = 0;
  let heldSince = 0;
  let prev = null as { picSrc: string; picEnd: number; audioSrc: string } | null;
  for (const [k, { line, take }] of i.plan.lines.entries()) {
    const a = byN.get(take.first);
    const b = byN.get(take.last);
    const src = a && i.sources[a.src];
    if (!a || !b || !src) {
      notes.push(`Line ${line}: its take is not in the footage`);
      continue;
    }
    const takeWords = i.words[a.src] ?? [];
    const keepWhole = i.wholeNarration && !i.policy?.silenceCut.enabled && !src.w && src.dur > 0 &&
      a.w0 === 0 && b.w1 === takeWords.length - 1;
    const cut = keepWhole ? { segments: [[0, src.dur] as [number, number]], removed: [] } : cutTake(
      takeWords,
      a.w0,
      b.w1 + 1,
      text.get(line) ?? "",
      () => framesFor(a.src, src.fps),
      src.fps,
      i.cut,
      i.cut && i.policy?.silenceCut.enabled !== false ? undefined : i.policy,
      src.dur,
    );
    notes.push(...cut.removed.map((r) => `Line ${line}: cut ${r}`));
    if (!cut.segments.length) {
      notes.push(`Line ${line}: no speech found in take ${take.first}-${take.last}`);
      continue;
    }
    tl.sources[a.src] = src;
    tl.markers.push({ rec, name: line, color: "BLUE", note: text.get(line) ?? "" });
    const roll = i.rolls?.[a.src];
    let firstInLine = true;
    for (const [segS, segE] of cut.segments) {
      const rawS = Math.max(0, segS);
      const rawE = src.dur > 0 ? Math.min(segE, src.dur) : segE;
      const rawLen = Math.round(((rawE - rawS) * fps) / src.fps);
      if (rawLen <= 0) continue;
      // every other line on the second camera (a new line, a new angle; inside a line punch-ins hide longer cuts), its
      // separate mic under the picture: each where it holds this stretch
      const rawAngle = k % 2 ? along(roll?.angles?.[0], rawS, rawLen, src, fps, i.sources) : null;
      const rawMic = along(roll?.mic, rawS, rawLen, src, fps, i.sources);
      const last: { picSrc: string; picEnd: number; audioSrc: string } | null = prev;
      const segContinuous: boolean =
        firstInLine &&
        last !== null &&
        !rawAngle &&
        a.src === last.picSrc &&
        (rawMic?.src ?? a.src) === last.audioSrc &&
        Math.abs(rawS - last.picEnd) <= Math.round(0.25 * src.fps);
      const segStart: number = segContinuous && last ? last.picEnd : rawS;
      const pieces = punchEnabled && src.w > 0 ? splitLongSegment(segStart, rawE, takeWords.slice(a.w0, b.w1 + 1), src.fps, fps, punchHoldS, punchSplitS) : ([[segStart, rawE]] as [number, number][]);
      for (let pi = 0; pi < pieces.length; pi++) {
        const [s, e] = pieces[pi]!;
        const len = Math.round(((e - s) * fps) / src.fps);
        if (len <= 0) continue;
        const continuous = pi === 0 && segContinuous;
        // toggle punch-in only when policy enables punch-in
        if (punchEnabled && shot > 0 && ((firstInLine && !continuous) || (rec - heldSince) / fps >= punchHoldS)) {
          punchState ^= 1;
          heldSince = rec;
        }
        firstInLine = false;
        const link = `c${shot + 1}`;
        const angle = segContinuous ? null : k % 2 ? along(roll?.angles?.[0], s, len, src, fps, i.sources) : null;
        const mic: { src: string; in: number } | null = along(roll?.mic, s, len, src, fps, i.sources);
        const pic: { src: string; in: number } = angle ?? { src: a.src, in: s };
        const ps = i.sources[pic.src]!;
        tl.sources[pic.src] = ps;
        if (mic) tl.sources[mic.src] = i.sources[mic.src]!;
        // a take with no picture (a voice recording) has nothing to frame or punch in on
        tl.tracks.V1.items.push({
          ...pic,
          len,
          rec,
          link,
          ...(ps.w ? framingOf(punchState, ps, W, H, punchScale, i.eyeline[pic.src] ?? DEFAULT_EYELINE, framingMode) : {}),
        });
        tl.tracks.A1.items.push({ ...(mic ?? { src: a.src, in: s }), len, rec, link });
        prev = { picSrc: pic.src, picEnd: pic.src === a.src ? e : pic.in + Math.round((len / fps) * ps.fps), audioSrc: (mic ?? { src: a.src }).src };
        rec += len;
        shot++;
      }
    }
  }
  return { timeline: tl, notes };
}

/**
 * Where a stretch of a camera take (`s`, its frames; `len` timeline frames) is in another recording of the same moment
 * (`at.offset_s`: seconds into it at the take's 0 s), or null when there is none or it does not hold all of it.
 */
export function along(at: { id: string; offset_s: number } | undefined, s: number, len: number, src: TimelineSource, fps: number, sources: Record<string, TimelineSource>): { src: string; in: number } | null {
  const o = at && sources[at.id];
  if (!o) return null;
  if (isStillSource(o)) return { src: at.id, in: 0 };
  const from = Math.round((s / src.fps + at.offset_s) * o.fps);
  return from >= 0 && from + Math.round((len / fps) * o.fps) <= o.dur ? { src: at.id, in: from } : null;
}

interface SourceRow {
  id: string;
  title: string;
  kind?: string | null;
  source_key: string;
  probe: string | null;
}

/**
 * The stretch of its recording a reframed moment is looked at in (speakers.ts): its one take's sentences, first to last.
 * The draft step reads its faces there; engine.ts sends the step to a computer while they are not kept yet.
 */
export function reframeSpan(edit: Pick<EditMeta, "moments" | "shape">, version: VersionPlan, sentences: Sentence[]): { src: string; a: number; b: number } | null {
  const take = version.lines.length === 1 ? version.lines[0]!.take : null;
  const first = take && sentences.find((s) => s.n === take.first);
  const last = take && sentences.find((s) => s.n === take.last);
  if (!edit.moments || !edit.shape || !first || !last || first.src !== last.src) return null;
  return { src: first.src, a: Math.round(first.s * 100) / 100, b: Math.round(last.e * 100) / 100 };
}

export async function draftStep({ edit, job, variant, signal }: StepContext): Promise<void> {
  const plan = readStep(edit.id, "plan");
  if (!plan) throw new Error("Write the script first");
  const db = libraryDb();
  if (!variant) {
    // the whole edit: one draft per version planned, and drafts of versions no longer planned go, with their post copies.
    // Never one the person made theirs (cut by hand, named, or a copy they made): a run takes away only what a run made
    const mine = (n: string) => {
      if (edit.marks?.[n]?.label) return true;
      const d = readDraft(edit.id, n);
      return !!d && (cutByHand(d) || handCut(edit.id, n, d) !== null);
    };
    const keep = new Set([...plan.plans.map((p) => p.name), ...draftNames(edit.id).filter(mine)]);
    const planned = new Set(plan.plans.map((p) => p.name));
    for (const n of draftNames(edit.id)) if (!keep.has(n)) await rm(path.join(editDir(edit.id), "drafts", `${n}.json`), { force: true });
    const oldJobs = db.prepare("SELECT DISTINCT version_id FROM edit_jobs WHERE edit_id = ?").all(edit.id) as { version_id: string }[];
    for (const r of oldJobs) {
      const v = r.version_id.slice(edit.id.length + 1);
      if (!v) continue;
      if (!keep.has(v)) db.prepare("DELETE FROM edit_jobs WHERE edit_id = ? AND version_id = ?").run(edit.id, r.version_id);
      else if (planned.has(v)) db.prepare("DELETE FROM edit_jobs WHERE edit_id = ? AND version_id = ? AND kind NOT IN ('draft', 'post')").run(edit.id, r.version_id);
    }
    const postDir = path.join(editDir(edit.id), "post");
    for (const n of await readdir(postDir).catch(() => [])) if (!keep.has(n) && n !== "_") await rm(path.join(postDir, n), { recursive: true, force: true });
    const post = readStep(edit.id, "post");
    if (post && Object.keys(post).some((v) => v && !keep.has(v))) await saveStep(edit.id, "post", Object.fromEntries(Object.entries(post).filter(([v]) => !v || keep.has(v))));
    for (const p of plan.plans) enqueueJob(db, edit.workspaceId, `${edit.id}:${p.name}`, "draft", job.actor, true, "edit_jobs");
    return;
  }
  const version = plan.plans.find((p) => p.name === variant);
  if (!version) throw new Error(`The script has no version ${variant}`);
  // a planned version (plan.ts) has shots, not lines
  const shots = version.lines.length ? null : readStep(edit.id, "shots")?.[variant];
  if (shots) return draftPlan(edit, variant, shots, signal);
  const analysis = readStep(edit.id, "analysis");
  if (!analysis) throw new Error("Analyze the footage first");
  const used = new Set(version.lines.map((l) => analysis.sentences.find((s) => s.n === l.take.first)?.src).filter((s): s is string => !!s));
  const sources: Record<string, TimelineSource> = {};
  const words: Record<string, TimedWord[]> = {};
  const energy: Record<string, Float32Array> = {};
  const keyOf: Record<string, string> = {};
  for (const id of used) {
    if (signal.aborted) return;
    const row = db.prepare("SELECT v.id, a.title, a.kind, v.source_key, v.probe FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?").get(id) as
      | SourceRow
      | undefined;
    const probe = row?.probe ? (JSON.parse(row.probe) as ProbeSummary) : null;
    const w = wordsOf(db, id);
    if (!row || !probe || !w) throw new Error("Some footage changed since it was analyzed: run the edit again");
    sources[id] = sourceOf(id, row.title, probe, row.kind ?? undefined);
    words[id] = w;
    keyOf[id] = row.source_key;
    energy[id] = await energyOf(id, () => measurable(id, row.source_key), signal).catch((err) => {
      if (mayHaveAudio(probe) || signal.aborted) throw err;
      return new Float32Array();
    });
  }
  // the separate mics and second cameras of the takes used: their pictures and sound only, never their words
  const rolls = analysis.rolls ?? {};
  for (const r of [...used].flatMap((id) => (rolls[id] ? [rolls[id]!] : []))) {
    for (const o of [r.mic, ...(r.angles ?? [])]) {
      const row = o && (db.prepare("SELECT v.id, a.title, a.kind, v.probe FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?").get(o.id) as SourceRow | undefined);
      if (row?.probe) sources[row.id] = sourceOf(row.id, row.title, JSON.parse(row.probe) as ProbeSummary, row.kind ?? undefined);
    }
  }
  const hasPic = Object.values(sources).some((x) => x.w > 0);
  const shape = edit.moments && edit.shape && hasPic ? MOMENT_SHAPES[edit.shape] : null;
  const span = shape && reframeSpan(edit, version, analysis.sentences);
  // A voice has no frame to inherit. Use a wide HD canvas for a scripted documentary unless its style chose one.
  const size = edit.moments && hasPic ? shape : edit.size ??
    (!hasPic && edit.policy?.format === "documentary" && edit.script?.trim() ? { w: 1920, h: 1080 } : null);
  const effSize = size ?? Object.values(sources).find((x) => x.w > 0);
  const effW = effSize?.w ?? 1080;
  const effH = effSize?.h ?? 1920;
  const totalSourceDurationS = Object.values(sources).reduce((acc, s) => acc + (s.fps > 0 ? s.dur / s.fps : 0), 0);
  const policy = resolveEditPolicy(edit, { portrait: effH > effW, totalSourceDurationS });
  const punch =
    span && sources[span.src]?.w
      ? 1
      : policy.punchIn.enabled
        ? edit.policy?.punchIn?.scale !== undefined
          ? policy.punchIn.scale
          : edit.framing.punch > 1
            ? edit.framing.punch
            : edit.policy
              ? policy.punchIn.scale
              : 1
        : 1;
  const built = buildTimeline({
    name: `${edit.name} ${version.name}`,
    plan: version,
    lines: plan.lines,
    sentences: analysis.sentences,
    sources,
    words,
    energy,
    punch,
    eyeline: { ...analysis.eyeline, ...edit.eyeline },
    rolls,
    cut: edit.style?.pace === "natural" ? NATURAL_CUT : !edit.policy && policy.format === "short_talking" ? CUT : undefined,
    // a moment of a long recording keeps the recording's own shape (fitted into another frame it would be a small picture
    // between bars), or is reframed to the shape asked for, the picture following who talks
    size,
    wholeNarration: plan.wholeNarration,
    policy,
    framingMode: policy.framingMode,
  });
  const { notes } = built;
  let timeline = built.timeline;
  if (span && sources[span.src]?.w) {
    const src = sources[span.src]!;
    const win = windowOf(src, shape.w, shape.h, fillZoom(src, shape.w, shape.h));
    let follow: Parameters<typeof reframeTimeline>[1] = {};
    try {
      const frames = await facesIn(span.src, () => measurable(span.src, keyOf[span.src]!), span.a, span.b, src, signal);
      const said = words[span.src]!.filter((w) => w.e > span.a && w.s < span.b);
      const { turns, tracks } = turnsOf(frames, said);
      // and each speaker followed alone, for Review's reframe
      const speakers = Object.fromEntries(Object.entries(tracks).map(([n, ids]) => [n, speakerPath(frames, ids, win)]).filter(([, k]) => k.length));
      follow = { [span.src]: { keys: followPath(speakerTargets(frames, turns, tracks, win), win), turns, speakers } };
      // no faces to follow (game capture, a product, someone turned away): the subject its look names (subject.ts)
      const seeds = faceless(frames) ? describedSeeds(db, span.src, span.a, span.b) : [];
      if (seeds.length) {
        const say = () => sayFor(job, "Setting up the subject tracker, the first time only (about 4 GB)");
        const got = await trackSubject(span.src, () => measurable(span.src, keyOf[span.src]!), span.a, span.b, src.fps, seeds, signal, say).catch((e: Error) => e);
        if (got instanceof Error) {
          if (signal.aborted) return;
          const why = plainWhy(got.message);
          notes.push(`The picture stays in the middle: its subject could not be followed${why ? ` (${why})` : ""}`);
        } else if (got) follow = { [span.src]: { keys: followPath(subjectTargets(got), win) } };
        else notes.push("The picture stays in the middle: following what is in it takes a computer with an NVIDIA graphics card");
      }
    } catch (e) {
      if (signal.aborted) return;
      const why = plainWhy((e as Error).message);
      notes.push(`The picture stays in the middle: who talks could not be found${why ? ` (${why})` : ""}`);
    }
    timeline = reframeTimeline(timeline, follow, policy.framingMode);
  }
  if (!timeline.tracks.V1.items.length) throw new Error(`No speech found in ${version.title}'s takes`);
  if (edit.intro) timeline = introduced(timeline, edit.intro, plan.plans.indexOf(version), plan.plans.length, notes);
  // a cut the AI made: looked at and checked before Review (critique.ts)
  const prevSymbolic = readDraft(edit.id, version.name)?.symbolic;
  await saveDraft(edit.id, version.name, {
    timeline,
    notes,
    ...(edit.mode === "agent" ? {} : { due: 1 }),
    ...(prevSymbolic?.pendingRevision
      ? {
          symbolic: {
            generator: prevSymbolic.generator ?? "closed_pipeline",
            materialized: true,
            manifestRef: prevSymbolic.manifestRef ?? `drafts/${version.name}.manifest.json`,
            editId: edit.id,
            variant: version.name,
            pendingRevision: prevSymbolic.pendingRevision,
          },
        }
      : {}),
  });
  await clearPasses(edit.id, version.name); // cut again: its passes start over
  // a cut with no picture: its B-roll is its picture, laid with the first cut and never a pass to wait for (engine.ts nextFor)
  if (edit.style?.passes && noPicture(timeline)) await markPasses(edit.id, { [version.name]: "broll" });
}
