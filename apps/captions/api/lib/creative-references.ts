import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { referenceLinks } from "../../contracts/reference-links.mjs";
import { referenceKinds, type ContextItem, type CreativeReference } from "../../contracts/creative-context";
import type { AssistantMessage } from "../../contracts/assistant";
import { env } from "./env";

export class ReferenceError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 400) { super(message); }
}

export interface Scope { username: string; workspace: string }
const file = () => path.join(env.dataDir, "creative-references.sqlite");
function withStore<T>(scope: Scope, mode: "read" | "write", fn: (db: DatabaseSync, params: [string, string]) => T): T {
  if (mode === "write") mkdirSync(env.dataDir, { recursive: true });
  const db = new DatabaseSync(file(), { readOnly: mode === "read", enableForeignKeyConstraints: true });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    if (mode === "read") return fn(db, [scope.username, scope.workspace]);
    chmodSync(file(), 0o600);
    db.exec(`
      CREATE TABLE IF NOT EXISTS entries (
        owner TEXT, workspace TEXT, id TEXT, revision INTEGER, item TEXT NOT NULL,
        PRIMARY KEY (owner,workspace,id,revision)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pictures (
        owner TEXT, workspace TEXT, id TEXT, revision INTEGER, mime TEXT NOT NULL, bytes BLOB NOT NULL,
        PRIMARY KEY (owner,workspace,id),
        FOREIGN KEY (owner,workspace,id,revision) REFERENCES entries(owner,workspace,id,revision) ON DELETE CASCADE
      ) STRICT;`);
    return fn(db, [scope.username, scope.workspace]);
  } finally { db.close(); }
}

export function savedReferences(scope: Scope, id?: string): ContextItem[] {
  if (!existsSync(file())) return [];
  return withStore(scope, "read", (db, p) => {
    const rows = id
      ? db.prepare("SELECT item FROM entries WHERE owner=? AND workspace=? AND id=? ORDER BY revision DESC").all(...p, id)
      : db.prepare("SELECT item, max(revision) FROM entries WHERE owner=? AND workspace=? GROUP BY id").all(...p);
    return rows.map(r => JSON.parse(String(r.item)) as ContextItem);
  });
}

export function parseReference(raw: unknown): CreativeReference {
  if (!raw || typeof raw !== "object") throw new ReferenceError("Give a reference.");
  const a = raw as Record<string, unknown>;
  if (typeof a.title !== "string" || !a.title.trim()) throw new ReferenceError("Give the reference a title.");
  const kind = referenceKinds.find(k => k === (a.kind ?? "reference"));
  if (!kind) throw new ReferenceError("Choose a reference type.");
  const item: CreativeReference = { title: a.title.trim(), kind };
  for (const key of ["source", "text", "reason", "quote", "production", "outcome"] as const) {
    const field = a[key];
    if (field == null) continue;
    if (typeof field !== "string") throw new ReferenceError("Use text for " + key);
    if (field.trim()) item[key] = field;
  }
  for (const key of ["tags", "related"] as const) {
    const field = a[key];
    if (field == null) continue;
    if (!Array.isArray(field) || field.some(x => typeof x !== "string" || !x.trim())) throw new ReferenceError("Give a list of " + key);
    item[key] = [...new Set<string>(field)];
  }
  for (const key of ["start_s", "end_s"] as const) {
    const n = a[key];
    if (n == null) continue;
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) throw new ReferenceError("Give times in seconds from the start.");
    item[key] = n;
  }
  if (item.end_s != null && item.end_s <= (item.start_s ?? 0)) throw new ReferenceError("The end must follow the start.");
  if (!item.source && !item.text && !item.quote) throw new ReferenceError("Include a source, text or original quote.");
  return item;
}

/** Compare-and-swap inside a transaction also covers concurrent local and remote callers. */
export function keepReferences(scope: Scope, inputs: CreativeReference[], edit?: { id: string; revision: number }, capture?: ContextItem["capture"],
  pictures?: Map<string, { type: string; bytes: Buffer }>) {
  return withStore(scope, "write", (db, p) => {
    db.exec("BEGIN IMMEDIATE");
    const insert = db.prepare("INSERT INTO entries VALUES(?,?,?,?,?)");
    const current = db.prepare("SELECT item FROM entries WHERE owner=? AND workspace=? AND id=? ORDER BY revision DESC LIMIT 1");
    const items = inputs.map(input => {
      const id = edit?.id ?? randomUUID();
      const row = edit && current.get(...p, id);
      if (edit && !row) throw new ReferenceError("Reference not found.", 404);
      const old: ContextItem | undefined = row && JSON.parse(String(row.item));
      if (old && edit?.revision !== old.revision) throw new ReferenceError("This reference changed. Read it again before saving.", 409);
      const picture = input.source && pictures?.get(input.source);
      const item: ContextItem = { ...input, id, revision: (old?.revision ?? 0) + 1, updated: Date.now(),
        imageSource: picture ? input.source : old?.imageSource,
        origin: old?.origin ?? (capture ? "chat" : "saved"), capture: old?.capture ?? capture };
      insert.run(...p, id, item.revision, JSON.stringify(item));
      if (picture) db.prepare("INSERT INTO pictures VALUES(?,?,?,?,?,?)").run(...p, id, item.revision, picture.type, picture.bytes);
      return item;
    });
    db.exec("COMMIT");
    return items;
  });
}

export function savedPicture(scope: Scope, id: string) {
  if (!existsSync(file())) return;
  return withStore(scope, "read", (db, p) => db.prepare("SELECT mime, bytes FROM pictures WHERE owner=? AND workspace=? AND id=?").get(...p, id) as
    { mime: string; bytes: Uint8Array } | undefined);
}

export function referenceStore(username: string, workspace?: string) {
  const scope = { username, workspace: workspace ?? "" };
  const where = workspace === undefined ? "owner=?" : "owner=? AND workspace=?";
  const args = workspace === undefined ? [username] : [username, workspace];
  return {
    count: () => existsSync(file()) ? withStore(scope, "read", db =>
      Number(db.prepare("SELECT count(DISTINCT id) AS n FROM entries WHERE " + where).get(...args)?.n)) : 0,
    drop: async () => {
      if (existsSync(file())) withStore(scope, "write", db => db.prepare("DELETE FROM entries WHERE " + where).run(...args));
    },
  };
}

export function removeReference(scope: Scope, id: string, revision: number) {
  if (!existsSync(file())) return false;
  return withStore(scope, "write", (db, p) => db.prepare(`DELETE FROM entries WHERE owner=? AND workspace=? AND id=?
     AND ?=(SELECT max(revision) FROM entries WHERE owner=? AND workspace=? AND id=?)`).run(...p, id, revision, ...p, id).changes !== 0);
}

/** Keep pointers to originals. A locator is never authority to read a file or fetch a URL. */
export function chatReferences(m: AssistantMessage, pasted: { name: string; text: string }[] = []): CreativeReference[] {
  if (m.role !== "user" || m.internal || m.task || m.resumeOf || m.woke) return [];
  const refs = new Map<string, CreativeReference>();
  const add = (source: string, title: string, text?: string) => {
    refs.set(source, { source, title, kind: "reference", ...(text && { text }), ...(m.text && { quote: m.text }) });
  };
  for (const link of referenceLinks(m.text)) add(link, link);
  for (const r of m.refs ?? []) add([r.kind, r.id, r.subId].filter(Boolean).join(":"), r.title);
  for (const c of m.clips ?? []) add("media:" + c.versionId, c.title);
  for (const f of m.files ?? []) add("file:" + f.id, f.name);
  for (const f of m.images ?? []) add("image:" + f.id, f.name);
  for (const f of m.adds ?? []) add("intake:" + f.libraryId + ":" + f.id, f.name);
  for (const f of [...(m.localFiles ?? []), ...(m.folders ?? [])]) add(f, path.basename(f) || f);
  for (const [i, f] of pasted.entries()) if (f.text.trim()) add("paste:" + m.id + ":" + i, f.name || "Pasted text", f.text);
  return [...refs.values()];
}
