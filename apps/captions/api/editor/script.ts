import { createHash } from "node:crypto";
import type { EditFeedback, Line, Sentence, Take, Timeline, VersionPlan } from "../../contracts/editor";
import { aiFor, completeWithFallback } from "../ai-complete";
import { parseJsonObject } from "../lib/instagram/vision";
import { MacClaudeError } from "../lib/mac-claude";
import { libraryDb } from "../library/db";
import { whoFor } from "../library/describe";
import { NeedsKey } from "../library/transcribe";
import { packInstructions } from "../lib/packs";
import { skillText } from "../lib/skills";
import { finishedBlock } from "./finished";
import { readGaze, stretches as gazeStretches } from "./lookaway";
import { momentMap, momentsPrompt, parseMoments, type RawMoment } from "./moments";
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

When scoring takes for a line, strongly prefer clean, confident, stumble-free on-camera takes with direct eye contact over takes read off a phone or notes (marked [looking away]) or visually flawed takes, even if the on-camera take paraphrases slightly. Among equally clean on-camera takes of the same line, prefer a later confident reading over an early warmup or false start. Only score an off-camera / [looking away] take highest when no clean on-camera take covers that line (list it as a lower-scored fallback otherwise, since B-roll only covers occasional look-aways). When a script is given, cover every line of it that has a take in the footage in script order unless the brief asks to cut it; among equally clean on-camera takes, prefer the one closest to the script's wording.

Then plan the versions asked for: each version is an order of line ids that makes a whole video. Versions may use different lines and orders. Follow the user's brief.

Answer with JSON only, in this shape ("text" is optional — omit it when the top take's sentence(s) need no trimming):
{"lines":[{"id":"L1","takes":[{"first":3,"last":4,"score":0.9}]},{"id":"L2","text":"only when trimming a false start or partial sentence","takes":[{"first":5,"last":5,"score":0.9}]}],"versions":[{"name":"a short name","lines":["L1","L2"]}]}`;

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
}

/** A revise's ask, as the shot-list revise says it (plan.ts revisePrompt): what the notes don't speak to stays. */
const REVISE_ASK =
  'Make the next version from the last one and change what the notes speak to, nothing else: a line the notes don\'t speak to stays as it is (its id, its words, its place in the order, and the take it has, scored highest of that line\'s takes), and a new line, with a new id, takes the place of each one that changes (its words or its take). Unchanged kept lines may also omit "text" (the server carries forward their prior words). A note\'s times (0:26) are times in that version\'s cut, as each line\'s at says. Versions are in the same order as the versions above. When a note asks for a different whole (shorter, another order, another opening, or to follow or restore the script), write all of its lines new.';

const clock = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

export function scriptPrompt(i: ScriptInput): { system: string; user: string } {
  const ids = Object.keys(i.titles);
  const tag = (src: string) => `S${ids.indexOf(src) + 1}`;
  const parts = [`Brief:\n${i.brief.trim() || "(none)"}`];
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
  return { system: i.packText ? `${SYSTEM}\n\n${i.packText}` : SYSTEM, user: parts.join("\n\n") };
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
  // pinned takes are held back from the other versions, so none takes a kept line's voice
  const used = new Map<string, Take[]>();
  for (const v of versions)
    for (const id of v.lines) {
      const t = pin(v, byId.get(id)!);
      if (t) used.set(id, [...(used.get(id) ?? []), t]);
    }
  const notes: string[] = [];
  const plans = versions.map((v) => ({
    name: v.name,
    title: v.title,
    lines: v.lines.map((id) => {
      const line = byId.get(id)!;
      const kept = pin(v, line);
      if (kept) return { line: id, take: line.takes.find((t) => same(t, kept)) ?? kept };
      const good = line.takes.filter((t) => t.score >= USABLE);
      const pool = good.length ? good : line.takes;
      const taken = used.get(id) ?? [];
      let take = pool.find((t) => !taken.some((u) => same(u, t)));
      if (!take) {
        take = pool[0]!;
        notes.push(`${v.title} reuses line ${id}'s take ${take.first}-${take.last}: it has no other`);
      }
      used.set(id, [...taken, take]);
      return { line: id, take };
    }),
  }));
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
export function deliveryCues(sentences: Sentence[]): { sourceCues: Record<string, string>; cues: Record<number, string> } {
  const sourceCues: Record<string, string> = {};
  const perSentence = new Map<number, Set<string>>();
  const add = (n: number, label: string) => {
    let set = perSentence.get(n);
    if (!set) perSentence.set(n, (set = new Set()));
    set.add(label);
  };

  const srcs = [...new Set(sentences.map((s) => s.src))];
  for (const src of srcs) {
    const g = readGaze(src);
    if (!g || !g.fps || !g.samples.length) continue;
    const spans = gazeStretches(g).map(([a, b]): [number, number] => [a / g.fps, b / g.fps]);
    if (!spans.length) continue;
    const totalS = (g.samples.length * g.step) / g.fps;
    const awayS = spans.reduce((sum, [a, b]) => sum + Math.max(0, b - a), 0);
    if (totalS > 0 && awayS / totalS >= 0.5) {
      sourceCues[src] = `looking away ~${Math.round((awayS / totalS) * 100)}% (reading off-camera)`;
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

export async function scriptStep({ edit, job, signal }: StepContext): Promise<void> {
  const analysis = readStep(edit.id, "analysis");
  if (!analysis) throw new Error("Analyze the footage first");
  const route = aiFor(whoFor(job.actor!), "editor", "Editor script");
  if (route.off) throw new NeedsKey(route.off);
  // not cut around speech: asked for, or nobody speaks in the footage. The AI plans shots from the brief (plan.ts)
  if (isPlanned(edit, analysis.sentences)) return planStep({ edit, job, variant: "", signal }, analysis.sentences);
  // the workspace it is for: what the brand, product or game is, and its context files (lib/workshop/context.ts)
  const workspace = await workspaceSetup(edit, CONTEXT_MAX);
  // short videos from a long recording: the AI finds the parts that stand alone, and each is a version of one line (moments.ts)
  if (edit.moments) {
    const asked = momentsPrompt({ sentences: analysis.sentences, titles: titlesOf(edit, analysis.sentences), brief: edit.brief, count: edit.moments, targetS: edit.targetS, styleText: [workspace, await styleBlock(edit.style)].filter(Boolean).join("\n\n"), ...(edit.feedback?.length ? { notes: notesPrompt(edit.feedback) } : {}) });
    let found: RawMoment[];
    try {
      // ponytail: the whole transcript in one request (measured: 31.5 minutes of talk, 467 sentences, is a request of 16,600 tokens,
      // so an hour is about 32,000); a model whose context is shorter refuses in words (ai-complete.ts). Windows when recordings outgrow people's AIs
      found = await completeWithFallback(asked.system, asked.user, signal, parseMoments, route);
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
  const { sourceCues, cues } = deliveryCues(analysis.sentences);
  const { system, user } = scriptPrompt({
    sentences: analysis.sentences,
    titles: titlesOf(edit, analysis.sentences),
    brief: edit.brief,
    script: edit.script,
    versions: edit.versions,
    targetS: edit.targetS,
    ...(Object.keys(sourceCues).length ? { sourceCues } : {}),
    ...(Object.keys(cues).length ? { cues } : {}),
    // an edit made with an editing style: the person's own notes, after the packs' text (styles.ts), then the one skill
    // the style names (api/lib/skills.ts, cut there); no style adds nothing
    packText: [workspace, await packInstructions(job.actor!, "editor.script", null, { ai: route }), await styleBlock(edit.style, edit), edit.style?.skill ? await skillText(ownerOf(edit), [edit.style.skill], null, { ai: route }) : ""].filter(Boolean).join("\n\n"),
    examples: await finishedBlock(edit),
    // a version after the first: the person's notes, and the last version to start from (what they don't speak to stays)
    ...(last && edit.feedback ? { notes: edit.feedback, last: last.last } : {}),
  });
  let raw: RawScript;
  try {
    raw = await completeWithFallback(system, user, signal, parseScript, route);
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
