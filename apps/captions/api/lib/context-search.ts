import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { ContextItem, ContextPage } from "../../contracts/creative-context";

const fold = (s: string) => s.normalize("NFKC").toLowerCase();
const body = (r: ContextItem) => [r.reason, r.outcome, r.text, r.production, r.source, r.selection, ...(r.aliases ?? [])].filter(Boolean).join("\n");

// Reuse the last contentless index while typing. Always authorize and filter first.
// Hash actual text too: a live document can change without a new revision number.
let cached: { key: string; db: DatabaseSync; expiry: NodeJS.Timeout } | undefined;
function discardIndex() {
  if (!cached) return;
  clearTimeout(cached.expiry);
  cached.db.close();
  cached = undefined;
}
function searchIndex(items: ContextItem[], workspace: string, username: string) {
  const hash = createHash("sha256").update(JSON.stringify([username, workspace]));
  for (const r of items) hash.update(JSON.stringify([r.id, r.revision, r.title, r.tags, r.quote, body(r)]));
  const key = hash.digest("hex");
  if (cached?.key === key) {
    cached.expiry.refresh();
    return cached.db;
  }
  discardIndex();
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE material USING fts5(title,tags,quote,body,content='',tokenize='porter unicode61')");
    const insert = db.prepare("INSERT INTO material(rowid,title,tags,quote,body) VALUES(?,?,?,?,?)");
    db.exec("BEGIN");
    items.forEach((r, i) => insert.run(i + 1, fold(r.title), fold((r.tags ?? []).join(" ")), fold(r.quote ?? ""), fold(body(r))));
    db.exec("COMMIT");
    cached = { key, db, expiry: setTimeout(discardIndex, 60_000).unref() };
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function fullText(items: ContextItem[], query: string, workspace: string, username: string) {
  const terms = [...new Set(query.match(/[\p{L}\p{N}]+/gu))];
  // In a question, infrequent pronouns can outrank the subject. Keep the full
  // wording for exact/substring matches and when it is the only evidence.
  const focus = /^(who|whose|what|where|when|why|which|how)\b/.test(query)
    ? terms.filter(t => !/^(who|what|where|when|why|which|how|did|is|i|do|we|about|in|the|a|an|are|should)$/.test(t)) : terms;
  const words = focus.length ? focus : terms;
  if (!words.length || !items.length) return new Map<number, number>();
  try {
    const db = searchIndex(items, workspace, username);
    const rows = db.prepare("SELECT rowid, bm25(material,5,3,2,1) AS weight FROM material WHERE material MATCH ?")
      .all(words.map(w => '"' + w + '"').join(" OR "));
    return new Map(rows.map(r => [Number(r.rowid) - 1, -Number(r.weight)]));
  } catch (e) {
    // Some embedded SQLite builds lack FTS5. Very long queries can exceed the parser depth.
    if (e instanceof Error && /no such module: fts5|too (?:many|large|deep)|stack overflow/i.test(e.message)) return null;
    throw e;
  }
}

export function searchContext(items: ContextItem[], q: string, offset: number, limit: number, workspace: string,
  mode = "ranked", order = "relevance", username = ""): ContextPage & { search_mode: string } {
  const query = fold(q.trim());
  const terms = [...new Set(query.split(/\s+/).filter(Boolean))];
  const index = mode === "ranked" && query ? fullText(items, query, workspace, username) : null;
  const ranked = items.flatMap((item, i) => {
    const { id, title, origin, revision, updated, kind, production, production_id, source, start_s, end_s, observed_at } = item;
    const detail = [item.quote, ...(item.tags ?? []), body(item)].filter(Boolean).join("\n");
    const heading = fold(title);
    const lower = fold(detail);
    const phrase = query && (heading.includes(query) || lower.includes(query));
    const exact = heading === query || fold(source ?? "") === query || fold(id) === query;
    if (query && mode === "literal" && !phrase && !exact) return [];
    let first = query ? lower.indexOf(query) : 0;
    let hits = 0;
    for (const term of terms) {
      if (heading.includes(term)) hits += 5;
      const at = lower.indexOf(term);
      if (at >= 0) { hits++; if (first < 0) first = at; }
    }
    if (query && !hits && !index?.has(i) && !exact) return [];
    const tier = !query ? 0 : exact ? 5 : heading.startsWith(query) ? 4 : heading.includes(query) ? 3 : phrase ? 2 : index?.has(i) ? 1 : 0;
    const start = Math.max(0, first - 75);
    const snippet = (start ? "…" : "") + detail.slice(start, start + 270).replace(/\s+/g, " ");
    const match = !query ? "browse" : exact ? "exact" : tier >= 3 ? "title" : phrase ? "phrase" : tier ? "full text" : "partial";
    return [{ tier, score: index?.get(i) ?? hits, date: observed_at ?? updated,
      hit: { id, title, kind, revision, updated, origin, production, production_id, source, start_s, end_s, observed_at, snippet, match } }];
  }).sort((a, b) => (order === "relevance" ? b.tier - a.tier || b.score - a.score : 0) ||
    (order === "oldest" ? a.date - b.date : b.date - a.date) || a.hit.title.localeCompare(b.hit.title) || a.hit.id.localeCompare(b.hit.id) || b.hit.revision - a.hit.revision);
  const next = offset + limit;
  return { workspace: workspace || null, total: ranked.length, hits: ranked.slice(offset, next).map(x => x.hit),
    search_mode: !query ? "browse" : mode === "literal" ? mode : index ? "ranked" : "lexical",
    ...(next < ranked.length && { next_offset: next }) };
}
