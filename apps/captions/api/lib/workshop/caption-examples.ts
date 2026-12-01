import { keptPer1k, type OwnPost } from "./folder";
import type { Document } from "./types";

/** How many of the author's captions a caption turn reads. */
export const CAPTION_EXAMPLES = 8;
/** Preferred length for full captions; shorter ones are still used when fewer than CAPTION_EXAMPLES long captions exist. */
const MIN_CHARS = 120;
/** Floor for fallback short captions so empty/emoji-only stubs don't crowd out real captions. */
const MIN_SHORT_CHARS = 20;

export interface CaptionExamples {
  /** Their newest posted captions for this piece kind, each with its numbers (keptPer1k is 0 when there are none). */
  examples: Array<{ text: string; keptPer1k: number }>;
  /** Captions already saved on this session's other pieces: the same kind of text as the one being written. */
  saved?: string[];
  median: number;
  p90: number;
}

type Entry = { kind: OwnPost["item"]["kind"]; at: number; text: string; kept: number };

function pickFrom(pool: Entry[], limit: number): Entry[] {
  const newest = [...pool].sort((a, b) => b.at - a.at);
  const long = newest.filter((p) => p.text.length >= MIN_CHARS);
  if (long.length >= limit) return long.slice(0, limit);
  const short = newest.filter((p) => p.text.length >= MIN_SHORT_CHARS && p.text.length < MIN_CHARS);
  return [...long, ...short].slice(0, limit);
}

/**
 * The captions a caption turn reads as the author's voice.
 * Defaults to newest reel captions when `kind` is omitted; non-reel pieces prefer same-kind captions
 * (or all posts when no Instagram kind matches directly), falling back to valid shorter captions (< 120 chars)
 * when fewer than CAPTION_EXAMPLES long captions exist.
 * Undefined when the author has fewer than ten captions.
 */
export function captionExamplesFor(
  posts: OwnPost[],
  saved: string[] = [],
  kind?: Document["kind"],
): CaptionExamples | undefined {
  const all: Entry[] = posts.map((p) => ({
    kind: p.item.kind,
    at: p.item.takenAt,
    text: (p.item.caption ?? "").trim(),
    kept: keptPer1k(p.item) ?? 0,
  }));
  const allLengths = all.map((p) => p.text.length).filter((n) => n > 0).sort((a, b) => a - b);
  if (allLengths.length < 10) return undefined;

  const preferredKind: OwnPost["item"]["kind"] | undefined =
    kind === undefined || kind === "reel" ? "reel" : kind === "carousel" ? "carousel" : undefined;

  const preferred = preferredKind ? all.filter((p) => p.kind === preferredKind) : all;
  const kindLengths = preferred.map((p) => p.text.length).filter((n) => n > 0).sort((a, b) => a - b);
  const lengths = kind !== undefined && preferredKind && kindLengths.length >= 10 ? kindLengths : allLengths;
  const at = (q: number) => lengths[Math.min(lengths.length - 1, Math.floor(q * lengths.length))]!;

  let picked = pickFrom(preferred, CAPTION_EXAMPLES);
  if (preferredKind && picked.length < CAPTION_EXAMPLES && (kind !== undefined || picked.length === 0)) {
    const seen = new Set(picked);
    const rest = all.filter((p) => p.kind !== preferredKind && !seen.has(p));
    picked = [...picked, ...pickFrom(rest, CAPTION_EXAMPLES - picked.length)];
  }

  const examples = picked.map((p) => ({ text: p.text, keptPer1k: p.kept }));
  const others = saved.map((s) => s.trim()).filter(Boolean);
  return { examples, saved: others.length ? others : undefined, median: at(0.5), p90: at(0.9) };
}
