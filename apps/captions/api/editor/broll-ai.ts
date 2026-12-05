import type { Item, Timeline, TimelineSource } from "../../contracts/editor";
import { aiFor, completeWithFallback } from "../ai-complete";
import { parseJsonObject } from "../lib/instagram/vision";
import { libraryDb } from "../library/db";
import { whoFor } from "../library/describe";
import type { TimedWord } from "../library/transcribe";
import {
  BROLL_NOTE,
  awayPlan,
  baseWindows,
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
 * AI-directed B-roll selection for speech-led edits (broll.ts). Instead of blindly slamming the top TF-IDF/vector
 * hit into every cutaway slot, this gathers the candidate windows and top-ranked clips with their descriptions and
 * stretches, then asks the creator's AI to choose which clip fits each window — or `null` to stay on the speaker
 * (or leave room for animated cards) when nothing genuinely matches or when the line is negated / describing a problem.
 */

const LABEL = "Editor B-roll";
/** Maximum unique candidate clips sent to the director prompt. */
const MAX_CLIPS = 60;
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

export interface BrollPick {
  w: number;
  clip: string | null;
  atS?: number;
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
  /** Per-window short list of candidate tags (e.g. ["C1", "C4"]) from lexical/vector ranking. */
  hints: Map<number, string[]>;
}

export const BROLL_DIRECTOR_SYSTEM = `You are the B-roll director for a short-form video edit. You receive the video's brief, script, workspace context, editing style, any user feedback notes, a numbered list of cutaway windows (W1..WN) with what is spoken under each window, and a numbered list of candidate B-roll clips (C1..CM) with their titles, orientation, duration, descriptions, tags, and clean stretches (with motion/action energy a1=still .. a5=high motion when measured).

For each window W#, pick the single best clip C# (and optional start second "atS" if a specific moment inside a multi-stretch clip fits best), OR return "clip": null to stay on the speaker.

Rules:
1. Understand negation, contrast, and problem vs. solution. Read the full line, never match keywords blindly. If the speaker says "rolling, twisting, and pushing up just don't happen", NEVER show a clip of rolling or pushups — that contradicts what they are saying. Only show an action when the speaker is describing it actually happening or introducing the solution.
2. Prefer "clip": null over a bad, unrelated, contradictory, or wrong-subject clip. In talking-head videos you do NOT need to fill every window — leaving a beat on the speaker (or open for animated cards when an animation style is attached) is far better than forcing weak filler. Exception: in voiceover cover mode (no speaker on camera), every window needs a clip so no frame is black.
3. For windows marked [look-away], the speaker's eyes leave the camera. Cover them with a fitting or neutral mood clip when one exists, but NEVER use a clip that contradicts what is being said — if every candidate contradicts the line, return null.
4. Match exact subject, age group, setting, and tone. Reject tutorial graphics/GIFs, wrong subject/age group, or off-topic scenes.
5. Respect orientation: strongly prefer clips whose orientation matches the timeline (portrait for vertical, landscape for horizontal). Only pick a mismatched orientation if it is a clear visual match whose subject survives center-cropping without losing key detail.
6. Edit for visual rhythm and momentum: open strong on [hook] windows (clear, active motion), match clip motion energy (a1..a5) to the spoken beat (energetic/list beats → higher action, emotional/core holds → calmer steady shots), alternate visual scale/setting across adjacent windows, and never repeat the same clip back-to-back.
7. Obey every user feedback note word for word — they override defaults.

Answer with JSON only:
{"picks": [{"w": 1, "clip": "C4", "atS": 1.5, "why": "short reason"}, {"w": 2, "clip": null, "why": "problem line, no matching footage"}]}`;

const orientationOf = (w: number, h: number) => (w > h * 1.08 ? "landscape" : h > w * 1.08 ? "portrait" : "square");

/** Builds the system + user prompts for the B-roll director. */
export function brollDirectorPrompt(i: DirectBrollPromptInput): { system: string; user: string } {
  const tlOrient = orientationOf(i.tl.width, i.tl.height);
  const animLine = i.hasAnimation
    ? i.cover
      ? "\nAnimation style attached: yes — animated cards/overlays will layer over this voiceover cut, so pick clean, non-clashing visual beds when the brief leans heavily animated."
      : "\nAnimation style attached: yes — animated cards will be layered over uncovered beats (great for problem lists, stats, or abstract lines with no literal B-roll)."
    : "";
  const parts: string[] = [
    `Format: ${i.tl.width}x${i.tl.height} (${tlOrient}). Mode: ${i.cover ? "voiceover cover (no speaker on camera — every window MUST have a clip)" : "talking-head cutaways (return clip: null whenever no candidate genuinely fits)"}.${animLine}`,
  ];
  if (i.brief.trim()) parts.push(`Brief:\n${i.brief.trim().slice(0, 2000)}`);
  if (i.workspace?.trim()) parts.push(`Workspace context:\n${i.workspace.trim()}`);
  if (i.style?.trim()) parts.push(i.style.trim());
  if (i.script.trim()) parts.push(`Script:\n${i.script.trim().slice(0, 3000)}`);
  if (i.notes?.length) parts.push(`User feedback notes (oldest first — follow the newest word for word):\n${noteLines(i.notes).join("\n")}`);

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

  const clipLines = i.clips.map((c, idx) => {
    const orient = orientationOf(c.w, c.h);
    const mismatch = orient !== tlOrient && orient !== "square" && tlOrient !== "square" ? ", orientation mismatch" : "";
    const flawTag = c.clean ? "" : ", flawed/low-quality";
    const desc = [c.description, c.tags ? `tags: ${c.tags}` : ""].filter(Boolean).join(" · ").slice(0, 220);
    const st = c.stretches.length ? ` | moments: ${c.stretches.join("; ")}` : "";
    return `C${idx + 1} [${orient}, ${c.durS.toFixed(1)}s${mismatch}${flawTag}] ${JSON.stringify(c.title)}${desc ? ` — ${desc}` : ""}${st}`;
  });
  parts.push(`Candidate clips (${i.clips.length}):\n${clipLines.join("\n")}`);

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

/** Collects all candidate cutaway windows in timeline order (regular + look-away spans, or speech-synced cover windows). */
export function collectWindows(
  tl: Timeline,
  aways: [number, number][],
  cover: boolean,
  said: (rec: number, len: number) => string,
  spoken?: Record<string, TimedWord[]>,
): { windows: BrollWindow[]; keptAways: [number, number][] } {
  if (cover) {
    const wins = coverWindows(tl, spoken).map((w, i): BrollWindow => ({
      index: i + 1,
      rec: w.rec,
      len: w.len,
      said: said(w.rec, w.len) || w.text,
      line: w.text || lineAt(tl, w.rec),
      away: false,
    }));
    return { windows: wins, keptAways: [] };
  }
  const base = baseWindows(tl, aways).map((w) => ({ ...w, away: false }));
  const extra: (Window & { away: boolean })[] = [];
  let keptAways: [number, number][] = [];
  if (aways.length) {
    const { end, cta, need, kept, cuts } = awayPlan(tl, aways);
    keptAways = kept;
    const occ: [number, number][] = base.map((w) => [w.rec, w.rec + w.len]);
    for (const [a0, b0] of subtract(need, occ)) {
      const wins = snapAway(tl, occ, cuts, cta, end, a0, b0);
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
function loadClipCards(clips: TimelineSource[], quality?: ReadonlyMap<string, ClipQuality>): ClipCard[] {
  if (!clips.length) return [];
  const d = libraryDb();
  const ids = clips.map((c) => c.versionId);
  const ph = ids.map(() => "?").join(",");
  const meta = new Map<string, { tags: string; description: string }>();
  const rows = d
    .prepare(`SELECT v.id, s.tags, s.description FROM asset_versions v LEFT JOIN search_assets s ON s.asset_id = v.asset_id WHERE v.id IN (${ph})`)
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

/** Shortlists up to MAX_CLIPS unique candidate clips across all windows + topic, preferring clean and orientation-matched clips. */
function shortlistClips(
  tl: Timeline,
  pool: TimelineSource[],
  windows: BrollWindow[],
  rank: (text: string) => string[],
  topic?: string,
  quality?: ReadonlyMap<string, ClipQuality>,
): { chosen: TimelineSource[]; hints: Map<number, string[]> } {
  const { clips, byId } = uniqueClips(pool);
  const isClean = (id: string) => quality?.get(id)?.clean ?? true;
  const sameSide = (s: TimelineSource) => (tl.width >= tl.height) === (s.w >= s.h);
  const pickedIds: string[] = [];
  const seen = new Set<string>();
  const add = (id: string) => {
    if (seen.has(id) || pickedIds.length >= MAX_CLIPS || !byId.has(id)) return false;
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
  if (topic && pickedIds.length < MAX_CLIPS) {
    const topicHits = rank(topic).filter((id) => byId.has(id) && isClean(id));
    for (const id of topicHits.slice(0, 14)) add(id);
  }
  // Fill remaining slots up to a modest floor with clean, orientation-matched clips so the director sees general mood options too
  if (pickedIds.length < Math.min(24, clips.length)) {
    const rest = clips
      .filter((c) => !seen.has(c.versionId))
      .sort((a, b) => Number(isClean(b.versionId)) - Number(isClean(a.versionId)) || Number(sameSide(b)) - Number(sameSide(a)));
    for (const c of rest) {
      if (pickedIds.length >= Math.min(24, MAX_CLIPS)) break;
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
  return { chosen, hints };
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
  const out = structuredClone(tl);
  const { clips, byId } = uniqueClips(pool);
  if (!clips.length) {
    out.tracks.V2.items = [];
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

  for (const w of windows) {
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
  if (cover && (!placed.length || placed.reduce((n, i) => n + i.len, 0) < windows.reduce((n, w) => n + w.len, 0))) {
    return null;
  }

  out.tracks.V2.items = placed.sort((a, b) => a.rec - b.rec);
  pruneUnusedSources(out);
  const notes: string[] = [];
  if (keptAways.length) notes.push(`${BROLL_NOTE}the eyes leave the lens in the hook or the call to action, kept on the face: ${secs(keptAways, out.fps)}`);
  if (!cover && keptOnSpeaker > 0) {
    notes.push(`${BROLL_NOTE}AI director placed ${placed.length} ${placed.length === 1 ? "cutaway" : "cutaways"} and kept ${keptOnSpeaker} ${keptOnSpeaker === 1 ? "beat" : "beats"} on the speaker`);
  }
  if (reused > 0) notes.push(`${BROLL_NOTE}the folder has less footage than this video is long: ${reused} ${reused === 1 ? "shot shows" : "shots show"} a moment again`);
  return { timeline: out, notes };
}

/**
 * Runs AI-directed B-roll selection when the actor has a connected AI route. Returns null when no AI route is
 * configured, there are no windows, or the AI call fails — letting brollStep fall back cleanly to deterministic ranking.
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
  if (!actor || !pool.length) return null;
  const route = aiFor(whoFor(actor), "editor", LABEL);
  if (route.off) return null;

  const { windows, keptAways } = collected ?? collectWindows(tl, aways, cover, said, opts.spoken);
  if (!windows.length) return null;

  const { chosen, hints } = shortlistClips(tl, pool, windows, rank, opts.topic, opts.quality);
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
    hints,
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
