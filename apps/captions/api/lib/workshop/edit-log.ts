import { even, foundIn } from "../../../contracts/memory";
import type { Document } from "./types";

/**
 * The author's rewrites of the AI's text, kept for good. A document only
 * remembers its last few edits; this keeps every pair (what the AI wrote → what
 * the author made it) across sessions, so the next writer sees how the author rewrites: the
 * joins, the brackets, the emoji headers, what the author cuts. Evidence, not rules.
 */

export interface EditPair {
  /** docId:blockId:start of the AI text: a later save of the same rewrite replaces it. */
  key: string;
  kind: "description" | "pinned" | "hook" | "slide" | "script";
  docKind: Document["kind"];
  docTitle: string;
  from: string;
  to: string;
  at: number;
  /** the Workshop project it was written in; missing on pairs from before projects were kept apart */
  projectId?: string;
}

export const EDIT_LOG_MAX = 300;
const PAIR_MAX_CHARS = 900;
const RENDER_MAX_CHARS = 3_500;
const EDITS_FILE_LONG = 1_200;

/** What the author's version is when the author cut the AI's text out. */
const CUT = "(cut)";

const kindOf = (blockId: string, docKind: Document["kind"]): EditPair["kind"] =>
  blockId === "caption" ? "description" : blockId === "pinned" ? "pinned" : /^h\d/.test(blockId) ? "hook" : docKind === "reel" ? "script" : "slide";

export const wordTokens = (s: string): string[] =>
  s
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .match(/[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu) ?? [];

/** Word-level edit distance (substitutions + insertions + deletions), trimmed for speed. */
function wordEditDistance(a: string[], b: string[]): number {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  const m = a.length - s - e;
  const n = b.length - s - e;
  if (!m) return n;
  if (!n) return m;
  if (m * n > 200_000) {
    const counts = new Map<string, number>();
    for (let i = s; i < a.length - e; i++) counts.set(a[i]!, (counts.get(a[i]!) ?? 0) + 1);
    let common = 0;
    for (let j = s; j < b.length - e; j++) {
      const c = counts.get(b[j]!) ?? 0;
      if (c > 0) {
        counts.set(b[j]!, c - 1);
        common++;
      }
    }
    return Math.max(m, n) - common;
  }
  let prev = new Uint32Array(n + 1);
  let curr = new Uint32Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ai = a[s + i - 1];
    for (let j = 1; j <= n; j++) {
      const cost = ai === b[s + j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n]!;
}

/** True when a rewrite changed enough words to teach style (not a typo or punctuation tweak). */
function isSubstantiveEdit(from: string, to: string): boolean {
  if (!to) return true; // pure cut of AI text
  const wa = wordTokens(from);
  const wb = wordTokens(to);
  const maxWords = Math.max(wa.length, wb.length);
  if (!maxWords) return false;
  const changed = wordEditDistance(wa, wb);
  if (changed >= 4) return true;
  return changed >= 2 && changed / maxWords >= 0.15;
}

/**
 * The document's rewrites of AI text as pairs; tiny typo or punctuation tweaks aren't worth keeping.
 * A pure cut of AI text is a pair with an empty `to` (shown as "(cut)"); the author's own removed text is not kept.
 */
export function pairsOf(doc: Pick<Document, "id" | "kind" | "title" | "userEdits">): EditPair[] {
  return (doc.userEdits ?? [])
    .filter((e) => e.fromAuthor === "ai" && e.from?.trim() && e.from.trim() !== (e.to ?? "").trim())
    .filter((e) => isSubstantiveEdit(e.from!.trim(), (e.to ?? "").trim()))
    .map((e) => ({
      key: `${doc.id}:${e.blockId}:${e.from!.trim().slice(0, 60)}`,
      kind: kindOf(e.blockId, doc.kind),
      docKind: doc.kind,
      docTitle: doc.title,
      from: e.from!.trim(),
      to: (e.to ?? "").trim(),
      at: e.at,
    }));
}

/** What the author sent with one chat message: what they typed, what they pasted, the lines of the piece they pointed at. */
export interface ChatSaid {
  text: string;
  pasted: string[];
  quotes: string[];
}

/**
 * Lines the author gave their own version of in a chat message, kept as pairs like a rewrite on the page (owner,
 * 2026-11-15: "will it actually remember this? because we don't do rules"). The writer names them (TurnPlan.theirs);
 * one is kept only when its line is the AI's text in a piece of this session that the author quoted or pointed at, and
 * their version stands word for word in what they typed or pasted. The writer's own wording is never the "after", and
 * a complaint with no version of theirs keeps nothing.
 */
export function chatPairs(
  proposed: Array<{ from: string; to: string }>,
  said: ChatSaid,
  pieces: Array<Pick<Document, "id" | "kind" | "title" | "blocks" | "hooks" | "caption">>,
  at: number,
): EditPair[] {
  const own = [said.text, ...said.pasted].join("\n\n");
  const out: EditPair[] = [];
  for (const p of proposed) {
    const pointed = foundIn(p.from, said.text) || said.quotes.some((q) => foundIn(q, p.from) || foundIn(p.from, q));
    const to = foundIn(p.to, own);
    if (!pointed || !to || to.split(" ").length < 3) continue;
    for (const doc of pieces) {
      const lines = [
        ...doc.blocks.filter((b) => b.author === "ai").map((b) => ({ text: b.text, kind: kindOf(b.id, doc.kind) })),
        ...(doc.hooks ?? []).filter((b) => b.author === "ai").map((b) => ({ text: b.text, kind: "hook" as const })),
        ...(doc.caption?.author === "ai" ? [{ text: doc.caption.text, kind: "description" as const }] : []),
      ];
      const line = lines.find((l) => foundIn(p.from, l.text));
      if (!line) continue;
      const from = foundIn(p.from, line.text)!;
      // their version must be theirs: not the piece's own words quoted back
      if (even(from) === even(to) || lines.some((l) => foundIn(to, l.text))) break;
      out.push({ key: `${doc.id}:chat:${from.slice(0, 60)}`, kind: line.kind, docKind: doc.kind, docTitle: doc.title, from, to, at });
      break;
    }
  }
  return out;
}

/**
 * Upsert pairs into the log (a later save of the same rewrite replaces it),
 * preserve chronological order by `at` ascending, and enforce EDIT_LOG_MAX per workspace.
 */
export function mergeLog(log: EditPair[], pairs: EditPair[]): EditPair[] {
  if (!pairs.length) return log;
  const byKey = new Map<string, EditPair>();
  for (const p of log) byKey.set(p.key, p);
  for (const p of pairs) byKey.set(p.key, p);

  const byWorkspace = new Map<string, EditPair[]>();
  for (const p of byKey.values()) {
    const ws = p.projectId ?? "";
    const list = byWorkspace.get(ws);
    if (list) list.push(p);
    else byWorkspace.set(ws, [p]);
  }

  const kept: EditPair[] = [];
  for (const list of byWorkspace.values()) {
    list.sort((a, b) => a.at - b.at);
    kept.push(...list.slice(-EDIT_LOG_MAX));
  }
  kept.sort((a, b) => a.at - b.at);
  return kept;
}

function clipText(s: string, max: number): string {
  if (s.length <= max) return s;
  if (max <= 1) return s.slice(0, max);
  const cut = s.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function splitUnits(from: string, to: string): { a: string[]; b: string[]; joiner: string } {
  const pa = from.split(/\n\s*\n+/).map((s) => s.trim()).filter(Boolean);
  const pb = to.split(/\n\s*\n+/).map((s) => s.trim()).filter(Boolean);
  if (pa.length > 1 || pb.length > 1) return { a: pa, b: pb, joiner: "\n\n" };
  const la = from.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  const lb = to.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  if (la.length > 1 || lb.length > 1) return { a: la, b: lb, joiner: "\n" };
  const sa = from.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  const sb = to.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  return { a: sa, b: sb, joiner: " " };
}

/** Extract only the changed paragraphs/sentences (plus at most 1 short unchanged context unit) within `maxChars`. */
function compactHunk(from: string, to: string, maxChars: number): { from: string; to: string } {
  if (!to) return { from: clipText(from, maxChars), to: "" };
  if (from.length + to.length <= maxChars) return { from, to };

  const { a, b, joiner } = splitUnits(from, to);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;

  const midA = a.slice(start, a.length - end);
  const midB = b.slice(start, b.length - end);

  // Within the changed middle span, drop unchanged interior units when both sides have multiple units.
  const outA: string[] = [];
  const outB: string[] = [];
  if (midA.length * midB.length > 0 && midA.length * midB.length <= 10_000) {
    const m = midA.length;
    const n = midB.length;
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i]![j] = midA[i] === midB[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
    const equalA = new Set<number>();
    const equalB = new Set<number>();
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        equalA.add(i);
        equalB.add(j);
        i++;
        j++;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        i++;
      } else {
        j++;
      }
    }
    let skippedA = false;
    for (let k = 0; k < m; k++) {
      if (equalA.has(k)) {
        skippedA = true;
      } else {
        if (skippedA && outA.length) outA.push("...");
        skippedA = false;
        outA.push(midA[k]!);
      }
    }
    let skippedB = false;
    for (let k = 0; k < n; k++) {
      if (equalB.has(k)) {
        skippedB = true;
      } else {
        if (skippedB && outB.length) outB.push("...");
        skippedB = false;
        outB.push(midB[k]!);
      }
    }
  } else {
    outA.push(...midA);
    outB.push(...midB);
  }

  // Include at most 1 short leading unchanged context unit if it fits easily.
  const sep = joiner === " " ? " ... " : `${joiner}...${joiner}`;
  const leadingCtx = start > 0 ? a[start - 1]! : undefined;
  let hFrom = outA.join(joiner);
  let hTo = outB.join(joiner);
  const useCtx = Boolean(leadingCtx && leadingCtx.length <= 120 && hFrom.length + hTo.length + leadingCtx.length * 2 + 20 <= maxChars);
  if (useCtx) {
    hFrom = `${start > 1 ? `...${joiner}` : ""}${leadingCtx}${hFrom ? `${joiner}${hFrom}` : ""}`;
    hTo = `${start > 1 ? `...${joiner}` : ""}${leadingCtx}${hTo ? `${joiner}${hTo}` : ""}`;
  } else if (start > 0) {
    hFrom = hFrom ? `...${joiner === " " ? " " : joiner}${hFrom}` : "...";
    hTo = hTo ? `...${joiner === " " ? " " : joiner}${hTo}` : "...";
  }
  if (end > 0) {
    hFrom = hFrom ? `${hFrom}${joiner === " " ? " " : joiner}...` : "...";
    hTo = hTo ? `${hTo}${joiner === " " ? " " : joiner}...` : "...";
  }
  // Collapse accidental repeated ellipsis joins
  hFrom = hFrom.replace(new RegExp(`(?:${sep.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}){2,}`, "g"), sep);
  hTo = hTo.replace(new RegExp(`(?:${sep.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}){2,}`, "g"), sep);

  if (hFrom.length + hTo.length > maxChars) {
    const fromBudget = Math.min(hFrom.length, Math.max(Math.floor(maxChars / 2), maxChars - hTo.length));
    const toBudget = Math.max(1, maxChars - fromBudget);
    hFrom = clipText(hFrom, fromBudget);
    hTo = clipText(hTo, toBudget);
  }
  return { from: hFrom, to: hTo };
}

/** For the writer: compact style-diff hunks of the author's rewrites closest to the piece, capped for prompt budget. */
export function renderPairs(pairs: EditPair[], what: string): string {
  if (!pairs.length) return "";
  const header = `How the author rewrote the AI's ${what} (style diffs only — study how they phrased, tightened, or cut; never reuse the old topics or facts):`;
  const blocks: string[] = [];
  let total = header.length + 4; // header + trailing "\n---"
  for (const p of pairs) {
    const { from, to } = compactHunk(p.from, p.to, PAIR_MAX_CHARS);
    const entry = `--- AI wrote:\n${from}\n--- The author made it:\n${to || CUT}`;
    const added = entry.length + (blocks.length ? 2 : 1);
    if (blocks.length > 0 && total + added > RENDER_MAX_CHARS) break;
    blocks.push(entry);
    total += added;
  }
  return `${header}\n${blocks.join("\n\n")}\n---`;
}

function tokenJaccard(a: string, b: string): number {
  const sa = new Set(wordTokens(a));
  const sb = new Set(wordTokens(b));
  if (!sa.size && !sb.size) return 1;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter++;
  const union = sa.size + sb.size - inter;
  return union ? inter / union : 0;
}

function sameDocBlock(p: EditPair): string {
  const parts = p.key.split(":");
  if (parts.length >= 2 && parts[0] && parts[1]) return `${parts[0]}:${parts[1]}`;
  return `${p.docTitle.trim().toLowerCase()}:${p.kind}`;
}

/** my-edits/INDEX.md in the Mac folder: deduplicated rewrites, newest first, with compact excerpts for very long small diffs. */
export function editsFile(log: EditPair[]): string {
  const label: Record<EditPair["kind"], string> = { description: "Post description", pinned: "Pinned comment", hook: "Hook", slide: "Slide", script: "Script" };
  const deduped: EditPair[] = [];
  const seenByGroup = new Map<string, EditPair[]>();
  for (const p of [...log].reverse()) {
    const group = sameDocBlock(p);
    const prior = seenByGroup.get(group) ?? [];
    const dup = prior.some((q) => {
      if (p.to && q.to && even(p.to) === even(q.to)) return true;
      const bodyA = p.to || p.from;
      const bodyB = q.to || q.from;
      return tokenJaccard(bodyA, bodyB) >= 0.8 && tokenJaccard(p.from, q.from) >= 0.8;
    });
    if (dup) continue;
    prior.push(p);
    seenByGroup.set(group, prior);
    deduped.push(p);
  }

  return [
    `# How the author rewrote the AI's text (${deduped.length}), newest first`,
    "",
    "Each one is what the AI wrote and what the author turned it into. Their version is how they want it said.",
    "",
    ...deduped.map((p) => {
      let from = p.from;
      let to = p.to;
      if (to && from.length + to.length > EDITS_FILE_LONG) {
        const wa = wordTokens(from);
        const wb = wordTokens(to);
        const maxWords = Math.max(wa.length, wb.length);
        if (maxWords > 0 && wordEditDistance(wa, wb) / maxWords < 0.5) {
          ({ from, to } = compactHunk(from, to, EDITS_FILE_LONG));
        }
      }
      return `## ${label[p.kind]} · ${p.docTitle} · ${new Date(p.at).toISOString().slice(0, 10)}\n\nAI wrote:\n\n${from}\n\nThe author made it:\n\n${to || CUT}\n`;
    }),
  ].join("\n");
}
