import type { Item, Timeline, TimelineSource } from "../../contracts/editor";
import type { EditPolicy } from "../../contracts/editor-policy";
import { aiFor, completeWithFallback } from "../ai-complete";
import { parseJsonObject } from "../lib/instagram/vision";
import { libraryDb } from "../library/db";
import { whoFor } from "../library/describe";
import type { TimedWord } from "../library/transcribe";
import {
  BROLL_NOTE,
  awayPlan,
  baseWindows,
  clearBroll,
  coverWindows,
  coverZoom,
  freeMoment,
  lineAt,
  pruneUnusedSources,
  roomOf,
  secs,
  snapAway,
  uniqueClips,
  type BrollMatchOpts,
  type BrollResult,
  type ClipQuality,
  type Window,
} from "./broll";
import { subtract } from "./lookaway";
import { noteLines, workspaceSetup } from "./plan";
import { animationOf, type EditMeta } from "./store";
import { styleBlock } from "./styles";

/**
 * AI-directed B-roll selection (broll.ts). Supports two director modes driven by EditPolicy:
 * - Windowed mode (`talking_head_cadence` / `full_cover`): picks the best clip per pre-computed cutaway window, or
 *   `null` to stay on the speaker when nothing genuinely matches or when the line is negated / describing a problem.
 * - Sparse mode (`ai_sparse`): inspects what is already visible on V1 (titles, visual descriptions, stretches) alongside
 *   spoken beats and picks ONLY high-value illustrative `startS`..`endS` ranges (or `[]`) so visual jokes, reveals, and
 *   demos on primary footage are never covered.
 */

const LABEL = "Editor B-roll";
/** Top ranked clips collected per window before deduplicating. */
const PER_WINDOW = 8;

export interface BrollWindow extends Window {
  /** 1-based window index for the prompt and JSON picks. */
  index: number;
  /** Words spoken under this exact window. */
  said: string;
  /** Full script line active at this window. */
  line: string;
  /** True when this window covers an off-camera look-away. */
  away: boolean;
}

export interface ClipCard {
  id: string;
  title: string;
  w: number;
  h: number;
  durS: number;
  tags: string;
  description: string;
  stretches: string[];
  clean: boolean;
}

export interface V1ShotContext {
  /** Timeline start in seconds. */
  fromS: number;
  /** Timeline end in seconds. */
  toS: number;
  /** Source version ID on V1. */
  src: string;
  /** Display title of the V1 source clip. */
  name: string;
  /** Library description of the V1 clip (if indexed). */
  description: string;
  /** Visual stretch descriptions overlapping this V1 item's source span. */
  stretches: string[];
}

export interface BrollPick {
  w: number;
  clip: string | null;
  atS?: number;
  why?: string;
}

export interface SparseBrollPick {
  /** Timeline start in seconds. */
  startS: number;
  /** Timeline end in seconds. */
  endS: number;
  /** Resolved candidate clip version ID. */
  clip: string;
  /** Optional start second inside the candidate clip. */
  atS?: number;
  /** Optional short rationale. */
  why?: string;
}

export interface DirectBrollPromptInput {
  tl: Pick<Timeline, "width" | "height" | "fps">;
  cover: boolean;
  hasAnimation: boolean;
  brief: string;
  script: string;
  workspace?: string;
  style?: string;
  notes: EditMeta["feedback"];
  windows: BrollWindow[];
  clips: ClipCard[];
  /** Clips the edit can use in all, when more than the candidates listed. */
  inAll?: number;
  /** Per-window short list of candidate tags (e.g. ["C1", "C4"]) from lexical/vector ranking. */
  hints: Map<number, string[]>;
  /** Resolved edit policy controlling B-roll strategy and format awareness. */
  policy?: EditPolicy;
  /** Visual descriptions of what is currently on V1 so visual reveals/jokes are never covered. */
  v1Shots?: V1ShotContext[];
  /** Total timeline duration in seconds (used in ai_sparse mode). */
  timelineDurS?: number;
  /** Timeline spoken beats / markers (used in ai_sparse mode). */
  timelineBeats?: { atS: number; endS?: number; text: string }[];
}

export const BROLL_DIRECTOR_SYSTEM = `You are the B-roll director for a video edit. You receive the video's brief, script, workspace context, editing style, any user feedback notes, a numbered list of cutaway windows (W1..WN) with what is spoken under each window, and a numbered list of candidate B-roll clips (C1..CM) with their titles, orientation, duration, descriptions, tags, and clean stretches (with motion/action energy a1=still .. a5=high motion when measured).

For each window W#, pick the single best clip C# (and optional start second "atS" if a specific moment inside a multi-stretch clip fits best), OR return "clip": null to stay on the speaker.

Rules:
1. Understand negation, contrast, and problem vs. solution. Read the full line, never match keywords blindly. If the speaker says "rolling, twisting, and pushing up just don't happen", NEVER show a clip of rolling or pushups — that contradicts what they are saying. Only show an action when the speaker is describing it actually happening or introducing the solution.
2. Prefer "clip": null over a bad, unrelated, contradictory, or wrong-subject clip. In talking-head videos you do NOT need to fill every window — leaving a beat on the speaker (or open for animated cards when an animation style is attached) is far better than forcing weak filler. Exception: in voiceover cover mode (no speaker on camera), every window needs a clip so no frame is black.
3. For windows marked [look-away], the speaker's eyes leave the camera. Cover them with a fitting or neutral mood clip when one exists, but NEVER use a clip that contradicts what is being said — if every candidate contradicts the line, return null.
4. Match exact subject, age group, setting, and tone. Reject tutorial graphics/GIFs, wrong subject/age group, or off-topic scenes.
5. Respect orientation: strongly prefer clips whose orientation matches the timeline (portrait for vertical, landscape for horizontal). Only pick a mismatched orientation if it is a clear visual match whose subject survives center-cropping without losing key detail.
6. Edit for visual rhythm and momentum: open strong on [hook] windows (clear, active motion), match clip motion energy (a1..a5) to the spoken beat (energetic/list beats → higher action, emotional/core holds → calmer steady shots).
7. Obey every user feedback note word for word — they override defaults.

Answer with JSON only:
{"picks": [{"w": 1, "clip": "C4", "atS": 1.5, "why": "short reason"}, {"w": 2, "clip": null, "why": "problem line, no matching footage"}]}`;

export const BROLL_SPARSE_SYSTEM = `You are the B-roll director for an edit whose primary V1 footage already carries the story (for example long-form YouTube, documentary, narrative vlog, or visual storytelling). You receive the video's brief, script, workspace context, editing style, any user feedback notes, a list of what is ALREADY visible on primary track V1 (timestamps, clip titles, descriptions, and visual stretches), the spoken beats/markers across the timeline, and a numbered list of candidate B-roll clips (C1..CM).

Your job is SPARSE, high-value illustrative placement ONLY. Choose specific non-overlapping timeline ranges ("startS" to "endS" in seconds) where a cutaway clip C# genuinely illustrates, proves, or clarifies something the V1 picture does not already show.

Rules:
1. Default to leaving V1 uncovered. Returning {"picks": []} is completely valid and encouraged when V1 is already visually strong or when no candidate clip genuinely elevates the moment. NEVER carpet-bomb or force cutaways on a fixed cadence.
2. NEVER cover visual jokes, physical gags, reveals, demonstrations, expressive reactions, or key action happening on V1. Read the "Primary footage on V1" list carefully before placing any cutaway over that time range.
3. Understand negation, contrast, and problem vs. solution. Never place a clip that contradicts what is being said.
4. Match exact subject, setting, tone, and orientation (prefer clips matching the timeline orientation). Never overlap picks.
5. Keep each sparse cutaway purposeful (typically 1.5–5.0s unless the brief/style calls for a longer illustrative hold) and obey every user feedback note word for word.

Answer with JSON only:
{"picks": [{"startS": 12.5, "endS": 15.5, "clip": "C4", "atS": 1.0, "why": "illustrates the workshop mentioned while speaker explains"}]}`;

const orientationOf = (w: number, h: number) => (w > h * 1.08 ? "landscape" : h > w * 1.08 ? "portrait" : "square");

/** Loads visual descriptions and overlapping stretch summaries for every shot currently on V1 so B-roll never covers visual jokes or reveals. */
export function loadV1ShotContext(tl: Timeline): V1ShotContext[] {
  const items = [...(tl.tracks?.V1?.items ?? [])].sort((a, b) => a.rec - b.rec);
  if (!items.length || tl.fps <= 0) return [];
  const ids = [...new Set(items.map((i) => i.src))];
  const meta = new Map<string, string>();
  const stretchesById = new Map<string, { a: number; b: number; text: string }[]>();

  try {
    const d = libraryDb();
    const ph = ids.map(() => "?").join(",");
    const descRows = d
      .prepare(`SELECT v.id, s.description FROM asset_versions v LEFT JOIN search_assets s ON s.asset_id = v.asset_id WHERE v.id IN (${ph})`)
      .all(...ids) as { id: string; description: string | null }[];
    for (const r of descRows) {
      if (r.description?.trim()) meta.set(r.id, r.description.trim());
    }
    const stretchRows = d
      .prepare(`SELECT version_id, seg, a, b, text, action FROM stretches WHERE version_id IN (${ph}) ORDER BY version_id, seg, source = 'user' DESC`)
      .all(...ids) as { version_id: string; seg: number; a: number; b: number; text: string; action: number | null }[];
    let lastKey = "";
    for (const r of stretchRows) {
      const k = `${r.version_id}:${r.seg}`;
      if (k === lastKey) continue;
      lastKey = k;
      const text = (r.text ?? "").replace(/\s+/g, " ").trim();
      if (!text || /^junk\b/i.test(text) || r.action === 0) continue;
      const list = stretchesById.get(r.version_id) ?? [];
      list.push({ a: r.a, b: r.b, text });
      stretchesById.set(r.version_id, list);
    }
  } catch {
    // Graceful fallback if library DB is unavailable in isolated unit tests
  }

  return items.map((item) => {
    const src = tl.sources[item.src];
    const fromS = item.rec / tl.fps;
    const toS = (item.rec + item.len) / tl.fps;
    const srcFps = src?.fps && src.fps > 0 ? src.fps : tl.fps;
    const srcStartS = item.in / srcFps;
    const srcEndS = srcStartS + item.len / tl.fps;
    const overlapping = (stretchesById.get(item.src) ?? [])
      .filter((s) => s.b > srcStartS && s.a < srcEndS)
      .slice(0, 3)
      .map((s) => s.text.slice(0, 80));
    return {
      fromS,
      toS,
      src: item.src,
      name: src?.name ?? item.src,
      description: (meta.get(item.src) ?? "").slice(0, 180),
      stretches: overlapping,
    };
  });
}

function formatV1ShotLines(shots: V1ShotContext[]): string {
  return shots
    .map((s, idx) => {
      const desc = s.description ? ` — ${s.description}` : "";
      const vis = s.stretches.length ? ` | on screen: ${s.stretches.join("; ")}` : "";
      return `V1#${idx + 1} (${s.fromS.toFixed(1)}-${s.toS.toFixed(1)}s) ${JSON.stringify(s.name)}${desc}${vis}`;
    })
    .join("\n");
}

function formatClipLines(clips: ClipCard[], tlOrient: string): string {
  return clips
    .map((c, idx) => {
      const orient = orientationOf(c.w, c.h);
      const mismatch = orient !== tlOrient && orient !== "square" && tlOrient !== "square" ? ", orientation mismatch" : "";
      const flawTag = c.clean ? "" : ", flawed/low-quality";
      const desc = [c.description, c.tags ? `tags: ${c.tags}` : ""].filter(Boolean).join(" · ").slice(0, 220);
      const st = c.stretches.length ? ` | moments: ${c.stretches.join("; ")}` : "";
      return `C${idx + 1} [${orient}, ${c.durS.toFixed(1)}s${mismatch}${flawTag}] ${JSON.stringify(c.title)}${desc ? ` — ${desc}` : ""}${st}`;
    })
    .join("\n");
}

/** Builds the system + user prompts for the B-roll director (windowed talking-head/cover mode or sparse ai_sparse mode). */
export function brollDirectorPrompt(i: DirectBrollPromptInput): { system: string; user: string } {
  const tlOrient = orientationOf(i.tl.width, i.tl.height);
  const sparse = !i.cover && i.policy?.brollPolicy === "ai_sparse";
  const formatTag = i.policy ? ` · edit format: ${i.policy.format}` : "";
  const animLine = i.hasAnimation
    ? i.cover
      ? "\nAnimation style attached: yes — animated cards/overlays will layer over this voiceover cut, so pick clean, non-clashing visual beds when the brief leans heavily animated."
      : "\nAnimation style attached: yes — animated cards will be layered over uncovered beats (great for problem lists, stats, or abstract lines with no literal B-roll)."
    : "";

  const modeLine = sparse
    ? `sparse illustrative B-roll (timeline length ${(i.timelineDurS ?? 0).toFixed(1)}s — pick ONLY high-value startS..endS cutaways that illustrate something V1 does not already show; returning [] is encouraged)`
    : i.cover
      ? "voiceover cover (no speaker on camera — every window MUST have a clip)"
      : "talking-head cutaways (return clip: null whenever no candidate genuinely fits)";

  const parts: string[] = [`Format: ${i.tl.width}x${i.tl.height} (${tlOrient})${formatTag}. Mode: ${modeLine}.${animLine}`];
  if (i.brief.trim()) parts.push(`Brief:\n${i.brief.trim().slice(0, 2000)}`);
  if (i.workspace?.trim()) parts.push(`Workspace context:\n${i.workspace.trim()}`);
  if (i.style?.trim()) parts.push(i.style.trim());
  if (i.script.trim()) parts.push(`Script:\n${i.script.trim().slice(0, 3000)}`);
  if (i.notes?.length) parts.push(`User feedback notes (oldest first — follow the newest word for word):\n${noteLines(i.notes).join("\n")}`);

  if (i.v1Shots?.length) {
    parts.push(`Primary footage on V1 (do NOT cover visual jokes, reveals, demos, or key on-screen action):\n${formatV1ShotLines(i.v1Shots)}`);
  }

  if (sparse) {
    const beats = i.timelineBeats?.length
      ? i.timelineBeats
      : i.windows.map((w) => ({
          atS: w.rec / i.tl.fps,
          endS: (w.rec + w.len) / i.tl.fps,
          text: w.said || w.line,
        }));
    if (beats.length) {
      const beatLines = beats.map((b) => {
        const span = b.endS !== undefined ? `${b.atS.toFixed(1)}-${b.endS.toFixed(1)}s` : `${b.atS.toFixed(1)}s`;
        return `[${span}] ${JSON.stringify(b.text.slice(0, 220))}`;
      });
      parts.push(`Timeline spoken beats (${beats.length}):\n${beatLines.join("\n")}`);
    }
    parts.push(`Candidate clips (${i.clips.length}${(i.inAll ?? 0) > i.clips.length ? ` of the ${i.inAll} this edit can use: the closest to what is said` : ""}):\n${formatClipLines(i.clips, tlOrient)}`);
    return { system: BROLL_SPARSE_SYSTEM, user: parts.join("\n\n") };
  }

  const winLines = i.windows.map((w) => {
    const aNum = w.rec / i.tl.fps;
    const durNum = w.len / i.tl.fps;
    const a = aNum.toFixed(1);
    const b = ((w.rec + w.len) / i.tl.fps).toFixed(1);
    const flags = [aNum < 5 ? "hook" : "", w.away ? "look-away" : ""].filter(Boolean).join(", ");
    const hintTags = i.hints.get(w.index) ?? [];
    const lineExtra = w.line && w.line !== w.said ? ` | line: ${JSON.stringify(w.line.slice(0, 220))}` : "";
    const hintExtra = hintTags.length ? ` | hints: ${hintTags.join(", ")}` : "";
    return `W${w.index} (${a}-${b}s, ${durNum.toFixed(1)}s${flags ? `, ${flags}` : ""}): says ${JSON.stringify((w.said || w.line).slice(0, 220))}${lineExtra}${hintExtra}`;
  });
  parts.push(`Windows (${i.windows.length}):\n${winLines.join("\n")}`);
  parts.push(`Candidate clips (${i.clips.length}${(i.inAll ?? 0) > i.clips.length ? ` of the ${i.inAll} this edit can use: the closest to what is said` : ""}):\n${formatClipLines(i.clips, tlOrient)}`);

  return { system: BROLL_DIRECTOR_SYSTEM, user: parts.join("\n\n") };
}

/** Parses the director's JSON response into validated picks keyed by 1-based window index. */
export function parseBrollPicks(text: string, windowCount: number, clipByTag: ReadonlyMap<string, string>): Map<number, BrollPick> {
  const o = parseJsonObject(text);
  const list = Array.isArray(o.picks) ? (o.picks as Record<string, unknown>[]) : [];
  const out = new Map<number, BrollPick>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rawW = typeof item.w === "string" ? Number(item.w.replace(/^W/i, "")) : Number(item.w);
    const w = Math.round(rawW);
    if (!(w >= 1 && w <= windowCount) || out.has(w)) continue;
    const rawClip = item.clip;
    let clip: string | null = null;
    if (typeof rawClip === "string" && rawClip.trim() && !/^(null|none)$/i.test(rawClip.trim())) {
      const key = rawClip.trim().toUpperCase();
      const resolved = clipByTag.get(key) ?? clipByTag.get(`C${key}`);
      if (resolved) clip = resolved;
    }
    const atS = typeof item.atS === "number" && Number.isFinite(item.atS) && item.atS >= 0 ? item.atS : undefined;
    const why = typeof item.why === "string" ? item.why.replace(/\s+/g, " ").trim().slice(0, 140) : undefined;
    out.set(w, { w, clip, ...(atS !== undefined ? { atS } : {}), ...(why ? { why } : {}) });
  }
  return out;
}

/** Parses sparse ai_sparse JSON picks into validated, non-overlapping chronological timeline ranges. */
export function parseSparseBrollPicks(
  text: string,
  maxS: number,
  clipByTag: ReadonlyMap<string, string>,
  minDurS = 0.5,
): SparseBrollPick[] {
  const o = parseJsonObject(text);
  const list = Array.isArray(o.picks) ? (o.picks as Record<string, unknown>[]) : [];
  const parsed: SparseBrollPick[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rawStart = Number(item.startS);
    const rawEnd = Number(item.endS);
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;
    const startS = Math.max(0, Math.min(maxS, rawStart));
    const endS = Math.max(0, Math.min(maxS, rawEnd));
    if (endS - startS < minDurS) continue;
    const rawClip = item.clip;
    if (typeof rawClip !== "string" || !rawClip.trim() || /^(null|none)$/i.test(rawClip.trim())) continue;
    const key = rawClip.trim().toUpperCase();
    const clip = clipByTag.get(key) ?? clipByTag.get(`C${key}`);
    if (!clip) continue;
    const atS = typeof item.atS === "number" && Number.isFinite(item.atS) && item.atS >= 0 ? item.atS : undefined;
    const why = typeof item.why === "string" ? item.why.replace(/\s+/g, " ").trim().slice(0, 140) : undefined;
    parsed.push({ startS, endS, clip, ...(atS !== undefined ? { atS } : {}), ...(why ? { why } : {}) });
  }
  parsed.sort((a, b) => a.startS - b.startS || a.endS - b.endS);
  const out: SparseBrollPick[] = [];
  for (const pick of parsed) {
    const prev = out.at(-1);
    if (prev && pick.startS < prev.endS) continue;
    out.push(pick);
  }
  return out;
}

/** Collects all candidate cutaway windows in timeline order (regular + look-away spans, or speech-synced cover windows). */
export function collectWindows(
  tl: Timeline,
  aways: [number, number][],
  cover: boolean,
  said: (rec: number, len: number) => string,
  spoken?: Record<string, TimedWord[]>,
  policy?: Pick<EditPolicy, "brollPolicy" | "brollCadence" | "lookawayCover" | "qaRules"> | null,
): { windows: BrollWindow[]; keptAways: [number, number][] } {
  if (!cover && policy?.brollPolicy === "none") {
    return { windows: [], keptAways: [] };
  }
  if (cover || policy?.brollPolicy === "full_cover") {
    const wins = coverWindows(tl, spoken, policy).map((w, i): BrollWindow => ({
      index: i + 1,
      rec: w.rec,
      len: w.len,
      said: said(w.rec, w.len) || w.text,
      line: w.text || lineAt(tl, w.rec),
      away: false,
    }));
    return { windows: wins, keptAways: [] };
  }
  const effAways = policy?.lookawayCover === false ? [] : aways;
  const base = baseWindows(tl, effAways, policy).map((w) => ({ ...w, away: false }));
  const extra: (Window & { away: boolean })[] = [];
  let keptAways: [number, number][] = [];
  if (effAways.length) {
    const { end, cta, need, kept, cuts } = awayPlan(tl, effAways, policy);
    keptAways = kept;
    const occ: [number, number][] = base.map((w) => [w.rec, w.rec + w.len]);
    for (const [a0, b0] of subtract(need, occ)) {
      const wins = snapAway(tl, occ, cuts, cta, end, a0, b0, policy);
      for (const w of wins) {
        extra.push({ ...w, away: true });
        occ.push([w.rec, w.rec + w.len]);
      }
    }
  }
  const all = [...base, ...extra].sort((a, b) => a.rec - b.rec);
  const windows = all.map((w, i): BrollWindow => {
    const line = lineAt(tl, w.rec);
    return { index: i + 1, rec: w.rec, len: w.len, said: said(w.rec, w.len) || line, line, away: w.away };
  });
  return { windows, keptAways };
}

/** Loads search text + clean stretch summaries (including motion energy a1..a5) for the shortlisted candidate clips from SQLite. */
export function loadClipCards(clips: TimelineSource[], quality?: ReadonlyMap<string, ClipQuality>): ClipCard[] {
  if (!clips.length) return [];
  const d = libraryDb();
  const ids = clips.map((c) => c.versionId);
  const ph = ids.map(() => "?").join(",");
  const meta = new Map<string, { tags: string; description: string }>();
  // FTS5 leaves asset_id unindexed. Filter it once, then join only the matches
  // to the requested versions. Cards without a match get empty text below.
  const rows = d
    .prepare(`WITH wanted AS MATERIALIZED (
      SELECT id, asset_id FROM asset_versions WHERE id IN (${ph})
    ), matched AS MATERIALIZED (
      SELECT asset_id, tags, description FROM search_assets WHERE asset_id IN (SELECT asset_id FROM wanted)
    )
    SELECT v.id, s.tags, s.description FROM wanted v JOIN matched s ON s.asset_id = v.asset_id`)
    .all(...ids) as { id: string; tags: string | null; description: string | null }[];
  for (const r of rows) meta.set(r.id, { tags: (r.tags ?? "").trim(), description: (r.description ?? "").trim() });

  const stretchRows = d
    .prepare(`SELECT version_id, seg, a, b, text, action, quality, flaws FROM stretches WHERE version_id IN (${ph}) ORDER BY version_id, seg, source = 'user' DESC`)
    .all(...ids) as { version_id: string; seg: number; a: number; b: number; text: string; action: number | null; quality: number | null; flaws: string | null }[];
  const stretchesById = new Map<string, string[]>();
  let lastKey = "";
  for (const r of stretchRows) {
    const k = `${r.version_id}:${r.seg}`;
    if (k === lastKey) continue;
    lastKey = k;
    const text = (r.text ?? "").replace(/\s+/g, " ").trim();
    if (!text || /^junk\b/i.test(text) || r.action === 0) continue;
    const list = stretchesById.get(r.version_id) ?? [];
    if (list.length >= 4) continue;
    const act = r.action !== null && r.action > 0 ? ` [a${r.action}]` : "";
    list.push(`${r.a.toFixed(0)}-${r.b.toFixed(0)}s${act}: ${text.slice(0, 70)}`);
    stretchesById.set(r.version_id, list);
  }

  return clips.map((c) => {
    const m = meta.get(c.versionId);
    const q = quality?.get(c.versionId);
    return {
      id: c.versionId,
      title: c.name,
      w: c.w,
      h: c.h,
      durS: c.fps > 0 ? c.dur / c.fps : 0,
      tags: m?.tags ?? "",
      description: m?.description ?? "",
      stretches: stretchesById.get(c.versionId) ?? [],
      clean: q ? q.clean : true,
    };
  });
}

/** Shortlists the unique candidate clips closest to each window + topic (as many as the windows ask for), preferring clean and orientation-matched clips. */
function shortlistClips(
  tl: Timeline,
  pool: TimelineSource[],
  windows: BrollWindow[],
  rank: (text: string) => string[],
  topic?: string,
  quality?: ReadonlyMap<string, ClipQuality>,
  extraQueries: string[] = [],
): { chosen: TimelineSource[]; hints: Map<number, string[]>; inAll: number } {
  const { clips, byId } = uniqueClips(pool);
  const isClean = (id: string) => quality?.get(id)?.clean ?? true;
  const sameSide = (s: TimelineSource) => (tl.width >= tl.height) === (s.w >= s.h);
  const pickedIds: string[] = [];
  const seen = new Set<string>();
  const add = (id: string) => {
    if (seen.has(id) || !byId.has(id)) return false;
    seen.add(id);
    pickedIds.push(id);
    return true;
  };

  const rawHints = new Map<number, string[]>();
  for (const w of windows) {
    const ranked = rank(w.said || w.line).filter((id) => byId.has(id));
    const clean = ranked.filter(isClean);
    const top = (clean.length ? clean : ranked).slice(0, PER_WINDOW);
    rawHints.set(w.index, top.slice(0, 4));
    for (const id of top) add(id);
  }
  for (const q of extraQueries) {
    if (!q.trim()) continue;
    const ranked = rank(q).filter((id) => byId.has(id));
    const clean = ranked.filter(isClean);
    for (const id of (clean.length ? clean : ranked).slice(0, 6)) add(id);
  }
  if (topic) {
    const topicHits = rank(topic).filter((id) => byId.has(id) && isClean(id));
    for (const id of topicHits.slice(0, 14)) add(id);
  }
  // Fill remaining slots up to a modest floor with clean, orientation-matched clips so the director sees general mood options too
  if (pickedIds.length < Math.min(24, clips.length)) {
    const rest = clips
      .filter((c) => !seen.has(c.versionId))
      .sort((a, b) => Number(isClean(b.versionId)) - Number(isClean(a.versionId)) || Number(sameSide(b)) - Number(sameSide(a)));
    for (const c of rest) {
      if (pickedIds.length >= 24) break;
      add(c.versionId);
    }
  }

  const chosen = pickedIds.map((id) => byId.get(id)!);
  const tagById = new Map(chosen.map((c, i) => [c.versionId, `C${i + 1}`]));
  const hints = new Map<number, string[]>();
  for (const [wIdx, ids] of rawHints) {
    const tags = ids.map((id) => tagById.get(id)).filter((t): t is string => !!t);
    if (tags.length) hints.set(wIdx, tags);
  }
  return { chosen, hints, inAll: clips.length };
}

/** Places sparse AI-chosen cutaways onto a cloned timeline while preserving V1 and drawn `.file` cards. Always returns a BrollResult (never triggers carpet-bombing fallback). */
export function applySparseBrollPicks(
  tl: Timeline,
  pool: TimelineSource[],
  picks: readonly SparseBrollPick[],
  opts: BrollMatchOpts = {},
): BrollResult {
  const { timeline: out } = clearBroll(tl);
  const existingCards = [...(out.tracks.V2?.items ?? [])];
  const { clips, byId } = uniqueClips(pool);
  if (!clips.length) {
    return {
      timeline: out,
      notes: [picks.length ? `${BROLL_NOTE}no clip with picture in the folder` : `${BROLL_NOTE}AI director kept primary footage uncovered (0 sparse cutaways)`],
    };
  }
  const end = Math.max(0, ...out.tracks.V1.items.map((i) => i.rec + i.len));
  const minFrames = Math.max(1, Math.round((opts.policy?.qaRules?.minOverlayS ?? 0.5) * tl.fps));
  const occupied: [number, number][] = existingCards.map((i) => [i.rec, i.rec + i.len]);
  const overlaps = (a: number, b: number) => occupied.some(([x, y]) => a < y && b > x);

  const taken = new Map<string, [number, number][]>();
  const placed: Item[] = [];
  for (const pick of picks) {
    const rec = Math.max(0, Math.min(end, Math.round(pick.startS * tl.fps)));
    const recEnd = Math.max(rec, Math.min(end, Math.round(pick.endS * tl.fps)));
    const len = recEnd - rec;
    if (len < minFrames || overlaps(rec, recEnd)) continue;
    const src = byId.get(pick.clip);
    if (!src) continue;
    const frames = Math.round((len * src.fps) / tl.fps);
    const start = freeMoment(taken.get(src.versionId) ?? [], frames, src, pick.atS, opts.quality?.get(src.versionId));
    if (start === null) continue;
    taken.set(src.versionId, [...(taken.get(src.versionId) ?? []), [start, start + frames]]);
    occupied.push([rec, recEnd]);
    out.sources[src.versionId] = src;
    placed.push({ src: src.versionId, in: start, len, rec, ...coverZoom(src, tl) });
  }

  out.tracks.V2.items = [...existingCards, ...placed].sort((a, b) => a.rec - b.rec);
  pruneUnusedSources(out);
  const note =
    placed.length > 0
      ? `${BROLL_NOTE}AI director placed ${placed.length} sparse ${placed.length === 1 ? "cutaway" : "cutaways"}`
      : `${BROLL_NOTE}AI director kept primary footage uncovered (0 sparse cutaways)`;
  return { timeline: out, notes: [note] };
}

/** Places AI-directed picks onto a cloned timeline, preserving V1 and respecting clean stretches, free moments, and coverZoom. Returns null in cover mode if a gap remains so brollStep can fall back to placeCover with its full ranker and spoken words. */
export function applyBrollPicks(
  tl: Timeline,
  pool: TimelineSource[],
  windows: BrollWindow[],
  picks: ReadonlyMap<number, BrollPick>,
  keptAways: [number, number][],
  cover: boolean,
  opts: BrollMatchOpts = {},
): BrollResult | null {
  const { timeline: out } = clearBroll(tl);
  const existingCards = [...(out.tracks.V2?.items ?? [])];
  const { clips, byId } = uniqueClips(pool);
  if (!clips.length) {
    return { timeline: out, notes: [`${BROLL_NOTE}no clip with picture in the folder`] };
  }
  const taken = new Map<string, [number, number][]>();
  const placed: Item[] = [];
  let keptOnSpeaker = 0;
  let reused = 0;

  const placeClip = (src: TimelineSource, w: BrollWindow, start: number, len = w.len) => {
    const frames = Math.round((len * src.fps) / tl.fps);
    taken.set(src.versionId, [...(taken.get(src.versionId) ?? []), [start, start + frames]]);
    out.sources[src.versionId] = src;
    placed.push({ src: src.versionId, in: start, len, rec: w.rec, ...coverZoom(src, tl) });
  };

  const activeWindows = existingCards.length
    ? windows.filter((w) => !existingCards.some((c) => w.rec < c.rec + c.len && w.rec + w.len > c.rec))
    : windows;

  for (const w of activeWindows) {
    const pick = picks.get(w.index);
    const chosenId = pick?.clip ?? null;
    if (!chosenId) {
      if (!cover) {
        keptOnSpeaker++;
        continue;
      }
    } else {
      const src = byId.get(chosenId);
      if (src) {
        const frames = Math.round((w.len * src.fps) / tl.fps);
        const preferredS = pick?.atS ?? opts.startAt?.(w.said || w.line, src.versionId);
        const start = freeMoment(taken.get(src.versionId) ?? [], frames, src, preferredS, opts.quality?.get(src.versionId));
        if (start !== null) {
          placeClip(src, w, start);
          continue;
        }
      }
      if (!cover) {
        keptOnSpeaker++;
        continue;
      }
    }
    // Voiceover cover mode fallback: guarantee no black frames even if AI returned null or clip had no free moment
    const fallback = clips
      .filter((c) => opts.quality?.get(c.versionId)?.clean ?? true)
      .concat(clips.filter((c) => !(opts.quality?.get(c.versionId)?.clean ?? true)));
    let filled = false;
    for (const src of fallback) {
      const frames = Math.round((w.len * src.fps) / tl.fps);
      const start = freeMoment(taken.get(src.versionId) ?? [], frames, src, undefined, opts.quality?.get(src.versionId));
      if (start !== null) {
        placeClip(src, w, start);
        filled = true;
        break;
      }
    }
    if (!filled) {
      const src = [...fallback].sort((a, b) => Math.min(w.len, roomOf(b, tl.fps)) - Math.min(w.len, roomOf(a, tl.fps)))[0]!;
      const len = Math.max(1, Math.min(w.len, roomOf(src, tl.fps)));
      placeClip(src, w, 0, len);
      reused++;
    }
  }

  // If cover mode left any gap (e.g. a very short clip), return null so brollStep falls back to placeCover with real rank + said
  if (cover && activeWindows.length && (!placed.length || placed.reduce((n, i) => n + i.len, 0) < activeWindows.reduce((n, w) => n + w.len, 0))) {
    return null;
  }

  out.tracks.V2.items = [...existingCards, ...placed].sort((a, b) => a.rec - b.rec);
  pruneUnusedSources(out);
  const notes: string[] = [];
  if (keptAways.length) notes.push(`${BROLL_NOTE}the eyes leave the lens in the hook or the call to action, kept on the face: ${secs(keptAways, out.fps)}`);
  if (!cover && keptOnSpeaker > 0) {
    notes.push(`${BROLL_NOTE}AI director placed ${placed.length} ${placed.length === 1 ? "cutaway" : "cutaways"} and kept ${keptOnSpeaker} ${keptOnSpeaker === 1 ? "beat" : "beats"} on the speaker`);
  }
  if (reused > 0) notes.push(`${BROLL_NOTE}the folder has less footage than this video is long: ${reused} ${reused === 1 ? "shot shows" : "shots show"} a moment again`);
  return { timeline: out, notes };
}

/** Builds timeline spoken beats for sparse mode from markers or V1 clip spans. */
function sparseTimelineBeats(tl: Timeline, said: (rec: number, len: number) => string): { atS: number; endS?: number; text: string }[] {
  const end = Math.max(0, ...tl.tracks.V1.items.map((i) => i.rec + i.len));
  if (end <= 0 || tl.fps <= 0) return [];
  const marks = [...tl.markers].filter((m) => m.rec < end && m.note.trim()).sort((a, b) => a.rec - b.rec);
  if (marks.length) {
    return marks.map((m, idx) => {
      const nextRec = marks[idx + 1]?.rec ?? end;
      const spoken = said(m.rec, Math.max(1, nextRec - m.rec)).trim();
      return {
        atS: m.rec / tl.fps,
        endS: nextRec / tl.fps,
        text: spoken || m.note.trim(),
      };
    });
  }
  const beats: { atS: number; endS?: number; text: string }[] = [];
  for (const item of [...tl.tracks.V1.items].sort((a, b) => a.rec - b.rec)) {
    const text = said(item.rec, item.len).trim();
    if (!text) continue;
    beats.push({ atS: item.rec / tl.fps, endS: (item.rec + item.len) / tl.fps, text });
  }
  return beats;
}

/**
 * Runs AI-directed B-roll selection when the actor has a connected AI route.
 * - For `policy.brollPolicy === "none"`, returns the timeline with non-card B-roll cleared.
 * - For `policy.brollPolicy === "ai_sparse"`, sends V1 visual shot context + spoken beats so the AI places only
 *   sparse illustrative cutaways (or `[]`) without covering visual jokes/reveals.
 * - Returns null when no AI route is configured, there are no windows (in windowed mode), or the AI call fails.
 */
export async function directBroll(args: {
  edit: EditMeta;
  actor: string;
  tl: Timeline;
  pool: TimelineSource[];
  aways: [number, number][];
  cover: boolean;
  rank: (text: string) => string[];
  said: (rec: number, len: number) => string;
  opts: BrollMatchOpts;
  collected?: { windows: BrollWindow[]; keptAways: [number, number][] };
  signal?: AbortSignal;
}): Promise<BrollResult | null> {
  const { edit, actor, tl, pool, aways, cover, rank, said, opts, collected, signal } = args;
  const policy = opts.policy;
  if (!cover && policy?.brollPolicy === "none") {
    return { timeline: clearBroll(tl).timeline, notes: [] };
  }
  if (!actor || !pool.length) return null;
  const route = aiFor(whoFor(actor), "editor", LABEL);
  if (route.off) return null;

  const sparse = !cover && policy?.brollPolicy === "ai_sparse";
  if (sparse) {
    const endFrames = Math.max(0, ...tl.tracks.V1.items.map((i) => i.rec + i.len));
    const timelineDurS = tl.fps > 0 ? endFrames / tl.fps : 0;
    if (timelineDurS <= 0) return { timeline: clearBroll(tl).timeline, notes: [] };
    const timelineBeats = sparseTimelineBeats(tl, said);
    const v1Shots = loadV1ShotContext(tl);
    const { chosen, hints, inAll } = shortlistClips(
      tl,
      pool,
      collected?.windows ?? [],
      rank,
      opts.topic,
      opts.quality,
      timelineBeats.map((b) => b.text),
    );
    if (!chosen.length) return applySparseBrollPicks(tl, pool, [], opts);

    const cards = loadClipCards(chosen, opts.quality);
    const clipByTag = new Map(cards.map((c, i) => [`C${i + 1}`, c.id]));
    const { system, user } = brollDirectorPrompt({
      tl,
      cover: false,
      hasAnimation: !!animationOf(edit),
      brief: edit.brief ?? "",
      script: edit.script ?? "",
      workspace: await workspaceSetup(edit, 2500),
      style: await styleBlock(edit.style, edit),
      notes: edit.feedback,
      windows: collected?.windows ?? [],
      clips: cards,
      inAll,
      hints,
      policy,
      v1Shots,
      timelineDurS,
      timelineBeats,
    });

    const minDurS = policy.qaRules?.minOverlayS ?? 0.5;
    let sparsePicks: SparseBrollPick[];
    try {
      sparsePicks = await completeWithFallback(
        system,
        user,
        signal,
        (text) => parseSparseBrollPicks(text, timelineDurS, clipByTag, minDurS),
        { ...route, retries: 1 },
      );
    } catch (e) {
      if (signal?.aborted) throw e;
      console.warn("[editor] AI sparse B-roll director failed:", e instanceof Error ? e.message : String(e));
      return null;
    }

    return applySparseBrollPicks(tl, pool, sparsePicks, opts);
  }

  const { windows, keptAways } = collected ?? collectWindows(tl, aways, cover, said, opts.spoken, policy);
  if (!windows.length) return null;

  const { chosen, hints, inAll } = shortlistClips(tl, pool, windows, rank, opts.topic, opts.quality);
  if (!chosen.length) return null;

  const cards = loadClipCards(chosen, opts.quality);
  const clipByTag = new Map(cards.map((c, i) => [`C${i + 1}`, c.id]));
  const { system, user } = brollDirectorPrompt({
    tl,
    cover,
    hasAnimation: !!animationOf(edit),
    brief: edit.brief ?? "",
    script: edit.script ?? "",
    workspace: await workspaceSetup(edit, 2500),
    style: await styleBlock(edit.style, edit),
    notes: edit.feedback,
    windows,
    clips: cards,
    inAll,
    hints,
    policy,
  });

  let picks: Map<number, BrollPick>;
  try {
    picks = await completeWithFallback(system, user, signal, (text) => parseBrollPicks(text, windows.length, clipByTag), { ...route, retries: 1 });
  } catch (e) {
    if (signal?.aborted) throw e;
    console.warn("[editor] AI B-roll director fell back to ranking:", e instanceof Error ? e.message : String(e));
    return null;
  }

  return applyBrollPicks(tl, pool, windows, picks, keptAways, cover, opts);
}
