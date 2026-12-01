/**
 * Which of the author's posts and rewrites sit next to the piece. Writing like one person stops getting
 * better after about five of their own texts, so picking clean, diverse, non-duplicate examples matters more
 * than dumping everything.
 */
import type { EditPair } from "./edit-log";
import { keptPer1k, viewsOf, type OwnPost } from "./folder";
import { postWords, tfidf } from "./posted";

const POOL = 15;
const MIN_SIM = 0.08;
const VOICE_MAX_SIM = 0.15;
const OVERLAP_MIN_SIM = 0.12;
const MIN_LIFT_VIEWS = 1000;
/** A repost of the same script counts once: the same words add nothing. */
const SAME = 0.8;
const SAME_VOICE = 0.65;
const SAME_PAIR = 0.75;
const DAY = 86_400_000;
const RECENCY_HALF_DAYS = 90;

const eligibleLift = (p: OwnPost): number | undefined => {
  if (viewsOf(p.item) < MIN_LIFT_VIEWS) return undefined;
  return keptPer1k(p.item);
};

type ScoredPost = { p: OwnPost; v: Map<string, number>; s: number };

function indexPosts(query: string, posts: OwnPost[]) {
  const withWords = posts.map((p) => ({ p, words: postWords(p) })).filter((x) => x.words.trim());
  if (!withWords.length) return null;
  const { vec, cos } = tfidf(withWords.map((x) => x.words));
  const q = query.trim() ? vec(query) : new Map<string, number>();
  const scored: ScoredPost[] = withWords.map(({ p, words }) => {
    const v = vec(words);
    return { p, v, s: q.size ? cos(q, v) : 0 };
  });
  return { scored, qSize: q.size, cos };
}

function pickDistinct(items: ScoredPost[], n: number, same: number, cos: (a: Map<string, number>, b: Map<string, number>) => number): OwnPost[] {
  const out: ScoredPost[] = [];
  for (const x of items) {
    if (out.length >= n) break;
    if (!out.some((o) => cos(o.v, x.v) > same)) out.push(x);
  }
  return out.map((x) => x.p);
}

function rankClosest(scored: ScoredPost[], n: number, cos: (a: Map<string, number>, b: Map<string, number>) => number): OwnPost[] {
  const pool = scored
    .filter((x) => x.s >= MIN_SIM)
    .sort((a, b) => b.s - a.s)
    .slice(0, POOL)
    .map((x) => ({ ...x, lift: eligibleLift(x.p) }));
  if (!pool.length) return [];

  const lifts = pool.map((x) => x.lift).filter((l): l is number => l !== undefined);
  const minLift = lifts.length ? Math.min(...lifts) : 0;
  const maxLift = lifts.length ? Math.max(...lifts) : 0;

  const ranked = pool
    .map((x) => {
      const normLift =
        x.lift === undefined ? 0 : maxLift > minLift ? (x.lift - minLift) / (maxLift - minLift) : x.lift > 0 ? 1 : 0;
      return { ...x, score: x.s * (0.75 + 0.25 * normLift) };
    })
    .sort((a, b) => b.score - a.score || b.s - a.s);

  return pickDistinct(ranked, n, SAME, cos);
}

function rankVoiceSamples(scored: ScoredPost[], n: number, cos: (a: Map<string, number>, b: Map<string, number>) => number): OwnPost[] {
  const offTopic = scored
    .filter((x) => x.s < VOICE_MAX_SIM)
    .map((x) => {
      const views = viewsOf(x.p.item);
      const lift = keptPer1k(x.p.item);
      const tier = views >= MIN_LIFT_VIEWS && lift !== undefined ? 0 : views >= MIN_LIFT_VIEWS ? 1 : 2;
      return { ...x, tier, lift: lift ?? -1, views, at: x.p.item.takenAt };
    })
    .sort((a, b) => a.tier - b.tier || b.lift - a.lift || b.views - a.views || b.at - a.at);

  return pickDistinct(offTopic, n, SAME_VOICE, cos);
}

function rankOverlap(scored: ScoredPost[], n: number, cos: (a: Map<string, number>, b: Map<string, number>) => number): OwnPost[] {
  const ranked = scored
    .filter((x) => x.s >= OVERLAP_MIN_SIM)
    .sort((a, b) => b.s - a.s || b.p.item.takenAt - a.p.item.takenAt);
  return pickDistinct(ranked, n, SAME, cos);
}

export function closestPosts(query: string, posts: OwnPost[], n = 5): OwnPost[] {
  if (n <= 0 || !query.trim()) return [];
  const idx = indexPosts(query, posts);
  if (!idx || !idx.qSize) return [];
  return rankClosest(idx.scored, n, idx.cos);
}

/**
 * High-performing, diverse posts whose topical similarity to `query` is LOW (< 0.15),
 * so the model learns voice and cadence without recycling the same topic.
 */
export function voiceSamplePosts(query: string, posts: OwnPost[], n = 5): OwnPost[] {
  if (n <= 0) return [];
  const idx = indexPosts(query, posts);
  if (!idx) return [];
  return rankVoiceSamples(idx.scored, n, idx.cos);
}

/**
 * Pure relevance-ranked topical matches (no performance-lift distortion),
 * to show what the author has already covered on this topic.
 */
export function overlapPosts(query: string, posts: OwnPost[], n = 5): OwnPost[] {
  if (n <= 0 || !query.trim()) return [];
  const idx = indexPosts(query, posts);
  if (!idx || !idx.qSize) return [];
  return rankOverlap(idx.scored, n, idx.cos);
}

/** Single-pass split: off-topic voice samples (falling back to closest if every post overlaps) + topically overlapping posts. */
export function splitPosts(query: string, posts: OwnPost[], n = 5): { voiceSamples: OwnPost[]; alreadyPosted: OwnPost[] } {
  if (n <= 0) return { voiceSamples: [], alreadyPosted: [] };
  const idx = indexPosts(query, posts);
  if (!idx) return { voiceSamples: [], alreadyPosted: [] };
  const voice = rankVoiceSamples(idx.scored, n, idx.cos);
  return {
    voiceSamples: voice.length ? voice : idx.qSize ? rankClosest(idx.scored, n, idx.cos) : [],
    alreadyPosted: idx.qSize ? rankOverlap(idx.scored, n, idx.cos) : [],
  };
}

function docKeysOf(p: EditPair): string[] {
  const keys: string[] = [];
  const title = p.docTitle.trim().toLowerCase();
  if (title) keys.push(`t:${title}`);
  const colon = p.key.indexOf(":");
  if (colon > 0) keys.push(`id:${p.key.slice(0, colon)}`);
  return keys;
}

export function closestPairs(query: string, pairs: EditPair[], n: number): EditPair[] {
  if (!pairs.length || n <= 0) return [];
  const corpus = pairs.map((p) => (p.to.trim() ? `${p.to}\n${p.from}` : p.from));
  const { vec, cos } = tfidf(corpus);
  const q = query.trim() ? vec(query) : new Map<string, number>();
  const refAt = Math.max(...pairs.map((p) => p.at));

  const items = pairs.map((p) => {
    const hasTo = Boolean(p.to.trim());
    const vFrom = vec(p.from);
    const vTo = hasTo ? vec(p.to) : vFrom;
    const sim = q.size ? (hasTo ? 0.75 * cos(q, vTo) + 0.25 * cos(q, vFrom) : cos(q, vFrom)) : 0;
    const ageDays = Math.max(0, (refAt - p.at) / DAY);
    const recency = 1 / (1 + ageDays / RECENCY_HALF_DAYS);
    return { p, v: vTo, sim, score: sim * recency, docKeys: docKeysOf(p) };
  });

  const picked: typeof items = [];
  const seenDocs = new Set<string>();
  const canPick = (x: (typeof items)[number]) =>
    !x.docKeys.some((k) => seenDocs.has(k)) && !picked.some((o) => cos(o.v, x.v) > SAME_PAIR);
  const take = (x: (typeof items)[number]) => {
    picked.push(x);
    for (const k of x.docKeys) seenDocs.add(k);
  };

  const near = items.filter((x) => x.sim >= MIN_SIM).sort((a, b) => b.score - a.score || b.p.at - a.p.at);
  for (const x of near) {
    if (picked.length >= n) break;
    if (canPick(x)) take(x);
  }

  if (picked.length < n) {
    const newest = [...items].sort((a, b) => b.p.at - a.p.at);
    for (const x of newest) {
      if (picked.length >= n) break;
      if (canPick(x)) take(x);
    }
  }

  return picked.map((x) => x.p);
}
