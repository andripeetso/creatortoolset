import type { Line, Sentence, VersionPlan } from "../../contracts/editor";
import { MAX_MOMENTS } from "../../contracts/editor";
import { parseJsonObject } from "../lib/instagram/vision";
import type { TimelineWord } from "./rhythm";

/**
 * Short videos from a long recording (an edit with `moments`): in place of matching takes to a script, the script
 * step asks the AI for the parts of the recording that stand on their own, and each becomes a version of one line and
 * one take. From there the chain is the one every edit runs: each version is cut (pauses out), drawn, and its preview
 * filed in Review. The prompt is the task and the answer's shape; what to look for is the person's own brief.
 *
 * The AI answers sentence numbers, a title and a score, never the words. Code checks every range (momentMap): inside
 * the recording, one file (unless `allowCrossSource` or an assembled timeline is used), the length asked for, no two
 * over the same sentences.
 */

export const MOMENTS_SYSTEM = `You find the parts of a long recording that work as short videos on their own. The recording is transcribed into numbered sentences, in recording order, across one or more source files.

A moment is a run of consecutive sentences, first..last, from one source file, that a viewer understands without having heard the rest: it starts where a thought starts and ends where that thought lands. Moments do not overlap. Score each from 0 to 1 for how well it stands on its own. Follow the user's brief for what to look for.

Answer with JSON only, in this shape:
{"moments":[{"first":12,"last":19,"title":"a short title for it","score":0.9}]}`;

/** A moment's shortest and longest length in seconds: half to double the length asked for, or 15 to 90 when none is. */
export const momentRange = (targetS: number): [number, number] => (targetS > 0 ? [Math.max(5, targetS / 2), targetS * 2] : [15, 90]);

export interface MomentsInput {
  sentences: Sentence[];
  /** source version id → its title, in the order the sentences are numbered */
  titles: Record<string, string>;
  brief: string;
  count: number;
  targetS: number;
  /** the person's own notes of the edit's editing style (styles.ts styleBlock); no pack or skill text: those are written for matching takes to a script */
  styleText?: string;
  /** what the person said about the moments found so far, as every later version reads it (plan.ts notesPrompt); none adds nothing */
  notes?: string;
}

export function momentsPrompt(i: MomentsInput): { system: string; user: string } {
  const ids = Object.keys(i.titles);
  const tag = (src: string) => `S${ids.indexOf(src) + 1}`;
  const [lo, hi] = momentRange(i.targetS);
  return {
    system: i.styleText ? `${MOMENTS_SYSTEM}\n\n${i.styleText}` : MOMENTS_SYSTEM,
    user: [
      `Brief:\n${i.brief.trim() || "(none)"}`,
      `Moments: up to ${i.count}, the best ones`,
      `Length: ${i.targetS > 0 ? `about ${i.targetS} seconds each, ` : ""}between ${Math.round(lo)} and ${Math.round(hi)} seconds`,
      ...(i.notes ? [i.notes] : []),
      `Sources:\n${ids.map((id) => `${tag(id)} = ${JSON.stringify(i.titles[id])}`).join("\n")}`,
      `Sentences (number, source, seconds, text):\n${i.sentences.map((s) => `${s.n} ${tag(s.src)} ${s.s.toFixed(1)}-${s.e.toFixed(1)} ${s.text}`).join("\n")}`,
    ].join("\n\n"),
  };
}

export interface RawMoment {
  first: number;
  last: number;
  title: string;
  score: number;
}

export interface TimelineMoment {
  first: number;
  last: number;
  title: string;
  score: number;
  start_s: number;
  end_s: number;
  duration_s: number;
  text: string;
}

const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const round2 = (n: number) => Math.round(n * 100) / 100;
const SENTENCE_END = /[.?!。？！।؟…]["'”’»」』)\]]*$/u;

/** The answer's shape, checked: moments is a non-empty list; a malformed one is passed on for momentMap to drop with a note. */
export function parseMoments(text: string): RawMoment[] {
  const o = parseJsonObject(text);
  if (!Array.isArray(o.moments) || !o.moments.length) throw new Error("The AI's answer has no moments");
  return o.moments.filter(obj).map((m) => ({
    first: Number(m.first),
    last: Number(m.last),
    title: typeof m.title === "string" ? m.title.replace(/\s+/g, " ").trim().slice(0, 80) : "",
    score: Number(m.score),
  }));
}

function spanDurationS(slice: Sentence[]): number {
  if (!slice.length) return 0;
  const first = slice[0]!;
  const last = slice.at(-1)!;
  if (first.src === last.src && slice.every((s) => s.src === first.src)) {
    return Math.max(0, last.e - first.s);
  }
  // Across multiple source files: sum each contiguous source run's own time span.
  let total = 0;
  let runStart = first.s;
  let runEnd = first.e;
  let runSrc = first.src;
  for (let i = 1; i < slice.length; i++) {
    const cur = slice[i]!;
    if (cur.src === runSrc) {
      runEnd = Math.max(runEnd, cur.e);
    } else {
      total += Math.max(0, runEnd - runStart);
      runSrc = cur.src;
      runStart = cur.s;
      runEnd = cur.e;
    }
  }
  total += Math.max(0, runEnd - runStart);
  return total;
}

/**
 * The AI's moments checked against the sentences, best first, at most `count`: one outside the recording, across two
 * files (unless `opts.allowCrossSource` is true), shorter or longer than asked for, or over sentences a better one
 * already has is dropped with a note. Each kept moment is a line of its own (its text: the words said in it) and a
 * version of that one line, named m1, m2, …
 */
export function momentMap(
  raw: RawMoment[],
  sentences: Sentence[],
  count: number,
  targetS: number,
  opts?: { allowCrossSource?: boolean },
): { lines: Line[]; plans: VersionPlan[]; notes: string[] } {
  const byN = new Map(sentences.map((s) => [s.n, s]));
  const [lo, hi] = momentRange(targetS);
  const allowCrossSource = opts?.allowCrossSource === true;
  const notes: string[] = [];
  const kept: (RawMoment & { src: string })[] = [];
  const best = [...raw].map((m) => ({ ...m, score: Number.isFinite(m.score) ? Math.min(1, Math.max(0, m.score)) : 0 })).sort((a, b) => b.score - a.score);
  for (const m of best) {
    const a = byN.get(m.first);
    const b = byN.get(m.last);
    const range = `${m.first}-${m.last}`;
    if (!Number.isInteger(m.first) || !Number.isInteger(m.last) || !a || !b || m.first > m.last) {
      notes.push(`Moment ${range} is not in sentences 1-${sentences.length}: left out`);
      continue;
    }
    if (!allowCrossSource && a.src !== b.src) {
      notes.push(`Moment ${range} runs across two files: left out`);
      continue;
    }
    const slice = sentences.filter((s) => s.n >= m.first && s.n <= m.last);
    const dur = spanDurationS(slice);
    if (dur < lo || dur > hi) notes.push(`Moment ${range} is ${Math.round(dur)} s, outside ${Math.round(lo)}-${Math.round(hi)} s: left out`);
    else if (kept.some((k) => m.first <= k.last && k.first <= m.last)) notes.push(`Moment ${range} runs over a better one: left out`);
    else if (kept.length < Math.min(count, MAX_MOMENTS)) kept.push({ ...m, src: a.src });
  }
  const lines: Line[] = kept.map((m, k) => ({
    id: `M${k + 1}`,
    text: sentences.filter((s) => s.n >= m.first && s.n <= m.last).map((s) => s.text).join(" "),
    takes: [{ first: m.first, last: m.last, score: m.score }],
  }));
  const plans: VersionPlan[] = kept.map((m, k) => ({ name: `m${k + 1}`, title: m.title || `Moment ${k + 1}`, lines: [{ line: `M${k + 1}`, take: lines[k]!.takes[0]! }] }));
  return { lines, plans, notes };
}

/**
 * Groups projected multi-source `TimelineWord[]` (from `timelineWords(tl, spoken)`) into numbered `Sentence[]`
 * on a unified synthetic timeline source (`src = srcId`) so `momentsPrompt`, `findMomentsChunked`, and
 * `timelineMomentsMap` can find highlight ranges across an assembled multi-clip timeline.
 */
export function timelineSentencesFromWords(
  words: TimelineWord[],
  opts?: { srcId?: string; pauseS?: number; maxWords?: number },
): Sentence[] {
  if (!words.length) return [];
  const src = opts?.srcId ?? "timeline";
  const pauseS = opts?.pauseS ?? 0.8;
  const maxWords = Math.max(5, opts?.maxWords ?? 24);
  const out: Sentence[] = [];
  let startIdx = 0;

  const flush = (endIdx: number) => {
    const slice = words.slice(startIdx, endIdx + 1);
    if (!slice.length) return;
    out.push({
      n: out.length + 1,
      src,
      text: slice.map((w) => w.w).join(" "),
      s: round2(slice[0]!.at),
      e: round2(slice.at(-1)!.end),
      w0: startIdx,
      w1: endIdx,
    });
  };

  for (let i = 0; i < words.length; i++) {
    const cur = words[i]!;
    const next = words[i + 1];
    const isLast = !next;
    const len = i - startIdx + 1;
    const gap = next ? next.at - cur.end : 0;
    if (isLast || SENTENCE_END.test(cur.w) || gap >= pauseS || len >= maxWords) {
      flush(i);
      startIdx = i + 1;
    }
  }
  return out;
}

/**
 * Maps ranked AI moments on an assembled timeline's `Sentence[]` (from `timelineSentencesFromWords`)
 * directly into `{ start_s, end_s }` timeline ranges ready for `timeline_branch`.
 */
export function timelineMomentsMap(
  raw: RawMoment[],
  sentences: Sentence[],
  count: number,
  targetS: number,
): { moments: TimelineMoment[]; notes: string[] } {
  const byN = new Map(sentences.map((s) => [s.n, s]));
  const { lines, plans, notes } = momentMap(raw, sentences, count, targetS, { allowCrossSource: true });
  const moments: TimelineMoment[] = plans.map((p, idx) => {
    const take = p.lines[0]!.take;
    const a = byN.get(take.first)!;
    const b = byN.get(take.last)!;
    const start_s = round2(a.s);
    const end_s = round2(b.e);
    return {
      first: take.first,
      last: take.last,
      title: p.title,
      score: take.score,
      start_s,
      end_s,
      duration_s: round2(Math.max(0, end_s - start_s)),
      text: lines[idx]!.text,
    };
  });
  return { moments, notes };
}

/** Transcript thresholds above which moments discovery chunks into overlapping windows. */
export const MOMENTS_CHUNK_SENTENCES = 400;
export const MOMENTS_CHUNK_SECONDS = 1200; // 20 minutes
export const MOMENTS_WINDOW_SENTENCES = 250;
export const MOMENTS_WINDOW_SECONDS = 900; // 15 minutes
export const MOMENTS_WINDOW_OVERLAP = 25;
export const MOMENTS_CONCURRENCY = 3;

/** Total spoken/footage duration covered by `sentences` across sources (seconds). */
export function momentsDurationS(sentences: Sentence[]): number {
  const spans = new Map<string, { min: number; max: number }>();
  for (const s of sentences) {
    const cur = spans.get(s.src);
    if (!cur) spans.set(s.src, { min: s.s, max: s.e });
    else {
      if (s.s < cur.min) cur.min = s.s;
      if (s.e > cur.max) cur.max = s.e;
    }
  }
  let total = 0;
  for (const { min, max } of spans.values()) total += Math.max(0, max - min);
  return total;
}

/**
 * Splits very long transcripts (> 400 sentences or > 20 min) into overlapping sentence windows so each prompt stays
 * well within model context limits while moments straddling boundaries remain wholly inside at least one window.
 */
export function momentWindows(
  sentences: Sentence[],
  opts?: {
    triggerSentences?: number;
    triggerSeconds?: number;
    maxSentences?: number;
    maxSeconds?: number;
    overlapSentences?: number;
  },
): Sentence[][] {
  const triggerSentences = opts?.triggerSentences ?? MOMENTS_CHUNK_SENTENCES;
  const triggerSeconds = opts?.triggerSeconds ?? MOMENTS_CHUNK_SECONDS;
  if (!sentences.length) return [];
  if (sentences.length <= triggerSentences && momentsDurationS(sentences) <= triggerSeconds) {
    return [sentences];
  }
  const maxSentences = Math.max(10, opts?.maxSentences ?? MOMENTS_WINDOW_SENTENCES);
  const maxSeconds = Math.max(60, opts?.maxSeconds ?? MOMENTS_WINDOW_SECONDS);
  const overlap = Math.max(0, Math.min(maxSentences - 1, opts?.overlapSentences ?? MOMENTS_WINDOW_OVERLAP));

  const windows: Sentence[][] = [];
  let start = 0;
  while (start < sentences.length) {
    let end = start;
    const srcSpan = new Map<string, { min: number; max: number }>();
    let dur = 0;
    while (end < sentences.length && end - start < maxSentences) {
      const s = sentences[end]!;
      const cur = srcSpan.get(s.src);
      const prevSpan = cur ? Math.max(0, cur.max - cur.min) : 0;
      const nextMin = cur ? Math.min(cur.min, s.s) : s.s;
      const nextMax = cur ? Math.max(cur.max, s.e) : s.e;
      const nextDur = dur - prevSpan + Math.max(0, nextMax - nextMin);
      if (end > start && nextDur > maxSeconds) break;
      srcSpan.set(s.src, { min: nextMin, max: nextMax });
      dur = nextDur;
      end++;
    }
    if (end <= start) end = start + 1;
    windows.push(sentences.slice(start, end));
    if (end >= sentences.length) break;
    const nextStart = Math.max(start + 1, end - overlap);
    start = nextStart;
  }
  return windows;
}

/**
 * Runs moments discovery in a single call for normal recordings, or across overlapping windows with bounded
 * concurrency for very long recordings (> 400 sentences or > 20 min), deduplicating overlapping window hits.
 */
export async function findMomentsChunked(
  input: MomentsInput,
  run: (system: string, user: string) => Promise<RawMoment[]>,
  concurrency = MOMENTS_CONCURRENCY,
): Promise<RawMoment[]> {
  const windows = momentWindows(input.sentences);
  if (windows.length <= 1) {
    const { system, user } = momentsPrompt(input);
    return run(system, user);
  }

  const limit = Math.max(1, Math.min(concurrency, windows.length));
  const results: RawMoment[][] = Array.from({ length: windows.length }, () => []);
  let nextIdx = 0;
  let firstEmptyErr: unknown = null;

  const worker = async () => {
    while (nextIdx < windows.length) {
      const idx = nextIdx++;
      const win = windows[idx]!;
      const present = new Set(win.map((s) => s.src));
      const winTitles = Object.fromEntries(Object.entries(input.titles).filter(([id]) => present.has(id)));
      const { system, user } = momentsPrompt({
        ...input,
        sentences: win,
        titles: winTitles,
        count: Math.min(input.count, MAX_MOMENTS),
      });
      try {
        results[idx] = await run(system, user);
      } catch (e) {
        if (e instanceof Error && e.message === "The AI's answer has no moments") {
          firstEmptyErr ??= e;
          results[idx] = [];
        } else {
          throw e;
        }
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, worker));

  const dedup = new Map<string, RawMoment>();
  for (const list of results) {
    for (const m of list) {
      const key = `${m.first}:${m.last}`;
      const prev = dedup.get(key);
      if (!prev || (Number.isFinite(m.score) ? m.score : -1) > (Number.isFinite(prev.score) ? prev.score : -1)) {
        dedup.set(key, m);
      }
    }
  }
  const merged = [...dedup.values()];
  if (!merged.length && firstEmptyErr) throw firstEmptyErr;
  return merged;
}
