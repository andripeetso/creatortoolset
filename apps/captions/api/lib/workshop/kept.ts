import { wordTokens } from "./edit-log";
import { SESSION_FINISHED, type Document, type SessionMeta } from "./types";

/** Share of tokens kept from `from` into `to` (commonTokens / max(fromTokens, toTokens)), 0–1. */
function tokenRetention(from: string, to: string): number {
  const a = wordTokens(from);
  const b = wordTokens(to);
  const maxLen = Math.max(a.length, b.length);
  if (!maxLen) return 0;
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  const m = a.length - s - e;
  const n = b.length - s - e;
  let midCommon = 0;
  if (m > 0 && n > 0) {
    if (m * n <= 200_000) {
      let prev = new Uint32Array(n + 1);
      let curr = new Uint32Array(n + 1);
      for (let i = 1; i <= m; i++) {
        const ai = a[s + i - 1];
        for (let j = 1; j <= n; j++) {
          curr[j] = ai === b[s + j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, curr[j - 1]!);
        }
        [prev, curr] = [curr, prev];
        curr.fill(0);
      }
      midCommon = prev[n]!;
    } else {
      const counts = new Map<string, number>();
      for (let i = s; i < a.length - e; i++) counts.set(a[i]!, (counts.get(a[i]!) ?? 0) + 1);
      for (let j = s; j < b.length - e; j++) {
        const c = counts.get(b[j]!) ?? 0;
        if (c > 0) {
          counts.set(b[j]!, c - 1);
          midCommon++;
        }
      }
    }
  }
  return Math.min(1, (s + e + midCommon) / maxLen);
}

/**
 * How much of the AI's text the author kept. Untouched "ai" blocks count as 1.0, blocks written from scratch by
 * the author count as 0.0, and user-edited blocks that originally came from the AI (recorded in `doc.userEdits`
 * with `fromAuthor === "ai"`) count by token-level retention, weighted by block character length.
 */
export function keptShare(
  doc: Pick<Document, "kind" | "blocks" | "hooks" | "caption"> & Partial<Pick<Document, "userEdits">>,
): number | undefined {
  if (doc.kind === "notes") return undefined;
  const parts = [
    ...doc.blocks.map((b) => ({ id: b.id, text: b.text, author: b.author })),
    ...(doc.hooks ?? []).map((b) => ({ id: b.id, text: b.text, author: b.author })),
    ...(doc.caption ? [{ id: "caption", text: doc.caption.text, author: doc.caption.author }] : []),
  ].filter((b) => b.text.trim());
  const total = parts.reduce((n, b) => n + b.text.trim().length, 0);
  if (!total) return undefined;

  const aiOrigin = new Map<string, { from: string; at: number }>();
  for (const e of doc.userEdits ?? []) {
    if (e.fromAuthor !== "ai" || !e.from?.trim()) continue;
    const prev = aiOrigin.get(e.blockId);
    if (!prev || e.at >= prev.at) aiOrigin.set(e.blockId, { from: e.from, at: e.at });
  }

  let keptChars = 0;
  for (const b of parts) {
    const len = b.text.trim().length;
    if (b.author === "ai") {
      keptChars += len;
    } else {
      const origin = aiOrigin.get(b.id);
      if (origin) keptChars += len * tokenRetention(origin.from, b.text);
    }
  }
  return keptChars / total;
}

export const finished = (m: Pick<SessionMeta, "status" | "posted">) => !!m.posted || SESSION_FINISHED.includes(m.status ?? "draft");

/** Monday of the week, as YYYY-MM-DD (UTC). */
const weekOf = (ms: number) => {
  const d = new Date(ms);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
};

export interface KeptWeek {
  week: string;
  pieces: number;
  /** Median share of AI text kept, 0–1. */
  median: number;
}

export function keptByWeek(pieces: Array<{ at: number; share: number }>): KeptWeek[] {
  const by = new Map<string, number[]>();
  for (const p of pieces) by.set(weekOf(p.at), [...(by.get(weekOf(p.at)) ?? []), p.share]);
  return [...by]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([week, xs]) => {
      const s = [...xs].sort((a, b) => a - b);
      const m = Math.floor(s.length / 2);
      return { week, pieces: s.length, median: Math.round((s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2) * 100) / 100 };
    });
}
