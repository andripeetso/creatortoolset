import type { Context } from "hono";
import { even, MEMORY_QUOTE_MIN, tidy } from "../../contracts/memory";
import { foundIn, pastedInChat, saidInChat, workspaceInChat } from "../assistant";
import { jobTurn, type AuthVars } from "../auth";

/** The answer's header that says a style's text was taken from the person's pasted text (the tool tells the AI, which tells them). */
export const WORDS_FROM = "x-ct-words-from";

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "your", "their", "have", "will",
  "are", "was", "were", "not", "but", "all", "any", "can", "you", "our", "out", "use", "one",
  "more", "when", "what", "make", "keep", "like", "just", "only", "also", "very", "than", "then",
  "them", "they", "each", "some", "over", "such", "does", "should", "would", "could", "about",
]);

function contentTokens(text: string): string[] {
  return [...new Set(
    even(text)
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !STOPWORDS.has(w)),
  )];
}

/** Explicit user request asking the assistant to synthesize, distill, summarize, or combine chat/workspace context. */
const SYNTHESIS_ASK = /\b(synthesi[sz]e|distill|summari[sz]e|condense|clean up|combine|merge|turn (?:this|these|our|my|it) into|from (?:my|our|the) (?:workspace|docs?|context|brand|chat|discussion))\b/i;

function overlapCount(tokens: readonly string[], corpus: ReadonlySet<string>): number {
  let hits = 0;
  for (const t of tokens) if (corpus.has(t)) hits++;
  return hits;
}

function isGroundedIn(sent: string, sources: readonly string[], minRatio: number, minHits: number): boolean {
  const sentTokens = contentTokens(sent);
  if (sentTokens.length < minHits) return false;
  const corpus = new Set(sources.flatMap((s) => contentTokens(s)));
  if (!corpus.size) return false;
  const hits = overlapCount(sentTokens, corpus);
  return hits >= minHits && hits / sentTokens.length >= minRatio;
}

/**
 * Whether the person typed `text` in the chat a reply is being written in: a phrase held to what a style's own text is
 * held to above (saidInChat, foundIn, at least the shortest quote), or the whole of a shorter message of theirs ("ok").
 * Never a paste. An approval the assistant made in that chat teaches the edit's style only with such words (finished.ts).
 */
export function typedIn(username: string, turn: string, text: string): boolean {
  const t = tidy(text);
  if (!t) return false;
  return (saidInChat(username, turn) ?? []).some((m) => (t.length >= MEMORY_QUOTE_MIN ? !!foundIn(t, m.text) : even(m.text) === even(t)));
}

/**
 * Guard on assistant-submitted style notes / animation briefs (job token `ctj_…`):
 * - Always allows direct user/API-key saves (not `ctj_…`).
 * - Always refuses unattended / scheduled runs (`saidInChat === null`) and single-word fragments (`< MEMORY_QUOTE_MIN`).
 * - Exact match in user's typed messages (`said`) or current turn's pastes (`pasted`): preserves user wording (and sets `WORDS_FROM: "pasted"` when from paste).
 * - Clean synthesis/distillation: allows combining multiple verbatim user/pasted lines from this chat, distilling saved workspace context docs, or synthesizing chat/paste/workspace context when the user explicitly asks to synthesize/distill/summarize/combine it (grounded lexically in those sources).
 * - Still refuses ungrounded AI inventions, tool answers, earlier AI replies, page highlights, choice-button presses, or words from other chats.
 * Returns `true` when refused, `false` when allowed.
 */
export function notTyped(c: Context<{ Variables: AuthVars }>, b: Record<string, unknown>, keys: string[]): boolean {
  const auth = c.req.header("authorization");
  if (!/^Bearer ctj_/.test(auth ?? "")) return false;
  const user = c.get("user").username;
  const turn = jobTurn(auth) ?? "";
  const rawSaid = saidInChat(user, turn);
  const said = (rawSaid ?? []).map((m) => m.text);
  const pasted = pastedInChat(user, turn) ?? [];
  const workspace = workspaceInChat(user, turn);
  const askedSynthesis = said.some((s) => SYNTHESIS_ASK.test(s));
  for (const k of keys) {
    const sent = b[k];
    if (typeof sent !== "string" || !sent.trim()) continue;
    if (rawSaid === null) return true;
    const long = tidy(sent).length >= MEMORY_QUOTE_MIN;
    if (!long) return true;
    const typed = said.map((t) => foundIn(sent, t)).find((t) => !!t);
    if (typed) {
      b[k] = typed;
      continue;
    }
    const fromPaste = pasted.map((t) => foundIn(sent, t)).find((t) => !!t);
    if (fromPaste) {
      b[k] = fromPaste;
      c.header(WORDS_FROM, "pasted");
      continue;
    }
    // Multi-line synthesis where each line is a verbatim user-typed or pasted phrase from this chat
    const lines = sent.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length >= 2) {
      let usedPaste = false;
      const matched: string[] = [];
      let allMatched = true;
      for (const line of lines) {
        if (tidy(line).length < MEMORY_QUOTE_MIN) { allMatched = false; break; }
        const mTyped = said.map((t) => foundIn(line, t)).find((t) => !!t);
        if (mTyped) { matched.push(mTyped); continue; }
        const mPaste = pasted.map((t) => foundIn(line, t)).find((t) => !!t);
        if (mPaste) { matched.push(mPaste); usedPaste = true; continue; }
        allMatched = false;
        break;
      }
      if (allMatched && matched.length === lines.length) {
        b[k] = matched.join("\n");
        if (usedPaste) c.header(WORDS_FROM, "pasted");
        continue;
      }
    }
    // Workspace context quote or clean distillation grounded in saved workspace docs
    if (workspace) {
      if (foundIn(sent, workspace)) continue;
      const wsCorpus = new Set(contentTokens(workspace));
      const sentTokens = contentTokens(sent);
      if (overlapCount(sentTokens, wsCorpus) >= 2 && isGroundedIn(sent, [workspace, ...said, ...pasted], 0.55, 3)) {
        continue;
      }
    }
    // Explicit user request to synthesize/distill/summarize/combine chat, paste, or workspace context
    if (askedSynthesis && isGroundedIn(sent, [...said, ...pasted, ...(workspace ? [workspace] : [])], 0.5, 3)) {
      continue;
    }
    return true;
  }
  return false;
}
