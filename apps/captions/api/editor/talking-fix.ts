import type { Critique } from "../../contracts/edit-plan";
import { isStillSource, resolveEditPolicy, trackIdsOf, type AnyTrackId, type FramingMode, type Item, type Timeline, type TimelineSource } from "../../contracts/editor";
import type { ProbeSummary } from "../library/media/probe";
import { aiFor, completeWithFallback } from "../ai-complete";
import { parseJsonObject } from "../lib/instagram/vision";
import { libraryDb } from "../library/db";
import { whoFor } from "../library/describe";
import { ask, onComputer } from "../work/on-computer";
import { wordSlips } from "./checks";
import { freeMoment, loadBrollCandidates, loadBrollQuality, pruneUnusedSources, rankByWords, roomOf, saidUnder, type ClipQuality } from "./broll";
import { pictureShots, type PictureShot } from "./critique";
import { clampFades } from "./edits";
import { frameForMode, pathIn } from "./framing";
import { introLength } from "./intro";
import { noPicture, sourceOf } from "./timeline";
import { AI_NOTE, type DraftFile, type EditMeta } from "./store";

/**
 * Round-1 pre-Review self-fix for speech-led / talking-head cuts (critique.ts).
 * Mirrors plan-fix.ts for planned cuts: when round-1 critique or render checks catch fixable
 * issues (contradictory/irrelevant/letterboxed cutaways or V1 mixed-aspect framing, tiny flash slivers,
 * or a duplicated word across a V1/A1 cut), fixes the timeline in place and lets critiqueStep
 * re-render once (round 2) before filing a single clean version in Review.
 * Honors policy.framingMode consistently across V1 and V2..V9 (never cropping readable UI in fit/blur_bg/letterbox),
 * never mutates drawn animated cards (sources with `.file`) or intro reaction PIPs (`rec < introLength`),
 * and returns null when nothing fixable changed so unfixable cuts are filed immediately without wasting a re-render.
 */

const LABEL = "Editor B-roll fix";
const MIN_CUTAWAY_S = 0.8;
const TINY_SLIVER_S = 0.8;
const MAX_CANDIDATES = 30;
const FILLERS = new Set(["uh", "um", "uhm", "mm", "mhm", "hmm", "ah", "er", "erm"]);

const token = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");
const isCard = (tl: Timeline, item: Item): boolean => !!tl.sources[item.src]?.file;
const isProtectedV2 = (tl: Timeline, item: Item, introEnd: number): boolean => isCard(tl, item) || item.rec < introEnd;
const roomFor = (s: TimelineSource, fps: number): number => (isStillSource(s) ? Infinity : roomOf(s, fps));

const FRAMING_ONLY_RE = /\b(letterbox|pillarbox|black bar|bars|uncropped|aspect|crop(?:ped|ping)?|zoom(?:ed)?|border|frame)\b/i;
const CONTENT_BAD_RE = /\b(contradict|mismatch|irrelevant|off[- ]?topic|unrelated|wrong|doesn'?t match|does not match|blur|shaky|dark|junk|menu|black screen|frozen|repeat|duplicate|older|wrong age|wrong subject)\b/i;
const SLIVER_RE = /\b(flash|brief|sliver|blink|flicker|split[- ]?second|tiny|too short|micro)\b/i;

export interface TalkingFixResult {
  timeline: Timeline;
  notes: string[];
  summary: string[];
}

export interface ReplacementPoolPayload {
  pool: TimelineSource[];
  quality: Record<string, ClipQuality>;
  descs: Record<string, string>;
}

interface ReplaceRequest {
  trackId: AnyTrackId;
  itemIndex: number;
  shot: PictureShot;
  said: string;
  why: string;
  want?: string;
  oldSrc: string;
  oldTitle: string;
}

interface CandidateClip {
  tag: string;
  src: TimelineSource;
  desc: string;
  clean: boolean;
}

const REPLACE_SYSTEM = `You fix failed B-roll cutaways in a video cut before it goes to Review.
For each failed cutaway, you get what is being said under it, why the previous clip failed, what the reviewer wanted (if any), and the available unused B-roll clips.
- Pick a replacement clip tag ("C1", "C2", ...) ONLY when that clip genuinely matches the meaning of what is being said (never contradict a negation like "doesn't happen").
- When the edit has a visible speaker (talking-head mode) and no candidate clip genuinely fits, return null so the cut returns cleanly to the speaker.
- When cover mode is active (voice-only, no speaker video), you MUST pick the best clean candidate clip so the screen is never black.
Answer with JSON only: {"picks": [{"n": 1, "clip": "C2" | null}]}`;

/**
 * Loads up to MAX_CANDIDATES ranked replacement clips from the edit's B-roll pool on the server
 * (also called by work/serve.ts for paired Macs via `ask("brollReplacements")`).
 * Ranks the full pool against request queries BEFORE slicing to MAX_CANDIDATES and loading descriptions,
 * so large smart folders (up to 10,000 clips) surface relevant clips and stay bounded in SQLite.
 */
export async function brollReplacementCandidates(
  edit: EditMeta,
  actor: string,
  cover: boolean,
  excludeIds: string[],
  queries: string[],
  vertical: boolean,
): Promise<ReplacementPoolPayload> {
  if (!edit.brollCollectionId && !cover) return { pool: [], quality: {}, descs: {} };
  const excluded = new Set(excludeIds);
  let rows;
  try {
    const loaded = await loadBrollCandidates(edit, actor, cover);
    rows = loaded.rows.filter((r) => !excluded.has(r.id));
  } catch {
    return { pool: [], quality: {}, descs: {} };
  }
  if (!rows.length) return { pool: [], quality: {}, descs: {} };

  const qualityMap = loadBrollQuality(rows);
  const byId = new Map<string, TimelineSource>();
  for (const r of rows) {
    if (!r.probe) continue;
    try {
      const src = sourceOf(r.id, r.title, JSON.parse(r.probe) as ProbeSummary);
      if (src.w > 0 && (src.dur > 0 || isStillSource(src))) byId.set(r.id, src);
    } catch {
      // ignore malformed probe JSON
    }
  }
  if (!byId.size) return { pool: [], quality: {}, descs: {} };

  const isClean = (id: string) => qualityMap.get(id)?.clean ?? true;
  const sameSide = (s: TimelineSource) => (vertical ? s.h >= s.w : s.w >= s.h);
  const pickedIds: string[] = [];
  const seen = new Set<string>();
  const add = (id: string) => {
    if (seen.has(id) || pickedIds.length >= MAX_CANDIDATES || !byId.has(id)) return;
    seen.add(id);
    pickedIds.push(id);
  };

  const nonEmptyQueries = queries.map((q) => q.trim()).filter(Boolean);
  if (nonEmptyQueries.length) {
    const rank = rankByWords([...byId.keys()].map((id) => ({ id })));
    const perQuery = Math.max(4, Math.ceil(MAX_CANDIDATES / nonEmptyQueries.length));
    for (const q of nonEmptyQueries) {
      const ranked = rank(q).filter((id) => byId.has(id));
      const clean = ranked.filter(isClean);
      for (const id of (clean.length ? clean : ranked).slice(0, perQuery)) add(id);
    }
  }
  if (pickedIds.length < MAX_CANDIDATES) {
    const rest = [...byId.values()]
      .filter((s) => !seen.has(s.versionId))
      .sort((a, b) => Number(isClean(b.versionId)) - Number(isClean(a.versionId)) || Number(sameSide(b)) - Number(sameSide(a)));
    for (const s of rest) {
      if (pickedIds.length >= MAX_CANDIDATES) break;
      add(s.versionId);
    }
  }

  const pool = pickedIds.map((id) => byId.get(id)!);
  const quality: Record<string, ClipQuality> = {};
  for (const id of pickedIds) {
    const q = qualityMap.get(id);
    if (q) quality[id] = q;
  }
  const descs: Record<string, string> = {};
  if (pickedIds.length) {
    const ph = pickedIds.map(() => "?").join(",");
    const meta = libraryDb()
      .prepare(`SELECT v.id, s.tags, s.description FROM asset_versions v LEFT JOIN search_assets s ON s.asset_id = v.asset_id WHERE v.id IN (${ph})`)
      .all(...pickedIds) as { id: string; tags: string | null; description: string | null }[];
    for (const m of meta) {
      const parts = [m.tags?.trim(), m.description?.trim()].filter(Boolean).join(" · ");
      if (parts) descs[m.id] = parts.slice(0, 140);
    }
  }
  return { pool, quality, descs };
}

/** Loads ranked candidate replacement clips from the server (directly or via work/serve.ts on a paired Mac). */
async function loadReplacementPool(
  edit: EditMeta,
  actor: string,
  cover: boolean,
  excludeIds: Set<string>,
  queries: string[],
  vertical: boolean,
): Promise<{ pool: TimelineSource[]; quality: Map<string, ClipQuality>; descs: Map<string, string> }> {
  if (!edit.brollCollectionId && !cover) return { pool: [], quality: new Map(), descs: new Map() };
  const payload = onComputer.on
    ? await ask<ReplacementPoolPayload>("brollReplacements", cover, [...excludeIds], queries, vertical).catch(() => null)
    : await brollReplacementCandidates(edit, actor, cover, [...excludeIds], queries, vertical);
  if (!payload) return { pool: [], quality: new Map(), descs: new Map() };
  return {
    pool: payload.pool,
    quality: new Map(Object.entries(payload.quality)),
    descs: new Map(Object.entries(payload.descs)),
  };
}

/** Asks the creator's AI to choose replacement clips (or null to return to speaker) for failed overlay cutaways. */
async function chooseReplacements(
  edit: EditMeta,
  actor: string,
  _tl: Timeline,
  cover: boolean,
  requests: ReplaceRequest[],
  pool: TimelineSource[],
  quality: Map<string, ClipQuality>,
  descs: Map<string, string>,
  signal?: AbortSignal,
): Promise<Map<number, TimelineSource | null>> {
  const out = new Map<number, TimelineSource | null>();
  if (!requests.length || !pool.length) return out;

  const sorted = pool.slice(0, MAX_CANDIDATES);
  const candidates: CandidateClip[] = sorted.map((src, i) => ({
    tag: `C${i + 1}`,
    src,
    desc: descs.get(src.versionId) ?? "",
    clean: quality.get(src.versionId)?.clean ?? true,
  }));
  const byTag = new Map(candidates.map((c) => [c.tag, c.src]));

  const route = actor ? aiFor(whoFor(actor), "editor", LABEL) : { off: "no actor" };
  if (!route.off) {
    const reqLines = requests.map((r, i) => {
      const want = r.want ? ` · reviewer wants: ${JSON.stringify(r.want)}` : "";
      const said = r.said ? ` · says: ${JSON.stringify(r.said)}` : "";
      return `${i + 1}. ${r.shot.at.toFixed(2)}–${(r.shot.at + r.shot.dur).toFixed(2)} s · failed clip: ${JSON.stringify(r.oldTitle)} · why it failed: ${JSON.stringify(r.why)}${want}${said}`;
    });
    const clipLines = candidates.map((c) => {
      const orient = c.src.w > 0 && c.src.h > 0 ? `${c.src.w}x${c.src.h}` : "unknown";
      const dur = isStillSource(c.src) ? "still" : c.src.fps > 0 ? `${(c.src.dur / c.src.fps).toFixed(1)}s` : "?s";
      return `${c.tag} [${orient}, ${dur}${c.clean ? "" : ", flaws"}] ${JSON.stringify(c.src.name)}${c.desc ? ` — ${c.desc}` : ""}`;
    });
    const user = [
      `Mode: ${cover ? "voice-only cover (must pick a clip, never null)" : "talking-head (return null to stay on speaker if no clip genuinely fits)"}`,
      edit.brief?.trim() ? `Brief:\n${edit.brief.trim()}` : "",
      `Failed cutaways:\n${reqLines.join("\n")}`,
      `Available unused clips:\n${clipLines.join("\n")}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    try {
      const parsed = await completeWithFallback(
        REPLACE_SYSTEM,
        user,
        signal,
        (text) => {
          const obj = parseJsonObject(text);
          const map = new Map<number, TimelineSource | null>();
          for (const row of Array.isArray(obj.picks) ? (obj.picks as Record<string, unknown>[]) : []) {
            const n = Math.round(Number(row?.n));
            if (!(n >= 1 && n <= requests.length)) continue;
            const clip = typeof row?.clip === "string" ? byTag.get(row.clip.trim().toUpperCase()) ?? null : null;
            map.set(n, clip);
          }
          return map;
        },
        { ...route, retries: 1 },
      );
      const used = new Set<string>();
      for (let i = 0; i < requests.length; i++) {
        const picked = parsed.get(i + 1);
        if (picked && !used.has(picked.versionId)) {
          out.set(i, picked);
          used.add(picked.versionId);
        } else if (!cover) {
          out.set(i, null);
        }
      }
      if (!cover || requests.every((_, i) => out.get(i))) return out;
    } catch (e) {
      if (signal?.aborted) throw e;
      // fall through: deterministic fallback for cover mode, drop to speaker for talking-head
    }
  }

  // Deterministic fallback: cover mode must fill with the best unused clean clip; talking-head drops to speaker
  if (cover) {
    const rank = rankByWords(sorted.map((s) => ({ id: s.versionId })));
    const used = new Set<string>([...out.values()].filter((s): s is TimelineSource => !!s).map((s) => s.versionId));
    for (let i = 0; i < requests.length; i++) {
      if (out.get(i)) continue;
      const req = requests[i]!;
      const ranked = rank(`${req.want ?? ""} ${req.said}`.trim());
      const pick =
        ranked.map((id) => sorted.find((s) => s.versionId === id)).find((s) => s && !used.has(s.versionId)) ??
        sorted.find((s) => !used.has(s.versionId));
      if (pick) {
        out.set(i, pick);
        used.add(pick.versionId);
      }
    }
  } else {
    for (let i = 0; i < requests.length; i++) {
      if (!out.has(i)) out.set(i, null);
    }
  }
  return out;
}

/** Finds the overlay track (`V2..V9`, topmost first) and item index that renders a given cutaway PictureShot. */
function findOverlayItem(tl: Timeline, shot: PictureShot): { trackId: AnyTrackId; idx: number } | null {
  const startF = Math.round(shot.at * tl.fps);
  const midF = Math.round((shot.at + shot.dur / 2) * tl.fps);
  const overlays = trackIdsOf(tl.tracks, "V", true).reverse();
  for (const trackId of overlays) {
    const items = tl.tracks[trackId]?.items ?? [];
    const idx = items.findIndex(
      (item) => item.src === shot.src && ((item.rec <= midF && midF < item.rec + item.len) || Math.abs(item.rec - startF) <= 1),
    );
    if (idx >= 0) return { trackId, idx };
  }
  return null;
}

/** Finds the V1 item index that renders a given non-cutaway PictureShot. */
function findV1ItemIndex(tl: Timeline, shot: PictureShot): number {
  const startF = Math.round(shot.at * tl.fps);
  const midF = Math.round((shot.at + shot.dur / 2) * tl.fps);
  return tl.tracks.V1.items.findIndex(
    (item) => item.src === shot.src && ((item.rec <= midF && midF < item.rec + item.len) || Math.abs(item.rec - startF) <= 1),
  );
}

/** Applies policy framing mode consistently to an item on V1 or V2..V9. */
function applyFrameMode(item: Item, src: TimelineSource, tl: Timeline, mode: FramingMode): void {
  const framed = frameForMode(src, tl.width, tl.height, mode);
  if (framed.zoom) item.zoom = framed.zoom;
  else delete item.zoom;
  if (framed.frame) item.frame = framed.frame;
  else delete item.frame;
}

/**
 * Attempts to trim a duplicated leading word across a V1/A1 speech cut (`said twice across a cut`).
 * Self-verifies with `wordSlips` so a trim is kept only if it strictly reduces word slips without creating new ones.
 */
function fixDuplicateWordSlips(
  tl: Timeline,
  words: Record<string, { w: string; s: number; e: number }[]>,
  summary: string[],
): Timeline {
  const initialSlips = wordSlips(tl, words);
  const dupSlips = initialSlips.filter((s) => s.why.startsWith("said twice across a cut"));
  if (!dupSlips.length) return tl;

  let cur = tl;
  // Process from right to left so earlier frame positions stay stable
  const recs = [...new Set(dupSlips.map((s) => s.rec))].sort((a, b) => b - a);
  for (const cutRec of recs) {
    const aItems = [...cur.tracks.A1.items].sort((a, b) => a.rec - b.rec);
    const aIdx = aItems.findIndex((i) => i.rec === cutRec);
    if (aIdx <= 0) continue;
    const aItem = aItems[aIdx]!;
    const vItem = cur.tracks.V1.items.find((i) => i.rec === aItem.rec && i.len === aItem.len && (i.src === aItem.src || (!!aItem.link && i.link === aItem.link)));
    const aSrc = cur.sources[aItem.src];
    const vSrc = vItem ? cur.sources[vItem.src] : undefined;
    if (!vItem || !aSrc || !vSrc) continue;

    const aInS = aItem.in / aSrc.fps;
    const aEndS = aInS + aItem.len / cur.fps;
    const mine = (words[aItem.src] ?? []).filter((w) => (w.s + w.e) / 2 >= aInS && (w.s + w.e) / 2 < aEndS && !FILLERS.has(token(w.w)) && token(w.w));
    const [w0, w1] = mine;
    if (!w0 || !w1) continue;

    const nextInS = Math.max(w0.e, w1.s - 0.03);
    const trimF = Math.round((nextInS - aInS) * cur.fps);
    if (trimF < 2 || aItem.len - trimF < Math.round(0.4 * cur.fps)) continue;
    const aSrcTrimF = Math.round((trimF * aSrc.fps) / cur.fps);
    const vSrcTrimF = isStillSource(vSrc) ? 0 : Math.round((trimF * vSrc.fps) / cur.fps);

    const cand = structuredClone(cur);
    const cA = cand.tracks.A1.items.find((i) => i.rec === aItem.rec && i.len === aItem.len && i.src === aItem.src);
    const cV = cand.tracks.V1.items.find((i) => i.rec === vItem.rec && i.len === vItem.len && i.src === vItem.src);
    if (!cA || !cV) continue;
    cA.in += aSrcTrimF;
    cA.len -= trimF;
    clampFades(cA, cA.len);
    cV.in += vSrcTrimF;
    cV.len -= trimF;
    if (cV.path?.length) cV.path = pathIn(cV.path, vSrcTrimF / vSrc.fps, cV.len / cand.fps);
    clampFades(cV, cV.len);

    for (const item of cand.tracks.A1.items) if (item !== cA && item.rec > cutRec) item.rec -= trimF;
    for (const item of cand.tracks.V1.items) if (item !== cV && item.rec > cutRec) item.rec -= trimF;

    // Keep all overlay tracks (V2..V9, A2..A9) aligned without damaging drawn cards (sources with `.file`)
    const minCutF = Math.round(MIN_CUTAWAY_S * cand.fps);
    const newV1End = Math.max(0, ...cand.tracks.V1.items.map((i) => i.rec + i.len));
    const shiftOverlay = (items: Item[], isVideoOverlay: boolean): Item[] => {
      const next: Item[] = [];
      const minLen = isVideoOverlay ? minCutF : 1;
      for (const item of items) {
        if (item.rec >= cutRec + trimF) {
          item.rec -= trimF;
          next.push(item);
        } else if (item.rec >= cutRec) {
          // Starts inside the trimmed region
          const overlap = cutRec + trimF - item.rec;
          if (isCard(cand, item)) {
            // Never slice an animated card mid-entrance (`in` stays untouched)
            item.rec = cutRec;
            if (newV1End > cutRec && item.rec + item.len > newV1End) {
              item.len = Math.max(1, newV1End - item.rec);
              clampFades(item, item.len);
            }
            next.push(item);
          } else if (item.len - overlap >= minLen) {
            const src = cand.sources[item.src];
            if (src && !isStillSource(src)) item.in += Math.round((overlap * src.fps) / cand.fps);
            item.rec = cutRec;
            item.len -= overlap;
            clampFades(item, item.len);
            next.push(item);
          }
        } else if (item.rec + item.len > cutRec) {
          // Straddles the cut
          const shrink = Math.min(trimF, item.rec + item.len - cutRec);
          if (isCard(cand, item) || item.len - shrink >= minLen) {
            item.len = Math.max(1, item.len - shrink);
            clampFades(item, item.len);
            next.push(item);
          }
        } else {
          next.push(item);
        }
      }
      if (!isVideoOverlay) return next;
      // Resolve any overlap (card/B-roll or card/card) so overlay track items stay strictly non-overlapping
      next.sort((a, b) => a.rec - b.rec);
      const resolved: Item[] = [];
      for (const item of next) {
        let drop = false;
        while (resolved.length) {
          const prev = resolved.at(-1)!;
          if (prev.rec + prev.len <= item.rec) break;
          if (!isCard(cand, item)) {
            const cut = prev.rec + prev.len - item.rec;
            if (item.len - cut < minCutF) {
              drop = true;
              break;
            }
            const src = cand.sources[item.src];
            if (src && !isStillSource(src)) item.in += Math.round((cut * src.fps) / cand.fps);
            item.rec += cut;
            item.len -= cut;
            clampFades(item, item.len);
            break;
          }
          if (!isCard(cand, prev)) {
            const keepLen = item.rec - prev.rec;
            if (keepLen < minCutF) {
              resolved.pop();
              continue;
            }
            prev.len = keepLen;
            clampFades(prev, prev.len);
            break;
          }
          // Both prev and item are protected cards: keep them non-overlapping and within newV1End
          const prevEnd = prev.rec + prev.len;
          if (!newV1End || prevEnd + item.len <= newV1End) {
            item.rec = prevEnd;
            break;
          }
          if (prev.rec < item.rec) {
            prev.len = item.rec - prev.rec;
            clampFades(prev, prev.len);
            break;
          }
          if (prevEnd < newV1End) {
            item.rec = prevEnd;
            item.len = Math.max(1, newV1End - item.rec);
            clampFades(item, item.len);
            break;
          }
          if (newV1End - prev.rec >= 2) {
            prev.len = Math.max(1, Math.min(prev.len - 1, Math.floor((newV1End - prev.rec) / 2)));
            clampFades(prev, prev.len);
            item.rec = prev.rec + prev.len;
            item.len = Math.max(1, newV1End - item.rec);
            clampFades(item, item.len);
            break;
          }
          drop = true;
          break;
        }
        if (!drop) resolved.push(item);
      }
      return resolved;
    };
    for (const tid of trackIdsOf(cand.tracks, "V", true)) {
      const tr = cand.tracks[tid];
      if (tr?.items.length) tr.items = shiftOverlay(tr.items, true);
    }
    for (const tid of trackIdsOf(cand.tracks, "A", true)) {
      const tr = cand.tracks[tid];
      if (tr?.items.length) tr.items = shiftOverlay(tr.items, false);
    }
    for (const m of cand.markers) if (m.rec > cutRec) m.rec = Math.max(cutRec, m.rec - trimF);
    if (cand.speakers?.length) {
      const mapRec = (f: number) => (f <= cutRec ? f : Math.max(cutRec, f - trimF));
      cand.speakers = cand.speakers
        .map((s) => {
          const a = mapRec(s.rec);
          const b = mapRec(s.rec + s.len);
          return { ...s, rec: a, len: b - a };
        })
        .filter((s) => s.len > 0);
    }

    const afterSlips = wordSlips(cand, words);
    if (afterSlips.length < wordSlips(cur, words).length) {
      cur = cand;
      summary.push(`trimmed duplicate word "${w0.w}" at ${(cutRec / cur.fps).toFixed(1)}s`);
    }
  }
  return cur;
}

/**
 * Fixes fixable round-1 critique failures on a talking-head / speech-led draft.
 * Returns null if no fixable change could be made (so critiqueStep files the cut immediately).
 */
export async function fixTalkingCut(
  edit: EditMeta,
  actor: string,
  draft: DraftFile,
  verdict: Critique,
  words: Record<string, { w: string; s: number; e: number }[]>,
  signal?: AbortSignal,
): Promise<TalkingFixResult | null> {
  if (verdict.ok || !verdict.fails.length) return null;

  const tl = structuredClone(draft.timeline);
  const introEnd = introLength(tl);
  const shots = pictureShots(tl);
  const cover = noPicture(tl);
  const said = saidUnder(tl, words);
  const totalSourceDurationS = Object.values(tl.sources).reduce((sum, s) => sum + (!isStillSource(s) && s.fps > 0 && s.dur > 0 ? s.dur / s.fps : 0), 0);
  const policy = resolveEditPolicy(edit, {
    portrait: tl.height > tl.width,
    totalSourceDurationS,
  });
  const framingMode: FramingMode = policy.framingMode;
  const summary: string[] = [];

  const toDropByTrack = new Map<AnyTrackId, Set<number>>();
  const markDrop = (trackId: AnyTrackId, idx: number) => {
    const set = toDropByTrack.get(trackId) ?? new Set<number>();
    set.add(idx);
    toDropByTrack.set(trackId, set);
  };
  const toReplace: ReplaceRequest[] = [];
  const failedSrcIds = new Set<string>();
  let zoomFixed = 0;
  let v1ZoomFixed = 0;
  let nonFillFixed = 0;

  for (const fail of verdict.fails) {
    if (fail.why.includes("said twice across a cut")) continue;
    const shot = shots[fail.n - 1];
    if (!shot) continue;

    if (shot.cutaway) {
      const found = findOverlayItem(tl, shot);
      if (!found) continue;
      const { trackId, idx } = found;
      const item = tl.tracks[trackId]!.items[idx]!;
      if (isProtectedV2(tl, item, introEnd)) continue; // never drop/mutate drawn animated cards or intro reaction PIPs

      const src = tl.sources[item.src];
      const isFramingOnly = fail.fix !== "drop" && FRAMING_ONLY_RE.test(fail.why) && !CONTENT_BAD_RE.test(fail.why);

      if (isFramingOnly && src) {
        if (framingMode === "fill") {
          const neededZoom = frameForMode(src, tl.width, tl.height, "fill").zoom;
          if (neededZoom && (item.zoom ?? 1) < neededZoom - 0.01) {
            item.zoom = neededZoom;
            delete item.frame;
            zoomFixed++;
            continue;
          }
        } else {
          // Non-fill framingMode ("fit" | "blur_bg" | "letterbox"): preserve full frame and never center-crop UI
          const framed = frameForMode(src, tl.width, tl.height, framingMode);
          if (item.frame !== framed.frame || (item.zoom ?? 1) > 1.001) {
            applyFrameMode(item, src, tl, framingMode);
            nonFillFixed++;
          }
          continue;
        }
      }

      failedSrcIds.add(item.src);
      if (cover || fail.fix === "replace") {
        if (!toReplace.some((r) => r.trackId === trackId && r.itemIndex === idx)) {
          toReplace.push({
            trackId,
            itemIndex: idx,
            shot,
            said: said(Math.round(shot.at * tl.fps), Math.round(shot.dur * tl.fps)),
            why: fail.why,
            want: fail.want,
            oldSrc: item.src,
            oldTitle: src?.name ?? item.src,
          });
        }
      } else {
        markDrop(trackId, idx);
      }
    } else if (fail.fix !== "drop" && FRAMING_ONLY_RE.test(fail.why) && !CONTENT_BAD_RE.test(fail.why)) {
      // V1 framing fix: apply policy.framingMode consistently to V1 as well as V2..V9
      const v1Idx = findV1ItemIndex(tl, shot);
      if (v1Idx < 0) continue;
      const item = tl.tracks.V1.items[v1Idx]!;
      const src = tl.sources[item.src];
      if (!src) continue;
      if (framingMode === "fill") {
        const neededZoom = frameForMode(src, tl.width, tl.height, "fill").zoom;
        if (neededZoom && (item.zoom ?? 1) < neededZoom - 0.01) {
          item.zoom = neededZoom;
          delete item.frame;
          v1ZoomFixed++;
        }
      } else {
        const framed = frameForMode(src, tl.width, tl.height, framingMode);
        if (item.frame !== framed.frame || (item.zoom ?? 1) > 1.001) {
          applyFrameMode(item, src, tl, framingMode);
          nonFillFixed++;
        }
      }
    }
  }

  if (zoomFixed > 0) {
    summary.push(`cropped ${zoomFixed} letterboxed B-roll ${zoomFixed === 1 ? "cutaway" : "cutaways"} to fill frame`);
  }
  if (v1ZoomFixed > 0) {
    summary.push(`framed ${v1ZoomFixed} mixed-aspect V1 ${v1ZoomFixed === 1 ? "shot" : "shots"} to fill frame`);
  }
  if (nonFillFixed > 0) {
    summary.push(`preserved ${framingMode} framing on ${nonFillFixed} ${nonFillFixed === 1 ? "shot" : "shots"}`);
  }

  // Handle requested replacements (cover mode or explicit fix: "replace")
  if (toReplace.length) {
    const overlaySrcIds = trackIdsOf(tl.tracks, "V", true)
      .flatMap((id) => tl.tracks[id]?.items.map((i) => i.src) ?? []);
    const exclude = new Set<string>([...failedSrcIds, ...overlaySrcIds]);
    const queries = [
      ...toReplace.map((r) => `${r.want ?? ""} ${r.said}`.trim()),
      (edit.brief ?? "").trim(),
    ].filter(Boolean);
    const { pool, quality, descs } = await loadReplacementPool(edit, actor, cover, exclude, queries, tl.height > tl.width);
    const picks = await chooseReplacements(edit, actor, tl, cover, toReplace, pool, quality, descs, signal);
    const taken = new Map<string, [number, number][]>();
    const extraByTrack = new Map<AnyTrackId, Item[]>();

    for (let i = 0; i < toReplace.length; i++) {
      const req = toReplace[i]!;
      const item = tl.tracks[req.trackId]!.items[req.itemIndex]!;
      const rep = picks.get(i);
      if (rep) {
        const origLen = item.len;
        const still = isStillSource(rep);
        const frames = Math.round((origLen * rep.fps) / tl.fps);
        const start = still ? 0 : (freeMoment(taken.get(rep.versionId) ?? [], frames, rep, undefined, quality.get(rep.versionId)) ?? 0);
        const maxLen = still ? origLen : Math.min(origLen, roomOf(rep, tl.fps));
        if (maxLen >= Math.round(MIN_CUTAWAY_S * tl.fps) || cover) {
          tl.sources[rep.versionId] = rep;
          item.src = rep.versionId;
          item.in = start;
          item.len = Math.max(1, maxLen);
          clampFades(item, item.len);
          applyFrameMode(item, rep, tl, framingMode);
          if (!still) {
            const usedFrames = Math.round((item.len * rep.fps) / tl.fps);
            taken.set(rep.versionId, [...(taken.get(rep.versionId) ?? []), [start, start + usedFrames]]);
          }
          // In voice-only cover mode, fill any tail left by a shorter replacement clip so no frame goes black
          if (cover && item.len < origLen) {
            let cursor = item.rec + item.len;
            let remain = origLen - item.len;
            const extra = extraByTrack.get(req.trackId) ?? [];
            while (remain > 0) {
              const filler =
                pool.find((s) => s.versionId !== rep.versionId && roomFor(s, tl.fps) >= remain && (quality.get(s.versionId)?.clean ?? true)) ??
                pool.find((s) => s.versionId !== rep.versionId && roomFor(s, tl.fps) > 0) ??
                rep;
              const fStill = isStillSource(filler);
              const fLen = Math.max(1, fStill ? remain : Math.min(remain, roomOf(filler, tl.fps)));
              const fFrames = Math.round((fLen * filler.fps) / tl.fps);
              const fStart = fStill ? 0 : (freeMoment(taken.get(filler.versionId) ?? [], fFrames, filler, undefined, quality.get(filler.versionId)) ?? 0);
              tl.sources[filler.versionId] = filler;
              extra.push({ src: filler.versionId, in: fStart, len: fLen, rec: cursor, ...frameForMode(filler, tl.width, tl.height, framingMode) });
              if (!fStill) {
                taken.set(filler.versionId, [...(taken.get(filler.versionId) ?? []), [fStart, fStart + fFrames]]);
              }
              cursor += fLen;
              remain -= fLen;
            }
            extraByTrack.set(req.trackId, extra);
          }
          summary.push(`replaced failed cutaway at ${req.shot.at.toFixed(1)}s with "${rep.name}"`);
          continue;
        }
      }
      if (!cover) markDrop(req.trackId, req.itemIndex);
    }
    for (const [trackId, extra] of extraByTrack) {
      if (extra.length) {
        tl.tracks[trackId]!.items = [...tl.tracks[trackId]!.items, ...extra].sort((a, b) => a.rec - b.rec);
      }
    }
  }

  // Drop failed overlay cutaways in talking-head mode (returning cleanly to speaker)
  let totalDropped = 0;
  if (!cover) {
    for (const [trackId, dropSet] of toDropByTrack) {
      const tr = tl.tracks[trackId];
      if (!tr || !dropSet.size) continue;
      tr.items = tr.items.filter((_, idx) => !dropSet.has(idx));
      totalDropped += dropSet.size;
    }
  }
  if (totalDropped > 0) {
    summary.push(`dropped ${totalDropped} mismatched B-roll ${totalDropped === 1 ? "cutaway" : "cutaways"} back to speaker`);
  }

  // Close flagged tiny speaker slivers (< 0.8s) squeezed between two non-card V2 cutaways
  if (!cover) {
    for (const fail of verdict.fails) {
      const shot = shots[fail.n - 1];
      if (!shot || shot.cutaway || shot.dur >= TINY_SLIVER_S || !SLIVER_RE.test(fail.why)) continue;
      const gapStart = Math.round(shot.at * tl.fps);
      const gapEnd = Math.round((shot.at + shot.dur) * tl.fps);
      const v2Sorted = [...tl.tracks.V2.items].sort((a, b) => a.rec - b.rec);
      const prev = v2Sorted.find((i) => !isProtectedV2(tl, i, introEnd) && Math.abs(i.rec + i.len - gapStart) <= 2);
      const next = v2Sorted.find((i) => !isProtectedV2(tl, i, introEnd) && Math.abs(i.rec - gapEnd) <= 2);
      if (!prev || !next) continue;
      const gapLen = next.rec - (prev.rec + prev.len);
      if (gapLen <= 0) continue;
      const prevSrc = tl.sources[prev.src];
      const prevEndIn = prev.in + Math.round(((prev.len + gapLen) * (prevSrc?.fps ?? tl.fps)) / tl.fps);
      if (prevSrc && (isStillSource(prevSrc) || prevEndIn <= prevSrc.dur)) {
        prev.len += gapLen;
        summary.push(`closed ${shot.dur.toFixed(2)}s speaker flash at ${shot.at.toFixed(1)}s`);
      } else {
        const nextSrc = tl.sources[next.src];
        const pullIn = Math.round((gapLen * (nextSrc?.fps ?? tl.fps)) / tl.fps);
        if (nextSrc && (isStillSource(nextSrc) || next.in >= pullIn)) {
          if (!isStillSource(nextSrc)) next.in -= pullIn;
          next.rec -= gapLen;
          next.len += gapLen;
          summary.push(`closed ${shot.dur.toFixed(2)}s speaker flash at ${shot.at.toFixed(1)}s`);
        }
      }
    }

    // Remove any sub-second non-card overlay flashes if we already touched overlays
    if (summary.length) {
      const minF = Math.round(MIN_CUTAWAY_S * tl.fps);
      let pruned = 0;
      for (const tid of trackIdsOf(tl.tracks, "V", true)) {
        const tr = tl.tracks[tid];
        if (!tr?.items.length) continue;
        const before = tr.items.length;
        tr.items = tr.items.filter((i) => isProtectedV2(tl, i, introEnd) || i.len >= minF);
        pruned += before - tr.items.length;
      }
      if (pruned > 0) summary.push(`removed ${pruned} sub-second B-roll ${pruned === 1 ? "flash" : "flashes"}`);
    }
  }

  // Fix duplicated-word speech slips across V1/A1 cuts
  const fixedTl = verdict.fails.some((f) => f.why.includes("said twice across a cut"))
    ? fixDuplicateWordSlips(tl, words, summary)
    : tl;

  if (!summary.length) return null;

  pruneUnusedSources(fixedTl);
  const note = `Self-fix before Review: ${summary.join("; ")}`;
  const keptNotes = draft.notes.filter((n) => !n.startsWith("Self-fix before Review:") && n !== `${AI_NOTE} (self-fix)`);
  return {
    timeline: fixedTl,
    notes: [...keptNotes, note, `${AI_NOTE} (self-fix)`],
    summary,
  };
}
