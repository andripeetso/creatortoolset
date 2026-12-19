import { createHash } from "node:crypto";
import { resolveEditPolicy, type EditChronology, type EditFeedback, type EditPolicy, type Line, type Sentence, type Take, type Timeline, type VersionPlan } from "../../contracts/editor";
import { aiFor, completeWithFallback } from "../ai-complete";
import { parseJsonObject } from "../lib/instagram/vision";
import { MacClaudeError } from "../lib/mac-claude";
import { libraryDb } from "../library/db";
import { whoFor } from "../library/describe";
import { NeedsKey } from "../library/transcribe";
import { packInstructions } from "../lib/packs";
import { skillText, videoCut } from "../lib/skills";
import { finishedBlock } from "./finished";
import { readGaze, stretches as gazeStretches } from "./lookaway";
import { findMomentsChunked, momentMap, parseMoments, type RawMoment } from "./moments";
import { CONTEXT_MAX } from "../lib/workshop/context";
import { isPlanned, notesPrompt, planStep, workspaceSetup } from "./plan";
import { ownerOf, readDraft, readEdit, readStep, saveEdit, saveStep, UNNAMED, type EditMeta, type StepFiles } from "./store";
import { styleBlock } from "./styles";
import type { StepContext } from "./worker";

/**
 * The AI Editor's script step: the AI groups the numbered sentences into lines, lists and scores each line's takes,
 * and orders lines into the versions asked for; then code hands out the takes (allocate) so versions share as little
 * voice as they can. The prompt is the task and the answer's shape; the only taste in it is the user's own brief.
 * It runs on the creator's AI (aiFor "editor"): no route parks the step with what to add, a Mac that is off too.
 */

/** The most of a first line an unnamed edit is named with. */
const NAME_MAX = 60;

/** A take scored under this is used only when a line has nothing better. */
export const USABLE = 0.5;

const SYSTEM = `You plan the edit of a video from its raw footage. The footage is transcribed into numbered sentences, in recording order, across one or more source files. The speaker often says the same thing more than once: each attempt is a take.

Group the sentences into lines: a line is one thing the finished video says. A line's text is the words its best take speaks, not a summary: the cut keeps the words of each take that match it. Omit \`text\` when the top take's sentence(s) are already clean end-to-end (the server fills it in automatically). Include \`text\` ONLY when trimming a false start, stumble, filler, or keeping only part of a sentence. For each line, list every take of it in the footage. A take is a run of consecutive sentences, first..last, from one source file, with a score from 0 to 1 for how usable it is. Sentences the video does not need belong to no line.

Score takes for the brief using the supplied words, timing, notes and observations. Gaze describes where someone looked. It cannot tell you why, or how a delivery sounded. Preserve intentional hesitations and reactions. When a script is given, cover each recorded line in script order unless the brief asks otherwise. Prefer wording that matches the script when other considerations are equal.

Then plan the versions asked for: each version is an order of line ids that makes a whole video. Versions may use different lines and orders. Follow the user's brief.

Answer with JSON only, in this shape ("text" is optional — omit it when the top take's sentence(s) need no trimming):
{"lines":[{"id":"L1","takes":[{"first":3,"last":4,"score":0.9}]},{"id":"L2","text":"only when trimming a false start or partial sentence","takes":[{"first":5,"last":5,"score":0.9}]}],"versions":[{"name":"a short name","lines":["L1","L2"]}]}`;

const CHRONOLOGY_PRESERVE_RULE = `Chronology: preserve the chronological recording order of clips and scenes from start to finish. Do NOT scramble or reorder separate clips or moments out of chronological order as if they were multi-take readings of one script. Only list multiple takes under one line when the speaker actually repeats the same phrase or point in the same moment; otherwise keep each scene's lines in recording order.`;

export interface ScriptInput {
  sentences: Sentence[];
  /** source version id → its title, in the order the sentences are numbered */
  titles: Record<string, string>;
  brief: string;
  script: string;
  versions: number;
  targetS: number;
  /** Installed packs' instructions for editor.script (api/lib/packs.ts), added after the app's own system prompt. */
  packText?: string;
  /** For an edit in an editing style: the closest edits its maker finished in that style (finished.ts), after the target length. */
  examples?: string;
  /** what the person said about its versions so far (EditMeta.feedback), oldest first, after the examples; none adds nothing */
  notes?: EditFeedback[];
  /** with notes: each version as it is now, line by line with the take it has (lastOf), so the next one starts from it; read only with notes */
  last?: { name: string; title: string; lines: { id: string; text: string; take: Pick<Take, "first" | "last">; at?: number }[] }[];
  /** measured per-source delivery cues (e.g. heavy off-camera / look-away ratio); omitted when none measured */
  sourceCues?: Record<string, string>;
  /** measured per-sentence delivery/visual cues (e.g. "looking away", "blurry"); omitted when none measured */
  cues?: Record<number, string>;
  /** Edit policy chronology mode ("preserve" keeps chronological arc; "reorder_script" allows multi-take reordering). */
  chronology?: EditChronology;
  /** Optional chapter header when running Stage 2 of long-form Map-Reduce. */
  chapterContext?: string;
}

/** A revise's ask, as the shot-list revise says it (plan.ts revisePrompt): what the notes don't speak to stays. */
const REVISE_ASK =
  'Make the next version from the last one and change what the notes speak to, nothing else: a line the notes don\'t speak to stays as it is (its id, its words, its place in the order, and the take it has, scored highest of that line\'s takes), and a new line, with a new id, takes the place of each one that changes (its words or its take). Unchanged kept lines may also omit "text" (the server carries forward their prior words). A note\'s times (0:26) are times in that version\'s cut, as each line\'s at says. Versions are in the same order as the versions above. When a note asks for a different whole (shorter, another order, another opening, or to follow or restore the script), write all of its lines new.';

const clock = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

export function scriptPrompt(i: ScriptInput): { system: string; user: string } {
  const ids = Object.keys(i.titles);
  const tag = (src: string) => `S${ids.indexOf(src) + 1}`;
  const parts = [`Brief:\n${i.brief.trim() || "(none)"}`];
  if (i.chapterContext?.trim()) parts.push(i.chapterContext.trim());
  if (i.script.trim()) parts.push(`The script the takes were read from:\n${i.script.trim()}`);
  parts.push(`Versions: ${i.versions}`);
  if (i.targetS) parts.push(`Target length: about ${i.targetS} seconds`);
  if (i.examples) parts.push(i.examples);
  if (i.notes?.length) parts.push(notesPrompt(i.notes));
  parts.push(`Sources:\n${ids.map((id) => `${tag(id)} = ${JSON.stringify(i.titles[id])}${i.sourceCues?.[id] ? ` [${i.sourceCues[id]}]` : ""}`).join("\n")}`);
  parts.push(
    `Sentences (number, source, seconds, text):\n${i.sentences.map((s) => `${s.n} ${tag(s.src)} ${s.s.toFixed(1)}-${s.e.toFixed(1)}${i.cues?.[s.n] ? ` [${i.cues[s.n]}]` : ""} ${s.text}`).join("\n")}`,
  );
  // a revise: the last version line by line, after the sentences its takes are numbered by
  if (i.notes?.length && i.last?.length)
    parts.push(
      `The last version${i.last.length > 1 ? "s" : ""}, line by line (each with the take it has, first..last):\n${i.last.map((v) => `${v.name} ${JSON.stringify(v.title)}:\n${v.lines.map((l) => `  ${l.id}, ${l.at !== undefined ? `at ${clock(l.at)}, ` : ""}take ${l.take.first}..${l.take.last}: ${l.text}`).join("\n")}`).join("\n")}`,
      REVISE_ASK,
    );
  const systemParts = [SYSTEM];
  if (i.chronology === "preserve") systemParts.push(CHRONOLOGY_PRESERVE_RULE);
  if (i.packText) systemParts.push(i.packText);
  return { system: systemParts.join("\n\n"), user: parts.join("\n\n") };
}

export interface RawScript {
  lines: { id: string; text: string; textOmitted: boolean; takes: Take[] }[];
  versions: { name: string; lines: string[] }[];
}

const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, max: number) => (typeof v === "string" || typeof v === "number" ? String(v).trim().slice(0, max) : "");

/** The answer's shape, checked: lines is a non-empty list; anything malformed inside is passed on for takeMap to drop with a note. */
export function parseScript(text: string): RawScript {
  const o = parseJsonObject(text);
  if (!Array.isArray(o.lines) || !o.lines.length) throw new Error("The AI's answer has no lines");
  return {
    lines: o.lines.filter(obj).map((l) => {
      const textOmitted = typeof l.text !== "string" || l.text.trim() === "";
      return {
        id: str(l.id, 40),
        text: textOmitted ? "" : str(l.text, 2000),
        textOmitted,
        takes: (Array.isArray(l.takes) ? l.takes : []).filter(obj).map((t) => ({ first: Number(t.first), last: Number(t.last), score: Number(t.score) })),
      };
    }),
    versions: (Array.isArray(o.versions) ? o.versions : []).filter(obj).map((v) => ({
      name: str(v.name, 80),
      lines: (Array.isArray(v.lines) ? v.lines : []).map((x) => str(x, 40)),
    })),
  };
}

export interface Mapped {
  lines: Line[];
  versions: { name: string; title: string; lines: string[] }[];
  notes: string[];
}

const same = (a: Take, b: Take) => a.first === b.first && a.last === b.last;

/** A revise's last versions (lastOf): each line with the take it had. */
export type LastTakes = { name: string; title: string; lines: { id: string; text: string; take: Take }[] }[];

/** The AI's lines and versions checked against the sentences: takes outside the footage or across two files are dropped with a note. */
export function takeMap(raw: RawScript, sentences: Sentence[], count: number, last: LastTakes = []): Mapped {
  const notes: string[] = [];
  const byN = new Map(sentences.map((s) => [s.n, s]));
  const max = sentences.length;
  const textOf = (take: Take) => {
    const topSrc = byN.get(take.first)!.src;
    return sentences
      .filter((s) => s.n >= take.first && s.n <= take.last && s.src === topSrc)
      .sort((a, b) => a.n - b.n)
      .map((s) => s.text.trim())
      .filter(Boolean)
      .join(" ");
  };
  const lines: Line[] = [];
  for (const l of raw.lines) {
    if (!l.id || lines.some((x) => x.id === l.id)) {
      notes.push(`A line with ${l.id ? `a second id “${l.id}”` : "no id"} was left out`);
      continue;
    }
    const takes: Take[] = [];
    for (const t of l.takes) {
      const a = byN.get(t.first);
      const b = byN.get(t.last);
      const range = `${t.first}-${t.last}`;
      if (!Number.isInteger(t.first) || !Number.isInteger(t.last) || !a || !b || t.first > t.last) notes.push(`Line ${l.id}: take ${range} is not in sentences 1-${max}: left out`);
      else if (a.src !== b.src) notes.push(`Line ${l.id}: take ${range} runs across two files: left out`);
      else takes.push({ first: t.first, last: t.last, score: Number.isFinite(t.score) ? Math.min(1, Math.max(0, t.score)) : 0 });
    }
    if (!takes.length) {
      notes.push(`Line ${l.id} has no take in the footage: left out`);
      continue;
    }
    takes.sort((x, y) => y.score - x.score);
    let text = l.text;
    if (l.textOmitted || !text.trim()) {
      const prev = last
        .flatMap((v) => v.lines)
        .find((pl) => pl.id === l.id && pl.text.trim() !== "" && takes.some((t) => same(t, pl.take)));
      text = prev ? prev.text.trim() : takes.map(textOf).find(Boolean) ?? l.id;
    }
    lines.push({ id: l.id, text, takes });
  }
  const known = new Set(lines.map((l) => l.id));
  const versions: Mapped["versions"] = [];
  for (const v of raw.versions) {
    const unknown = v.lines.filter((id) => !known.has(id));
    if (unknown.length) notes.push(`${v.name || "A version"} names lines that are not there (${unknown.join(", ")}): skipped them`);
    const ids = [...new Set(v.lines.filter((id) => known.has(id)))];
    if (ids.length && versions.length < count) versions.push({ name: `v${versions.length + 1}`, title: v.name || `Version ${versions.length + 1}`, lines: ids });
  }
  if (!versions.length && lines.length) versions.push({ name: "v1", title: "Version 1", lines: lines.map((l) => l.id) });
  if (versions.length < count) notes.push(`The AI planned ${versions.length} of the ${count} versions asked for`);
  return { lines, versions, notes };
}

const overlaps = (a: Take, b: Take) => a.first <= b.last && a.last >= b.first;

// Earliest finish gives the maximum number of disjoint readings. Keep the
// highest-ranked choice that still leaves enough for the remaining versions.
function independentTake(pool: Take[], reserved: Take[], wanted: number) {
  const free = pool.filter(t => !reserved.some(u => overlaps(u, t)));
  if (wanted <= 1 || free.length < 2) return free[0];
  const ordered = [...free].sort((a, b) => a.last - b.last);
  const capacity = (exclude?: Take) => {
    let count = 0, end = -Infinity;
    for (const t of ordered) {
      if (t.first <= end || (exclude && overlaps(t, exclude))) continue;
      end = t.last;
      count++;
      if (count >= wanted) break;
    }
    return count;
  };
  const needed = Math.min(wanted, capacity());
  return free.find(t => 1 + capacity(t) >= needed);
}

/**
 * Hands out takes: each version in order gets, per line, the best take no earlier version used (scored USABLE or more
 * when the line has one), so versions share no voice while lines have spare takes. A line out of takes reuses its best,
 * with a note. In a revise (`last`), a line its version had before with the same words keeps the take it had: what the
 * notes don't speak to stays, whatever the AI scored this time.
 */
export function allocate(lines: Line[], versions: Mapped["versions"], last: LastTakes = []): { plans: VersionPlan[]; notes: string[] } {
  const byId = new Map(lines.map((l) => [l.id, l]));
  // a version is found by its title first: one the notes dropped moves the others up a name, never onto its takes
  const was = (v: Mapped["versions"][number]) => last.find((p) => p.title === v.title) ?? last.find((p) => p.name === v.name);
  const pin = (v: Mapped["versions"][number], line: Line) => was(v)?.lines.find((l) => l.id === line.id && l.text.trim() === line.text.trim())?.take;
  // Sentence ranges identify recordings across line names. Reserve unchanged
  // readings first, then choose for lines with fewer options before flexible ones.
  const used: Take[] = [];
  const notes: string[] = [];
  const pending = new Map<string, { pool: Take[]; picks: { title: string; slot: { take: Take } }[] }>();
  const plans = versions.map(v => ({
    name: v.name,
    title: v.title,
    lines: v.lines.map(id => {
      const line = byId.get(id)!;
      const kept = pin(v, line);
      if (kept) {
        if (used.some(u => overlaps(u, kept))) notes.push(`${v.title} keeps a shared reading of line ${id} (${kept.first}-${kept.last}) from the previous cut`);
        used.push(kept);
        return { line: id, take: line.takes.find(t => same(t, kept)) ?? kept };
      }
      let group = pending.get(id);
      if (!group) {
        const good = line.takes.filter(t => t.score >= USABLE);
        group = { pool: good.length ? good : line.takes, picks: [] };
        pending.set(id, group);
      }
      const slot = { line: id, take: group.pool[0]! };
      group.picks.push({ title: v.title, slot });
      return slot;
    }),
  }));
  for (const [id, { pool, picks }] of [...pending].sort(([, a], [, b]) => a.pool.length - b.pool.length)) {
    for (const [i, { title, slot }] of picks.entries()) {
      const choice = independentTake(pool, used, picks.length - i);
      if (choice) slot.take = choice;
      else notes.push(`${title} reuses line ${id}'s take ${slot.take.first}-${slot.take.last}. No independent reading remains in the usable takes`);
      used.push(slot.take);
    }
  }
  return { plans, notes };
}

/** The Mac kinds that mean nobody is there to answer (off, or the provider gone), not that the run failed. */
export function macAway(e: unknown): MacClaudeError | null {
  const m = e instanceof MacClaudeError ? e : e instanceof Error && e.cause instanceof MacClaudeError ? e.cause : null;
  return m && (m.kind === "unclaimed" || m.kind === "gone") ? m : null;
}

/** The sentences takes are numbered by, in short: analyzed again (a file added, a transcript redone), the numbers may mean other words. */
export function heardOf(sentences: Sentence[]): string {
  return createHash("sha1").update(sentences.map((x) => `${x.n}\t${x.src}\t${x.s}\t${x.e}\t${x.text}`).join("\n")).digest("hex").slice(0, 16);
}

/**
 * Each version of the edit's script as it is now (plan.json: the AI's, with what the person changed in the script table
 * since), for a revise: `last` as the AI is shown it, each line at its start in the version's cut (its marker, timeline.ts;
 * a cut without one: its takes end to end), and `kept`, the takes a revise keeps: none when the sentences were analyzed
 * again since the plan, and never a take the sentences don't hold.
 */
export function lastVersions(p: StepFiles["plan"] | null, sentences: Sentence[], cutOf: (name: string) => Timeline | null | undefined): { last: NonNullable<ScriptInput["last"]> & LastTakes; kept: LastTakes } {
  const text = new Map((p?.lines ?? []).map((l) => [l.id, l.text]));
  const byN = new Map(sentences.map((s) => [s.n, s]));
  const len = (t: Take) => Math.max(0, (byN.get(t.last)?.e ?? 0) - (byN.get(t.first)?.s ?? 0));
  const last = (p?.plans ?? []).filter((v) => v.lines.length).map((v) => {
    const tl = cutOf(v.name);
    const marked = new Map((tl?.markers ?? []).map((m) => [m.name, m.rec / tl!.fps]));
    let at = 0;
    return {
      name: v.name,
      title: v.title,
      lines: v.lines.map((l) => {
        const line = { id: l.line, text: text.get(l.line) ?? "", take: l.take, at: marked.get(l.line) ?? at };
        at += len(l.take);
        return line;
      }),
    };
  });
  const held = (t: Take) => {
    const a = byN.get(t.first);
    const b = byN.get(t.last);
    return !!a && !!b && a.src === b.src && t.first <= t.last;
  };
  // a plan made before `heard` was kept: its takes are kept where the sentences hold them
  const same = !p?.heard || p.heard === heardOf(sentences);
  return { last, kept: same ? last.map((v) => ({ ...v, lines: v.lines.filter((l) => held(l.take)) })) : [] };
}

function titlesOf(edit: EditMeta, sentences: Sentence[]): Record<string, string> {
  const titles: Record<string, string> = {};
  const q = libraryDb().prepare("SELECT a.title FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?");
  for (const s of sentences) titles[s.src] ??= (q.get(s.src) as { title: string } | undefined)?.title ?? `Source ${edit.sources.indexOf(s.src) + 1}`;
  return titles;
}

/**
 * Reads measured delivery & visual cues for the sources in `sentences`:
 * - Gaze look-away stretches (lookaway.ts readGaze) when a source has cached gaze data.
 * - Visual flaws (blurry, too dark, shaky, etc.) from the library's `stretches` table.
 * Returns empty objects when nothing is measured so unmeasured edits keep identical prompts.
 */
export function deliveryCues(sentences: Sentence[], policy: Pick<EditPolicy, "lookawayCover">): { sourceCues: Record<string, string>; cues: Record<number, string> } {
  const sourceCues: Record<string, string> = {};
  const perSentence = new Map<number, Set<string>>();
  const add = (n: number, label: string) => {
    let set = perSentence.get(n);
    if (!set) perSentence.set(n, (set = new Set()));
    set.add(label);
  };

  const srcs = [...new Set(sentences.map((s) => s.src))];
  for (const src of srcs) {
    const g = policy.lookawayCover ? readGaze(src) : undefined;
    if (!g || !g.fps || !g.samples.length) continue;
    const spans = gazeStretches(g, policy, { treatMissingAsAway: false }).map(([a, b]): [number, number] => [a / g.fps, b / g.fps]);
    if (!spans.length) continue;
    const totalS = (g.samples.length * g.step) / g.fps;
    const awayS = spans.reduce((sum, [a, b]) => sum + Math.max(0, b - a), 0);
    if (totalS > 0 && awayS / totalS >= 0.5) {
      sourceCues[src] = `looking away ~${Math.round((awayS / totalS) * 100)}%`;
    }
    for (const s of sentences) {
      if (s.src !== src) continue;
      const len = Math.max(0.1, s.e - s.s);
      const ov = spans.reduce((sum, [a, b]) => sum + Math.max(0, Math.min(s.e, b) - Math.max(s.s, a)), 0);
      if (ov / len >= 0.45) add(s.n, "looking away");
    }
  }

  if (srcs.length) {
    try {
      const ph = srcs.map(() => "?").join(",");
      const rows = libraryDb()
        .prepare(`SELECT version_id, seg, a, b, flaws FROM stretches WHERE version_id IN (${ph}) AND flaws IS NOT NULL AND flaws != '' ORDER BY version_id, seg, source = 'user' DESC`)
        .all(...srcs) as { version_id: string; seg: number; a: number; b: number; flaws: string }[];
      let lastKey = "";
      for (const r of rows) {
        const key = `${r.version_id}:${r.seg}`;
        if (key === lastKey) continue;
        lastKey = key;
        let flaws: string[] = [];
        try {
          const parsed = JSON.parse(r.flaws) as unknown;
          if (Array.isArray(parsed)) flaws = parsed.filter((x): x is string => typeof x === "string" && x.length > 0);
        } catch {
          // ignore malformed JSON
        }
        if (!flaws.length) continue;
        for (const s of sentences) {
          if (s.src !== r.version_id) continue;
          if (r.a < s.e && r.b > s.s) {
            for (const f of flaws) add(s.n, f);
          }
        }
      }
    } catch {
      // minimal DBs without stretches table: skip visual flaws silently
    }
  }

  const cues: Record<number, string> = {};
  for (const [n, set] of perSentence) cues[n] = [...set].join(", ");
  return { sourceCues, cues };
}

/** Transcript thresholds above which script planning automatically switches to 2-stage Map-Reduce. */
export const LONG_FORM_SENTENCES = 120;
export const LONG_FORM_SECONDS = 360; // 6 minutes
/** Target per-chapter ceiling (~3-5 min) for Stage 2 parallel chapter cuts. */
export const CHAPTER_MAX_SENTENCES = 90;
export const CHAPTER_TARGET_S = 240;
export const CHAPTER_MAX_S = 300;
/** Bounded parallel concurrency for Stage 2 chapter cuts. */
export const CHAPTER_CONCURRENCY = 3;

/** Total spoken/footage duration covered by `sentences` across sources (seconds). */
export function transcriptDurationS(sentences: Sentence[]): number {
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

/** True when a transcript exceeds 120 sentences or 360 s (6 minutes) and needs 2-stage Map-Reduce. */
export function isLongFormTranscript(sentences: Sentence[]): boolean {
  return sentences.length > LONG_FORM_SENTENCES || transcriptDurationS(sentences) > LONG_FORM_SECONDS;
}

/** One chronological clip or sub-clip summary fed into Stage 1 (Outline / Scene Map). */
export interface ClipUnit {
  /** 1-based chronological index (U1, U2, ...). */
  index: number;
  src: string;
  title: string;
  firstN: number;
  lastN: number;
  durationS: number;
  sentenceCount: number;
  sentences: Sentence[];
  quotes: string[];
  visuals: string[];
}

/** One ordered chapter/scene produced by Stage 1 and cut independently in Stage 2. */
export interface OutlineChapter {
  id: string;
  title: string;
  /** 1-based ClipUnit indices assigned to this chapter. */
  units: number[];
  goal: string;
  targetS?: number;
}

/** Runs `fn` across `items` with bounded concurrency `limit`, preserving input order. */
export async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  if (!items.length) return [];
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const worker = async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return results;
}

/** Reads brief visual stretch descriptions from the library DB when available (silent no-op on minimal DBs). */
function visualSummariesFor(srcs: string[]): Record<string, { a: number; b: number; text: string }[]> {
  const out: Record<string, { a: number; b: number; text: string }[]> = {};
  if (!srcs.length) return out;
  try {
    const ph = srcs.map(() => "?").join(",");
    const rows = libraryDb()
      .prepare(`SELECT version_id, seg, a, b, text FROM stretches WHERE version_id IN (${ph}) AND text IS NOT NULL AND text != '' ORDER BY version_id, seg, source = 'user' DESC`)
      .all(...srcs) as { version_id: string; seg: number; a: number; b: number; text: string }[];
    let lastKey = "";
    for (const r of rows) {
      const key = `${r.version_id}:${r.seg}`;
      if (key === lastKey) continue;
      lastKey = key;
      const text = r.text.replace(/\s+/g, " ").trim();
      if (!text) continue;
      (out[r.version_id] ??= []).push({ a: r.a, b: r.b, text });
    }
  } catch {
    // minimal DBs without stretches table: skip visual summaries silently
  }
  return out;
}

/**
 * Partitions `sentences` into chronological ClipUnits (1 per clip, splitting very long single recordings into ~4-min
 * segments) with duration, representative quotes, and visual descriptions if present.
 */
export function buildClipUnits(
  sentences: Sentence[],
  titles: Record<string, string>,
  visualsBySrc: Record<string, { a: number; b: number; text: string }[]> = {},
): ClipUnit[] {
  const groups: Sentence[][] = [];
  for (const s of sentences) {
    const cur = groups.at(-1);
    const sameSrc = cur && cur[0]!.src === s.src;
    const spanS = cur ? Math.max(0, s.e - cur[0]!.s) : 0;
    if (sameSrc && cur.length < CHAPTER_MAX_SENTENCES && spanS <= CHAPTER_TARGET_S) {
      cur.push(s);
    } else {
      groups.push([s]);
    }
  }
  return groups.map((g, k) => {
    const first = g[0]!;
    const last = g.at(-1)!;
    const durationS = Math.max(0.1, last.e - first.s);
    const quoteIdx = [...new Set([0, Math.floor(g.length / 2), g.length - 1])];
    const quotes = quoteIdx
      .map((i) => g[i]!.text.replace(/\s+/g, " ").trim().slice(0, 120))
      .filter(Boolean);
    const visRows = (visualsBySrc[first.src] ?? []).filter((v) => v.a < last.e && v.b > first.s);
    const visuals: string[] = [];
    for (const v of visRows) {
      const t = v.text.slice(0, 80);
      if (!visuals.includes(t)) visuals.push(t);
      if (visuals.length >= 3) break;
    }
    return {
      index: k + 1,
      src: first.src,
      title: titles[first.src] ?? first.src,
      firstN: first.n,
      lastN: last.n,
      durationS,
      sentenceCount: g.length,
      sentences: g,
      quotes,
      visuals,
    };
  });
}

const OUTLINE_SYSTEM = `You organize a long-form video's raw clips into an ordered chapter/scene outline before each chapter is edited in detail.
Each clip/segment is listed with its chronological index (U1, U2, ...), source title, duration, sentence count, representative quotes, and optional visual descriptions.

Group the clips you want to keep into logical chapters of roughly 3–5 minutes of raw material each (smaller if the clip is a standalone beat). Drop off-topic or completely unusable clips by omitting them. Follow the user's brief and target length.

Answer with JSON only, in this shape:
{"chapters":[{"id":"C1","title":"Opening","units":[1,2],"goal":"Introduce the topic and setting","targetS":90}]}`;

export function outlinePrompt(opts: {
  units: ClipUnit[];
  brief: string;
  script: string;
  targetS: number;
  versions: number;
  chronology: EditChronology;
  packText?: string;
  notes?: EditFeedback[];
}): { system: string; user: string } {
  const chronRule =
    opts.chronology === "preserve"
      ? `Chronology: PRESERVE chronological recording order. Chapters MUST progress in strictly ascending unit index order (e.g. C1:[1,2], C2:[3,4,5], ...). Do NOT reorder scenes across time.`
      : `Chronology: ${opts.chronology}. You may group multi-take clips covering the same script beat into the same chapter and order chapters to fit the brief/script.`;
  const systemParts = [OUTLINE_SYSTEM, chronRule];
  if (opts.packText) systemParts.push(opts.packText);
  const parts = [`Brief:\n${opts.brief.trim() || "(none)"}`];
  if (opts.script.trim()) parts.push(`The script the takes were read from:\n${opts.script.trim()}`);
  parts.push(`Versions: ${opts.versions}`);
  if (opts.targetS) parts.push(`Target total length: about ${opts.targetS} seconds`);
  if (opts.notes?.length) parts.push(notesPrompt(opts.notes));
  const unitLines = opts.units.map((u) => {
    const vis = u.visuals.length ? ` | visuals: ${u.visuals.join("; ")}` : "";
    const q = u.quotes.length ? ` | quotes: ${u.quotes.map((x) => JSON.stringify(x)).join(" / ")}` : "";
    return `U${u.index} (${Math.round(u.durationS)}s, ${u.sentenceCount} sentences #${u.firstN}-${u.lastN}) ${JSON.stringify(u.title)}${vis}${q}`;
  });
  parts.push(`Clips/segments in chronological recording order:\n${unitLines.join("\n")}`);
  return { system: systemParts.join("\n\n"), user: parts.join("\n\n") };
}

export function parseOutline(text: string): OutlineChapter[] {
  const o = parseJsonObject(text);
  if (!Array.isArray(o.chapters) || !o.chapters.length) throw new Error("The AI's outline has no chapters");
  return o.chapters.filter(obj).map((ch, k) => {
    const rawUnits = Array.isArray(ch.units) ? ch.units : [];
    const units = [...new Set(rawUnits.map((u) => Math.round(Number(String(u).replace(/^U/i, "")))).filter((n) => Number.isInteger(n) && n >= 1))];
    const tS = Number(ch.targetS);
    return {
      id: str(ch.id, 30) || `C${k + 1}`,
      title: str(ch.title, 100) || `Chapter ${k + 1}`,
      units,
      goal: str(ch.goal, 240),
      ...(Number.isFinite(tS) && tS > 0 ? { targetS: Math.round(tS) } : {}),
    };
  });
}

/**
 * Validates Stage 1 outline chapters against `units`, deduplicates unit assignments, enforces strictly ascending
 * chronological order when `chronology === "preserve"`, splits oversized chapters (>90 sentences or >300s) into
 * ~3–5 min sub-chapters, and falls back to chronological ~4-min chapters if the outline is empty.
 */
export function normalizeOutline(raw: OutlineChapter[], units: ClipUnit[], chronology: EditChronology): OutlineChapter[] {
  const byIdx = new Map(units.map((u) => [u.index, u]));
  const cleaned: OutlineChapter[] = [];
  const seenUnits = new Set<number>();

  let ordered = raw
    .map((ch) => ({
      ...ch,
      units: ch.units.filter((idx) => byIdx.has(idx)),
    }))
    .filter((ch) => ch.units.length > 0);

  if (chronology === "preserve") {
    ordered = ordered
      .map((ch) => ({ ...ch, units: [...ch.units].sort((a, b) => a - b) }))
      .sort((a, b) => a.units[0]! - b.units[0]!);
  }

  for (const ch of ordered) {
    const fresh = ch.units.filter((idx) => !seenUnits.has(idx));
    if (!fresh.length) continue;
    for (const idx of fresh) seenUnits.add(idx);
    cleaned.push({ ...ch, units: fresh });
  }

  // Fallback when AI returned no valid units: build deterministic ~4-min chronological chapters covering all units
  if (!cleaned.length) {
    let cur: number[] = [];
    let curSent = 0;
    let curDur = 0;
    const flush = () => {
      if (!cur.length) return;
      const n = cleaned.length + 1;
      cleaned.push({ id: `C${n}`, title: `Part ${n}`, units: cur, goal: "Chronological segment" });
      cur = [];
      curSent = 0;
      curDur = 0;
    };
    for (const u of units) {
      if (cur.length && (curSent + u.sentenceCount > CHAPTER_MAX_SENTENCES || curDur + u.durationS > CHAPTER_TARGET_S)) {
        flush();
      }
      cur.push(u.index);
      curSent += u.sentenceCount;
      curDur += u.durationS;
    }
    flush();
  }

  // Split any oversized chapter so every Stage 2 call stays within ~3-5 minutes and <= CHAPTER_MAX_SENTENCES
  const bounded: OutlineChapter[] = [];
  for (const ch of cleaned) {
    const chunks: number[][] = [];
    let cur: number[] = [];
    let curSent = 0;
    let curDur = 0;
    for (const idx of ch.units) {
      const u = byIdx.get(idx)!;
      if (cur.length && (curSent + u.sentenceCount > CHAPTER_MAX_SENTENCES || curDur + u.durationS > CHAPTER_MAX_S)) {
        chunks.push(cur);
        cur = [];
        curSent = 0;
        curDur = 0;
      }
      cur.push(idx);
      curSent += u.sentenceCount;
      curDur += u.durationS;
    }
    if (cur.length) chunks.push(cur);
    chunks.forEach((chunkUnits, partIdx) => {
      const suffix = chunks.length > 1 ? ` (part ${partIdx + 1}/${chunks.length})` : "";
      const totalChunkDur = chunkUnits.reduce((s, idx) => s + byIdx.get(idx)!.durationS, 0);
      const chTotalDur = Math.max(0.1, ch.units.reduce((s, idx) => s + byIdx.get(idx)!.durationS, 0));
      const subTargetS = ch.targetS ? Math.max(10, Math.round((ch.targetS * totalChunkDur) / chTotalDur)) : undefined;
      bounded.push({
        id: chunks.length > 1 ? `${ch.id}_${partIdx + 1}` : ch.id,
        title: `${ch.title}${suffix}`,
        units: chunkUnits,
        goal: ch.goal,
        ...(subTargetS ? { targetS: subTargetS } : {}),
      });
    });
  }
  return bounded;
}

/**
 * Stitches Stage 2 per-chapter RawScripts in chapter order into a single RawScript with globally unique line IDs
 * and deduplicated takes so no spoken segment is duplicated across chapter boundaries.
 */
export function stitchChapterScripts(chapters: { chapter: OutlineChapter; raw: RawScript }[], versionCount: number): RawScript {
  const lines: RawScript["lines"] = [];
  const seenTakeKeys = new Map<string, string>(); // "first-last" of top take -> global line id
  const versionTitles: string[] = [];
  const versionLines: string[][] = Array.from({ length: Math.max(1, versionCount) }, () => []);

  chapters.forEach(({ raw }, ci) => {
    const localToGlobal = new Map<string, string>();
    for (const l of raw.lines) {
      if (!l.id || !l.takes.length) continue;
      const top = [...l.takes].sort((a, b) => (Number.isFinite(b.score) ? b.score : 0) - (Number.isFinite(a.score) ? a.score : 0))[0]!;
      const takeKey = `${top.first}-${top.last}`;
      const existingGlobal = seenTakeKeys.get(takeKey);
      if (existingGlobal) {
        localToGlobal.set(l.id, existingGlobal);
        continue;
      }
      const globalId = `C${ci + 1}_${l.id}`;
      seenTakeKeys.set(takeKey, globalId);
      localToGlobal.set(l.id, globalId);
      lines.push({ ...l, id: globalId });
    }

    const vTotal = Math.max(1, versionCount);
    for (let vi = 0; vi < vTotal; vi++) {
      const v = raw.versions[vi] ?? raw.versions[0];
      if (!v) continue;
      if (!versionTitles[vi] && v.name) versionTitles[vi] = v.name;
      const target = versionLines[vi]!;
      const already = new Set(target);
      for (const localId of v.lines) {
        const gid = localToGlobal.get(localId);
        if (gid && !already.has(gid)) {
          already.add(gid);
          target.push(gid);
        }
      }
    }
  });

  const versions = versionLines
    .map((lineIds, vi) => ({ name: versionTitles[vi] || `Version ${vi + 1}`, lines: lineIds }))
    .filter((v) => v.lines.length > 0);
  return { lines, versions };
}

/**
 * 2-stage Map-Reduce for long-form transcripts (> 120 sentences or > 360 s):
 * Stage 1 builds an ordered chapter/scene outline respecting `chronology`;
 * Stage 2 cuts each ~3–5 min chapter in parallel (bounded concurrency 3) and stitches into one RawScript.
 */
export async function planLongFormScript(
  opts: {
    sentences: Sentence[];
    titles: Record<string, string>;
    brief: string;
    script: string;
    versions: number;
    targetS: number;
    chronology: EditChronology;
    packText?: string;
    examples?: string;
    notes?: EditFeedback[];
    last?: ScriptInput["last"];
    sourceCues?: Record<string, string>;
    cues?: Record<number, string>;
    visualsBySrc?: Record<string, { a: number; b: number; text: string }[]>;
    concurrency?: number;
  },
  runOutline: (system: string, user: string) => Promise<OutlineChapter[]>,
  runChapter: (system: string, user: string) => Promise<RawScript>,
): Promise<RawScript> {
  const units = buildClipUnits(opts.sentences, opts.titles, opts.visualsBySrc);
  const stage1 = outlinePrompt({
    units,
    brief: opts.brief,
    script: opts.script,
    targetS: opts.targetS,
    versions: opts.versions,
    chronology: opts.chronology,
    packText: opts.packText,
    notes: opts.notes,
  });
  const rawOutline = await runOutline(stage1.system, stage1.user);
  const chapters = normalizeOutline(rawOutline, units, opts.chronology);
  const byIdx = new Map(units.map((u) => [u.index, u]));
  const totalOutlineDurS = Math.max(
    1,
    chapters.reduce((sum, ch) => sum + ch.units.reduce((s, idx) => s + byIdx.get(idx)!.durationS, 0), 0),
  );

  const chapterResults = await mapWithConcurrency(chapters, opts.concurrency ?? CHAPTER_CONCURRENCY, async (chapter, ci) => {
    const chUnits = chapter.units.map((idx) => byIdx.get(idx)!);
    const chSentences = chUnits.flatMap((u) => u.sentences);
    const presentSrcs = new Set(chSentences.map((s) => s.src));
    const chTitles = Object.fromEntries(Object.entries(opts.titles).filter(([id]) => presentSrcs.has(id)));
    const chSourceCues = opts.sourceCues ? Object.fromEntries(Object.entries(opts.sourceCues).filter(([id]) => presentSrcs.has(id))) : undefined;
    const chSentenceNums = new Set(chSentences.map((s) => s.n));
    const chCues = opts.cues ? Object.fromEntries(Object.entries(opts.cues).filter(([n]) => chSentenceNums.has(Number(n)))) : undefined;
    const chRawDurS = chUnits.reduce((s, u) => s + u.durationS, 0);
    const chTargetS = chapter.targetS ?? (opts.targetS > 0 ? Math.max(15, Math.round((opts.targetS * chRawDurS) / totalOutlineDurS)) : 0);
    const chLast = opts.last
      ?.map((v) => ({
        ...v,
        lines: v.lines.filter((l) => chSentenceNums.has(l.take.first) && chSentenceNums.has(l.take.last)),
      }))
      .filter((v) => v.lines.length > 0);
    const chapterContext = `Chapter ${ci + 1} of ${chapters.length}: ${JSON.stringify(chapter.title)}${chapter.goal ? ` — Goal: ${chapter.goal}` : ""}\nPlan ONLY the lines from this chapter's sentences. Keep the global sentence numbers exactly as listed below.`;
    const prompt = scriptPrompt({
      sentences: chSentences,
      titles: chTitles,
      brief: opts.brief,
      script: opts.script,
      versions: opts.versions,
      targetS: chTargetS,
      chronology: opts.chronology,
      chapterContext,
      packText: opts.packText,
      examples: opts.examples,
      ...(chSourceCues && Object.keys(chSourceCues).length ? { sourceCues: chSourceCues } : {}),
      ...(chCues && Object.keys(chCues).length ? { cues: chCues } : {}),
      ...(opts.notes?.length && chLast?.length ? { notes: opts.notes, last: chLast } : opts.notes?.length ? { notes: opts.notes } : {}),
    });
    const raw = await runChapter(prompt.system, prompt.user);
    return { chapter, raw };
  });

  return stitchChapterScripts(chapterResults, opts.versions);
}

/** A paragraph or recording boundary may have replaced a space, including between two sentences without spaces. */
export function matchesNarration(script: string, sentences: Sentence[]): boolean {
  const clean = (s: string) => s.normalize().trim().replace(/\s+/gu, " ");
  const text = clean(script);
  let offset = 0;
  for (const sentence of sentences) {
    const line = clean(sentence.text);
    if (!line || !text.startsWith(line, offset)) return false;
    offset += line.length;
    if (text[offset] === " ") offset++;
  }
  return offset > 0 && offset === text.length;
}

export async function scriptStep({ edit, job, signal }: StepContext): Promise<void> {
  const analysis = readStep(edit.id, "analysis");
  if (!analysis) throw new Error("Analyze the footage first");
  // When the supplied audio already says the whole script in order, there are no alternate takes to choose.
  const wholeNarration = analysis.narration && !edit.targetS && matchesNarration(edit.script, analysis.sentences);
  if ((wholeNarration || analysis.repeatedNarration) && edit.versions === 1 && !edit.moments && !edit.feedback?.length && analysis.sentences.length) {
    // The approved read is the first cut. Keep each occurrence, even if a refrain uses the same library audio.
    const lines: Line[] = [];
    for (const [i, s] of analysis.sentences.entries()) {
      const prior = analysis.sentences[i - 1];
      const last = lines.at(-1);
      if (last && prior?.src === s.src && s.w0 > prior.w1) {
        last.takes[0]!.last = s.n;
        last.text += (s.joined ? "" : " ") + s.text;
      } else {
        lines.push({ id: `L${s.n}`, text: s.text, takes: [{ first: s.n, last: s.n, score: 1 }] });
      }
    }
    const plan = { name: "v1", title: "Version 1", lines: lines.map(l => ({ line: l.id, take: l.takes[0]! })) };
    await saveStep(edit.id, "first", { plans: [{ name: plan.name, lines: plan.lines }] });
    await saveStep(edit.id, "plan", { lines, plans: [plan], notes: [], heard: heardOf(analysis.sentences), ...(wholeNarration ? { wholeNarration: true } : {}) });
    return;
  }
  const route = aiFor(whoFor(job.actor!), "editor", "Editor script");
  if (route.off) throw new NeedsKey(route.off);
  // not cut around speech: asked for, or nobody speaks in the footage. The AI plans shots from the brief (plan.ts)
  if (isPlanned(edit, analysis.sentences)) return planStep({ edit, job, variant: "", signal }, analysis.sentences);
  // the workspace it is for: what the brand, product or game is, and its context files (lib/workshop/context.ts)
  const workspace = await workspaceSetup(edit, CONTEXT_MAX);
  // short videos from a long recording: the AI finds the parts that stand alone, and each is a version of one line (moments.ts)
  if (edit.moments) {
    const momentsInput = {
      sentences: analysis.sentences,
      titles: titlesOf(edit, analysis.sentences),
      brief: edit.brief,
      count: edit.moments,
      targetS: edit.targetS,
      styleText: [workspace, await styleBlock(edit.style)].filter(Boolean).join("\n\n"),
      ...(edit.feedback?.length ? { notes: notesPrompt(edit.feedback) } : {}),
    };
    let found: RawMoment[];
    try {
      found = await findMomentsChunked(momentsInput, (system, user) => completeWithFallback(system, user, signal, parseMoments, route));
    } catch (e) {
      const away = macAway(e);
      if (away) throw new NeedsKey(away.message);
      throw e;
    }
    const made = momentMap(found, analysis.sentences, edit.moments, edit.targetS);
    if (!made.plans.length) throw new Error(`No part of the recording stands on its own (${made.notes.slice(0, 3).join("; ") || "none named"})`);
    // found again: m1 is a rank, not a part. A name that now means other sentences lets go of its Review video, so the
    // new cut is filed as a video of its own and never as the next version of another moment's
    const before = readStep(edit.id, "plan");
    const filed = readStep(edit.id, "review");
    if (before && filed) {
      const part = (plans: VersionPlan[], name: string) => plans.find((p) => p.name === name)?.lines.map((l) => `${l.take.first}-${l.take.last}`).join();
      const same = Object.fromEntries(Object.entries(filed).filter(([name]) => part(made.plans, name) !== undefined && part(made.plans, name) === part(before.plans, name)));
      if (Object.keys(same).length !== Object.keys(filed).length) await saveStep(edit.id, "review", same);
    }
    await saveStep(edit.id, "first", { plans: made.plans.map((p) => ({ name: p.name, lines: p.lines })) });
    await saveStep(edit.id, "plan", made);
    return;
  }
  const last = edit.feedback?.length ? lastVersions(readStep(edit.id, "plan"), analysis.sentences, (name) => readDraft(edit.id, name)?.timeline) : null;
  const titles = titlesOf(edit, analysis.sentences);
  const policy = resolveEditPolicy(edit, { totalSourceDurationS: transcriptDurationS(analysis.sentences) });
  const { sourceCues, cues } = deliveryCues(analysis.sentences, policy);
  // an edit made with an editing style: the person's own notes, after the packs' text (styles.ts), then the one skill
  // the style names (api/lib/skills.ts, cut there); no style adds nothing
  const packText = [await videoCut(job.actor!, policy.format), workspace, await packInstructions(job.actor!, "editor.script", null, { ai: route }), await styleBlock(edit.style, edit), edit.style?.skill ? await skillText(ownerOf(edit), [edit.style.skill], null, { ai: route }) : ""].filter(Boolean).join("\n\n");
  const examples = await finishedBlock(edit);

  let raw: RawScript;
  try {
    if (isLongFormTranscript(analysis.sentences)) {
      const visualsBySrc = visualSummariesFor([...new Set(analysis.sentences.map((s) => s.src))]);
      raw = await planLongFormScript(
        {
          sentences: analysis.sentences,
          titles,
          brief: edit.brief,
          script: edit.script,
          versions: edit.versions,
          targetS: edit.targetS,
          chronology: policy.chronology,
          packText,
          examples,
          visualsBySrc,
          ...(Object.keys(sourceCues).length ? { sourceCues } : {}),
          ...(Object.keys(cues).length ? { cues } : {}),
          ...(last && edit.feedback ? { notes: edit.feedback, last: last.last } : {}),
        },
        (system, user) => completeWithFallback(system, user, signal, parseOutline, route),
        (system, user) => completeWithFallback(system, user, signal, parseScript, route),
      );
    } else {
      const { system, user } = scriptPrompt({
        sentences: analysis.sentences,
        titles,
        brief: edit.brief,
        script: edit.script,
        versions: edit.versions,
        targetS: edit.targetS,
        chronology: policy.chronology,
        ...(Object.keys(sourceCues).length ? { sourceCues } : {}),
        ...(Object.keys(cues).length ? { cues } : {}),
        packText,
        examples,
        // a version after the first: the person's notes, and the last version to start from (what they don't speak to stays)
        ...(last && edit.feedback ? { notes: edit.feedback, last: last.last } : {}),
      });
      raw = await completeWithFallback(system, user, signal, parseScript, route);
    }
  } catch (e) {
    const away = macAway(e);
    if (away) throw new NeedsKey(away.message);
    throw e;
  }
  const mapped = takeMap(raw, analysis.sentences, edit.versions, last?.kept ?? []);
  // nothing in what is said makes a video: the edit is planned from the brief instead, never refused
  if (!mapped.lines.length) return planStep({ edit, job, variant: "", signal }, analysis.sentences);
  const { plans, notes } = allocate(mapped.lines, mapped.versions, last?.kept ?? []);
  // the plan as the AI gave it, kept beside the one the person goes on to change: its lines and takes by number, none of its words
  await saveStep(edit.id, "first", { plans: plans.map((p) => ({ name: p.name, lines: p.lines })) });
  await saveStep(edit.id, "plan", { lines: mapped.lines, plans, notes: [...mapped.notes, ...notes], heard: heardOf(analysis.sentences) });
  // an edit nobody named is named after the first line of its first version; read again, as the person may have
  // named it while the AI answered. The line's text is the AI's, so the name is marked as not the person's own
  // (byTool: finished.ts keeps no such name), until they type one
  const opening = mapped.lines.find((l) => l.id === plans[0]?.lines[0]?.line)?.text.trim();
  const now = readEdit(edit.id);
  if (opening && now?.name === UNNAMED) {
    const name = opening.length > NAME_MAX ? `${opening.slice(0, NAME_MAX - 1).trimEnd()}…` : opening;
    await saveEdit({ ...now, name, byTool: [...new Set([...(now.byTool ?? []), "name" as const])] });
  }
}
