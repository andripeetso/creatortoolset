import { cosine, hashEmbed, tokenize } from "./embed";
import type { PostKind } from "./types";

export type DupKind = "repost" | "variation";

export interface DupMember {
  shortcode: string;
  captionPreview?: string;
  caption?: string;
  kind?: PostKind;
  postId?: string;
}

export interface LibraryDupHit {
  postId: string;
  username: string;
  shortcode: string;
  score: number;
  kind: DupKind;
}

export interface DupCluster {
  kind: DupKind;
  score: number;
  members: DupMember[];
  libraryHits: LibraryDupHit[];
}

const MIN_CAPTION = 12;
/** Short hooks and CTAs match too many reels if we treat them as 1:1 copies. */
const EXACT_MIN = 40;
const REPOST_MIN = 0.9;
const VARIATION_MIN = 0.72;

export function normalizeCaption(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^\p{L}\p{N}\s#]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function captionOf(m: DupMember): string {
  return (m.caption || m.captionPreview || "").trim();
}

/**
 * One caption's working forms, made once per detectReposts call: a catalog is compared pair by pair, and making them
 * again for every pair took seconds on a few hundred posts (and held the whole server while it ran).
 */
type Prepared = { text: string; vector?: number[]; words?: Set<string> };
type Memo = Map<string, Prepared>;

function prepared(raw: string, memo?: Memo): Prepared {
  let p = memo?.get(raw);
  if (!p) {
    p = { text: normalizeCaption(raw) };
    memo?.set(raw, p);
  }
  return p;
}

function jaccard(sa: Set<string>, sb: Set<string>): number {
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter++;
  return inter / (sa.size + sb.size - inter);
}

function exactOnly(kind?: PostKind): boolean {
  return !kind || kind === "reel";
}

/** Reels recycle similar hooks; only identical captions count. Mixed kinds are a Reel version of the same post, not a repost. */
export function pairMode(a?: PostKind, b?: PostKind): "skip" | "exact" | "fuzzy" {
  if (a && b && a !== b) return "skip";
  if (exactOnly(a) || exactOnly(b)) return "exact";
  return "fuzzy";
}

export function pairScore(
  a: string,
  b: string,
  mode: "exact" | "fuzzy" = "fuzzy",
  memo?: Memo,
): { score: number; kind?: DupKind } {
  const pa = prepared(a, memo);
  const pb = prepared(b, memo);
  const na = pa.text;
  const nb = pb.text;
  if (na.length < MIN_CAPTION || nb.length < MIN_CAPTION) return { score: 0 };
  if (na === nb) return na.length >= EXACT_MIN ? { score: 1, kind: "repost" } : { score: 0 };
  if (mode === "exact") return { score: 0 };
  for (const p of [pa, pb]) {
    p.vector ??= hashEmbed(p.text);
    p.words ??= new Set(tokenize(p.text));
  }
  const score = Math.max(cosine(pa.vector!, pb.vector!), jaccard(pa.words!, pb.words!));
  if (score >= REPOST_MIN) return { score, kind: "repost" };
  if (score >= VARIATION_MIN) return { score, kind: "variation" };
  return { score };
}

function roundScore(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Keep input order within each bucket: both cluster scores and tied library hits depend on it. */
function candidatesFor<T>(rows: T[], caption: (row: T) => string, memo: Memo) {
  let byCaption: Map<string, T[]> | undefined;
  return (member: DupMember): T[] => {
    if (!exactOnly(member.kind)) return rows;
    const text = prepared(captionOf(member), memo).text;
    if (text.length < EXACT_MIN) return [];
    if (!byCaption) {
      byCaption = new Map();
      for (const row of rows) {
        const key = prepared(caption(row), memo).text;
        if (key.length < EXACT_MIN) continue;
        const bucket = byCaption.get(key);
        if (bucket) bucket.push(row);
        else byCaption.set(key, [row]);
      }
    }
    return byCaption.get(text) ?? [];
  };
}

type LibraryPost = { id: string; shortcode: string; caption: string; username: string; kind?: PostKind };

function libraryHitsFor(
  members: DupMember[],
  candidates: (member: DupMember) => LibraryPost[],
  memo: Memo,
): LibraryDupHit[] {
  const hits: LibraryDupHit[] = [];
  const seen = new Set<string>();
  // An exact-only cluster shares one caption. After its first member, only a missing kind
  // can add hits (it can also match posts and carousels).
  if (members.length > 1 && members.every((m) => exactOnly(m.kind))) {
    const first = members[0]!;
    const unknown = members.find((m) => !m.kind);
    members = first.kind && unknown ? [first, unknown] : [first];
  }
  for (const m of members) {
    const caption = captionOf(m);
    for (const p of candidates(m)) {
      if (seen.has(p.id)) continue;
      const mode = pairMode(m.kind, p.kind);
      if (mode === "skip") continue;
      const { score, kind } = pairScore(caption, p.caption, mode, memo);
      if (!kind) continue;
      seen.add(p.id);
      hits.push({
        postId: p.id,
        username: p.username,
        shortcode: p.shortcode,
        score: roundScore(score),
        kind,
      });
    }
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, 6);
}

export function detectReposts(catalog: DupMember[], library: LibraryPost[]): DupCluster[] {
  if (!catalog.length) return [];
  const memo: Memo = new Map();
  const indices = catalog.map((_, i) => i);
  const catalogCandidates = candidatesFor(indices, (i) => captionOf(catalog[i]!), memo);
  const parent = indices.slice();
  const find = (i: number): number => {
    if (parent[i] !== i) parent[i] = find(parent[i]!);
    return parent[i]!;
  };
  const rootMeta = new Map<number, { score: number; kind: DupKind }>();
  const allExact = catalog.every((m) => exactOnly(m.kind));
  for (let i = 0; i < catalog.length; i++) {
    // With no fuzzy pairs the first member already joined its entire caption bucket.
    if (allExact && parent[i] !== i) continue;
    const a = catalog[i]!;
    for (const j of catalogCandidates(a)) {
      if (j <= i) continue;
      const b = catalog[j]!;
      const mode = pairMode(a.kind, b.kind);
      if (mode === "skip") continue;
      const { score, kind } = pairScore(captionOf(a), captionOf(b), mode, memo);
      if (!kind) continue;
      const ra = find(i);
      const rb = find(j);
      parent[rb] = ra;
      const root = find(i);
      const prev = rootMeta.get(root);
      if (!prev || kind === "repost" || score > prev.score) {
        rootMeta.set(root, { score, kind: prev?.kind === "repost" ? "repost" : kind });
      }
    }
  }

  const groups = new Map<number, number[]>();
  for (let i = 0; i < catalog.length; i++) {
    const r = find(i);
    const list = groups.get(r) ?? [];
    list.push(i);
    groups.set(r, list);
  }

  const catalogCodes = new Set(catalog.map((c) => c.shortcode));
  const libraryCandidates = candidatesFor(
    library.filter((p) => p.caption && !catalogCodes.has(p.shortcode)),
    (p) => p.caption,
    memo,
  );
  const clustered = new Set<string>();
  const clusters: DupCluster[] = [];

  for (const [root, idxs] of groups) {
    if (idxs.length < 2) continue;
    const meta = rootMeta.get(root) ?? { score: VARIATION_MIN, kind: "variation" as DupKind };
    const members = idxs.map((i) => catalog[i]!);
    for (const m of members) clustered.add(m.shortcode);
    clusters.push({
      kind: meta.kind,
      score: roundScore(meta.score),
      members,
      libraryHits: libraryHitsFor(members, libraryCandidates, memo),
    });
  }

  for (const m of catalog) {
    if (clustered.has(m.shortcode)) continue;
    const hits = libraryHitsFor([m], libraryCandidates, memo);
    if (!hits.length) continue;
    const top = hits[0]!;
    clusters.push({ kind: top.kind, score: top.score, members: [m], libraryHits: hits });
  }

  clusters.sort((a, b) => b.score - a.score || b.members.length - a.members.length);
  return clusters;
}
