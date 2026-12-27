/**
 * Which of the author's posts a Workshop session became. The tf-idf of the Mac relay's script matcher, plus what only the server knows: a post can't be
 * older than its session, and one post belongs to one session. Only a clear match links; a pasted link
 * (`postedFromUrl`) covers the rest.
 */
import { FIND_STOP } from "../instagram/find";
import type { OwnPost } from "./folder";
import type { Posting, SessionMeta } from "./types";

const MATCH = 0.4; // cosine of the pieces' words against the post's, as the Mac relay
const MARGIN = 0.08; // ahead of the next post by this much, or it's a tie
const DAY = 86_400_000;

const STOP = new Set([
  ...FIND_STOP,
  "cant", "wont", "didnt", "doesnt", "isnt", "arent", "wasnt", "werent",
  "youre", "theyre", "were", "youve", "weve", "theyve", "thats", "theres",
  "whats", "whos", "youll", "ill", "youd", "been", "being", "very", "much",
  "into", "onto", "here", "where", "while", "because", "through", "between",
]);

function collapseDouble(s: string): string {
  const last = s[s.length - 1];
  if (s.length >= 3 && last === s[s.length - 2] && last !== "l" && last !== "s") {
    return s.slice(0, -1);
  }
  return s;
}

/** Light English suffix stemmer (stem >= 3 chars): -ing, -ed, -ly, -ies, -es, -s. */
function stemWord(word: string): string {
  let s = word;
  if (s.length >= 6 && s.endsWith("ing")) s = collapseDouble(s.slice(0, -3));
  else if (s.length >= 5 && s.endsWith("ed") && !s.endsWith("eed")) s = collapseDouble(s.slice(0, -2));
  else if (s.length >= 6 && s.endsWith("ily")) s = `${s.slice(0, -3)}y`;
  else if (s.length >= 5 && s.endsWith("ly")) s = collapseDouble(s.slice(0, -2));
  if (s.length >= 5 && s.endsWith("ies")) s = `${s.slice(0, -3)}y`;
  else if (s.length >= 5 && s.endsWith("sses")) s = s.slice(0, -2);
  else if (s.length >= 5 && /(s|x|z|ch|sh)es$/.test(s)) s = s.slice(0, -2);
  else if (s.length >= 4 && s.endsWith("s") && !s.endsWith("ss") && !s.endsWith("us") && !s.endsWith("is")) s = s.slice(0, -1);
  return s;
}

/** Unicode-aware tokenization: normalizes curly apostrophes, strips stopwords, keeps >= 2-char tokens, lightly stems. */
export function tokenizeWords(s: string): string[] {
  const normalized = s
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/'s\b/g, "")
    .replace(/(?<=[\p{L}\p{N}])'(?=[\p{L}\p{N}])/gu, "");
  const raw = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
  const out: string[] = [];
  for (const tok of raw) {
    if (tok.length < 2 || STOP.has(tok)) continue;
    const stemmed = stemWord(tok);
    if (stemmed.length < 2 || STOP.has(stemmed)) continue;
    out.push(stemmed);
  }
  return out;
}

const stripComments = (md: string) => md.replace(/(?:^|\n)## Comments\b[\s\S]*$/i, "");
const stripTimestamp = (s: string) => s.replace(/\[\d{1,2}:\d{2}(?::\d{2})?\]\s*/g, "").trim();

/** Strip markdown boilerplate, URLs, timestamps, and audience comments from a library post pack. */
export function cleanPostMarkdown(md: string, opts?: { skipCaption?: boolean; skipSummary?: boolean }): string {
  const out: string[] = [];
  let inCaption = false;
  for (const raw of stripComments(md).split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (/^##\s+Caption\b/i.test(line)) {
      inCaption = true;
      continue;
    }
    if (/^#{1,6}\s/.test(line)) {
      inCaption = false;
      continue;
    }
    if (inCaption && opts?.skipCaption) continue;
    if (/^(?:Source|Published|Numbers):/i.test(line)) continue;
    if (opts?.skipSummary && /^(?:Idea|Takeaway|Description|Slide caption):/i.test(line)) continue;
    if (/^(?:Transcript|On-screen text(?:\s*\([^)]*\))?):\s*$/i.test(line)) continue;
    if (/^_No caption\._$/i.test(line) || /^_\[Source shortened/.test(line)) continue;
    const cleaned = stripTimestamp(
      line
        .replace(/^(?:Idea|Takeaway|Hook|Slide caption|Description):\s*/i, "")
        .replace(/https?:\/\/\S+/gi, ""),
    );
    if (cleaned) out.push(cleaned);
  }
  return out.join("\n");
}

/** First non-header spoken/transcript line from a library post's markdown (for reels without carousel slides). */
export function markdownOpening(md: string): string {
  const lines = stripComments(md).split("\n").map((l) => l.trim());
  const firstAfter = (marker: RegExp): string | undefined => {
    for (let i = 0; i < lines.length; i++) {
      if (!marker.test(lines[i]!)) continue;
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j]!;
        if (!next) continue;
        if (/^#{1,6}\s/.test(next)) break;
        const cleaned = stripTimestamp(next);
        if (cleaned) return cleaned;
      }
    }
    return undefined;
  };
  const transcript = firstAfter(/^Transcript:\s*$/i);
  if (transcript) return transcript;
  const hook = lines.find((l) => /^Hook:\s*\S/i.test(l));
  if (hook) return hook.replace(/^Hook:\s*/i, "").trim();
  const onScreen = firstAfter(/^On-screen text(?:\s*\([^)]*\))?:\s*$/i);
  if (onScreen) return onScreen;
  return cleanPostMarkdown(md, { skipCaption: true, skipSummary: true }).split("\n", 1)[0] ?? "";
}

/** Clean author-written text of a post (slides, reel transcript/hook, or caption — no pack headers, summaries, or comments). */
export const postText = (p: OwnPost) => {
  const caption = (p.item.caption ?? p.item.captionPreview ?? "").trim();
  const slides = p.slides?.join("\n").trim();
  if (slides) return slides;
  const md = p.markdown ? cleanPostMarkdown(p.markdown, { skipCaption: Boolean(caption), skipSummary: true }) : "";
  return md || caption;
};

/** A post's words for search indexing: slide text, reel transcript / library pack markdown, and caption. */
export const postWords = (p: OwnPost) => {
  const caption = (p.item.caption ?? p.item.captionPreview ?? "").trim();
  const md = p.markdown ? cleanPostMarkdown(p.markdown, { skipCaption: Boolean(caption) }) : "";
  return [...(p.slides ?? []), md, caption].filter((s) => s && s.trim()).join("\n");
};

export interface Candidate {
  meta: Pick<SessionMeta, "id" | "createdAt" | "postedNot">;
  /** the pieces' blocks, descriptions and pinned comments */
  text: string;
}

/** Smooth TF-IDF over `corpus`: `df` is computed strictly over `corpus`, and `vec(s)` is OOV-safe for external queries. */
export function tfidf(corpus: string[]) {
  const N = corpus.length;
  const df = new Map<string, number>();
  for (const t of corpus) {
    for (const w of new Set(tokenizeWords(t))) df.set(w, (df.get(w) ?? 0) + 1);
  }
  const vec = (s: string) => {
    const tf = new Map<string, number>();
    for (const w of tokenizeWords(s)) tf.set(w, (tf.get(w) ?? 0) + 1);
    const v = new Map<string, number>();
    for (const [w, n] of tf) {
      const idf = Math.log((N + 1) / ((df.get(w) ?? 0) + 1)) + 1;
      v.set(w, (1 + Math.log(n)) * idf);
    }
    const z = Math.sqrt([...v.values()].reduce((a, x) => a + x * x, 0)) || 1;
    for (const [w, x] of v) v.set(w, x / z);
    return v;
  };
  const cos = (a: Map<string, number>, b: Map<string, number>) => {
    if (!a.size || !b.size) return 0;
    const [small, big] = a.size <= b.size ? [a, b] : [b, a];
    let dot = 0;
    for (const [w, x] of small) {
      const y = big.get(w);
      if (y) dot += x * y;
    }
    return dot;
  };
  return { vec, cos };
}

/** Each candidate's post when the match is clear, newest sessions first so a remake doesn't take its original's post. */
export function matchPosted(candidates: Candidate[], posts: OwnPost[], taken = new Set<string>()): Map<string, OwnPost> {
  // All posts contribute to IDF, but only eligible posts need a vector.
  const words = posts.map(postWords);
  const { vec, cos } = tfidf(words);
  const vectors: Map<string, number>[] = [];
  const out = new Map<string, OwnPost>();
  for (const c of [...candidates].sort((a, b) => b.meta.createdAt - a.meta.createdAt)) {
    const v = vec(c.text);
    const scored = [];
    for (let i = 0; i < posts.length; i++) {
      const p = posts[i]!;
      const { takenAt, shortcode } = p.item;
      if (takenAt >= c.meta.createdAt - DAY && !taken.has(shortcode) && !c.meta.postedNot?.includes(shortcode)) {
        const vector = vectors[i] ??= vec(words[i]!);
        scored.push({ p, s: cos(v, vector) });
      }
    }
    scored.sort((a, b) => b.s - a.s);
    const [best, next] = scored;
    if (best && best.s >= MATCH && (!next || best.s - next.s >= MARGIN)) {
      out.set(c.meta.id, best.p);
      taken.add(best.p.item.shortcode);
    }
  }
  return out;
}

/**
 * The posts a finished piece most likely became: those whose words clearly match `text` (its post description) first,
 * then the newest. `taken` are links already used: a post in one of them is not offered again.
 */
export function likelyPosts(text: string, posts: OwnPost[], taken: string[] = [], max = 4): Array<{ post: OwnPost; match: boolean }> {
  const open = posts.filter((p) => !taken.some((u) => u.includes(p.item.shortcode)));
  if (!tokenizeWords(text).length) {
    return open.sort((a, b) => b.item.takenAt - a.item.takenAt).slice(0, max).map((post) => ({ post, match: false }));
  }
  const words = open.map(postWords);
  const { vec, cos } = tfidf(words);
  const tv = vec(text);
  const scored = open.map((post, i) => ({ post, s: cos(vec(words[i]!), tv) }));
  const best = scored.filter((x) => x.s >= MATCH).sort((a, b) => b.s - a.s).slice(0, 2);
  const newest = scored.filter((x) => !best.includes(x)).sort((a, b) => b.post.item.takenAt - a.post.item.takenAt);
  return [...best, ...newest].slice(0, max).map(({ post, s }) => ({ post, match: s >= MATCH }));
}

/** A session's postings: its list, or (saved before the list existed) the one `posted`. */
export function postingsOf(m: Pick<SessionMeta, "postings" | "posted">): Posting[] {
  return m.postings ?? (m.posted ? [m.posted] : []);
}

/** Sets the list and keeps `posted` the first of it (readers that know one post still work). */
export function setPostings(m: Pick<SessionMeta, "postings" | "posted">, postings: Posting[]): void {
  if (postings.length) {
    m.postings = postings;
    m.posted = postings[0];
  } else {
    delete m.postings;
    delete m.posted;
  }
}

/**
 * The sessions a shared own-post link could be, for the phone to pick from: not shelved, not one the author marked "not this
 * post", and not already holding this post. A session that already has other posts stays a candidate, on purpose: one session
 * can be several posts (one per version), so a second post can be linked to it. The auto-matcher (matchPosted) is stricter and
 * only offers sessions with no post yet.
 */
export function linkCandidates(metas: SessionMeta[], shortcode: string): SessionMeta[] {
  return metas.filter((m) => m.status !== "shelved" && !m.postedNot?.includes(shortcode) && !postingsOf(m).some((p) => p.shortcode === shortcode));
}

function stableShortcode(prefix: string, canonical: string): string {
  // Deterministic 12-hex-char digest using FNV-1a double 32-bit hash (safe for /[\w-]{5,}/ without async crypto)
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < canonical.length; i++) {
    const c = canonical.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  const hex = `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
  return `${prefix}-${hex.slice(0, 12)}`;
}

const KNOWN_SOCIAL_HOSTS = /(?:^|\.)(?:instagram\.com|youtube\.com|youtu\.be|tiktok\.com|x\.com|twitter\.com|linkedin\.com|substack\.com)$/i;

/** The published piece a pasted link points at: Instagram, YouTube, TikTok, LinkedIn, X/Twitter, Substack, or any generic HTTPS URL. */
export function postedFromUrl(raw: string): { shortcode: string; url: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  // Instagram (with or without scheme)
  const ig = trimmed.match(/^(?:https?:\/\/)?(?:www\.|m\.)?instagram\.com\/(?:[\w.]+\/)?(?:p|reel|reels|tv)\/([\w-]{5,})/i);
  if (ig) return { shortcode: ig[1]!, url: `https://www.instagram.com/p/${ig[1]!}/` };

  // YouTube (watch, shorts, live, embed, youtu.be)
  const yt =
    trimmed.match(/^(?:https?:\/\/)?(?:www\.|m\.|music\.)?youtube\.com\/(?:watch\?(?:[^#]*&)?v=|shorts\/|live\/|embed\/)([\w-]{6,20})/i) ??
    trimmed.match(/^(?:https?:\/\/)?(?:www\.)?youtu\.be\/([\w-]{6,20})/i);
  if (yt) return { shortcode: `yt-${yt[1]!}`, url: `https://www.youtube.com/watch?v=${yt[1]!}` };

  // TikTok
  const ttVideo = trimmed.match(/^(?:https?:\/\/)?(?:www\.|m\.)?tiktok\.com\/@[\w.-]+\/(?:video|photo)\/(\d{5,})/i);
  if (ttVideo) {
    const clean = (trimmed.startsWith("http") ? trimmed : `https://${trimmed}`).split(/[?#]/)[0]!;
    return { shortcode: `tt-${ttVideo[1]!}`, url: clean };
  }
  const ttShort = trimmed.match(/^(?:https?:\/\/)?(?:vm|vt)\.tiktok\.com\/([\w-]{5,})/i);
  if (ttShort) return { shortcode: `tt-${ttShort[1]!}`, url: `https://vm.tiktok.com/${ttShort[1]!}/` };

  // X / Twitter
  const x = trimmed.match(/^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/([\w.-]+)\/status\/(\d{5,})/i);
  if (x) return { shortcode: `x-${x[2]!}`, url: `https://x.com/${x[1]!}/status/${x[2]!}` };

  // LinkedIn (posts, feed/update, pulse)
  const li = trimmed.match(/^(?:https?:\/\/)?(?:www\.|m\.)?linkedin\.com\/(?:posts|feed\/update|pulse)\/([^?#\s]+)/i);
  if (li) {
    const clean = `https://www.linkedin.com/${trimmed.replace(/^(?:https?:\/\/)?(?:www\.|m\.)?linkedin\.com\//i, "").split(/[?#]/)[0]!.replace(/\/+$/, "")}`;
    return { shortcode: stableShortcode("li", clean), url: clean };
  }

  // Substack (*.substack.com/p/slug)
  const sub = trimmed.match(/^(?:https?:\/\/)?([a-z0-9-]+\.substack\.com\/p\/[^?#\s/]+)/i);
  if (sub) {
    const clean = `https://${sub[1]!.toLowerCase()}`;
    return { shortcode: stableShortcode("sub", clean), url: clean };
  }

  // Generic HTTPS URL (must have explicit https://, a domain with dot, a non-root path, and not be an unmatched social profile root)
  if (!/^https:\/\//i.test(trimmed)) return null;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || !u.hostname.includes(".")) return null;
  if (KNOWN_SOCIAL_HOSTS.test(u.hostname)) return null;
  const pathClean = u.pathname.replace(/\/+$/, "");
  if (!pathClean || pathClean === "/") return null;
  const canonical = `${u.origin}${pathClean}${u.search}`;
  return { shortcode: stableShortcode("web", canonical), url: canonical };
}
