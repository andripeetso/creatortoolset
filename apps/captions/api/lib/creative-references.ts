import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { referenceLinks } from "../../contracts/reference-links.mjs";
import { referenceKinds, relationTypes, type ContextItem, type CreativeReference, type ReferenceAttachment } from "../../contracts/creative-context";
import type { AssistantMessage } from "../../contracts/assistant";
import { env } from "./env";

export class ReferenceError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 400) { super(message); }
}

export interface Scope { username: string; workspace: string }
const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const file = () => path.join(env.dataDir, "creative-references.sqlite");
function withStore<T>(scope: Scope, mode: "read" | "write", fn: (db: DatabaseSync, params: [string, string]) => T): T {
  if (mode === "write") mkdirSync(env.dataDir, { recursive: true });
  const db = new DatabaseSync(file(), { readOnly: mode === "read", enableForeignKeyConstraints: true });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    if (mode === "read") return fn(db, [scope.username, scope.workspace]);
    chmodSync(file(), 0o600);
    const migrate = !hasReceipts(db);
    if (migrate) db.exec("BEGIN IMMEDIATE");
    db.exec(`
      CREATE TABLE IF NOT EXISTS entries (
        owner TEXT, workspace TEXT, id TEXT, revision INTEGER, item TEXT NOT NULL,
        PRIMARY KEY (owner,workspace,id,revision)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pictures (
        owner TEXT, workspace TEXT, id TEXT, revision INTEGER, mime TEXT NOT NULL, bytes BLOB NOT NULL,
        PRIMARY KEY (owner,workspace,id),
        FOREIGN KEY (owner,workspace,id,revision) REFERENCES entries(owner,workspace,id,revision) ON DELETE CASCADE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS receipts (
        owner TEXT, workspace TEXT, origin TEXT, event TEXT, part TEXT,
        fingerprint TEXT, id TEXT NOT NULL,
        PRIMARY KEY(owner,workspace,origin,event,part)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS attachments (
        owner TEXT, workspace TEXT, id TEXT, source TEXT, data TEXT NOT NULL,
        PRIMARY KEY(owner,workspace,id,source)
      ) STRICT;`);
    if (migrate) {
      // Chat identities predate receipts. Use the original source even if the user later edited it.
      const migrated = db.prepare("INSERT OR IGNORE INTO receipts VALUES(?,?,'chat',?,?,NULL,?)");
      for (const row of db.prepare("SELECT owner,workspace,id,item FROM entries WHERE revision=1").iterate()) {
        const original = JSON.parse(String(row.item)) as ContextItem;
        if (original.capture && original.source) migrated.run(row.owner, row.workspace, digest(original.capture.message), digest(original.source), row.id);
      }
      db.exec("COMMIT");
    }
    return fn(db, [scope.username, scope.workspace]);
  } finally { db.close(); }
}

function hasReceipts(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='receipts'").get();
}

// An explicit correction on this revision takes precedence over the original chat upload.
export function mediaVersion(item: ContextItem) {
  return item.version_id ?? (item.source?.startsWith("media:") ? item.source.slice(6) : item.attachment?.version_id);
}

export function mediaDigest(item: ContextItem) {
  return (item.sha256 ?? item.attachment?.sha256)?.toLowerCase();
}

export function savedReferences(scope: Scope, id?: string, allRevisions = false): ContextItem[] {
  if (!existsSync(file())) return [];
  return withStore(scope, "read", (db, p) => {
    const rows = id
      ? db.prepare("SELECT item FROM entries WHERE owner=? AND workspace=? AND id=? ORDER BY revision DESC").all(...p, id)
      : allRevisions
        ? db.prepare("SELECT item FROM entries WHERE owner=? AND workspace=? ORDER BY id,revision DESC").all(...p)
        : db.prepare("SELECT item, max(revision) FROM entries WHERE owner=? AND workspace=? GROUP BY id").all(...p);
    const items = rows.map(r => JSON.parse(String(r.item)) as ContextItem);
    if (hasReceipts(db)) {
      const media = db.prepare("SELECT id, source, data FROM attachments WHERE owner=? AND workspace=?" + (id ? " AND id=?" : ""))
        .all(...p, ...(id ? [id] : []));
      const bySource = new Map(media.map(row => [JSON.stringify([row.id, row.source]), row.data]));
      for (const item of items) {
        const data = bySource.get(JSON.stringify([item.id, item.source]));
        if (!data) continue;
        const attachment = JSON.parse(String(data)) as ReferenceAttachment;
        // Sidecars belong to the original locator. Never overlay another version or its digest.
        if (!item.version_id || item.version_id === attachment.version_id) item.attachment = attachment;
      }
    }
    return items;
  });
}

export function parseReference(raw: unknown): CreativeReference {
  if (!raw || typeof raw !== "object") throw new ReferenceError("Give a reference.");
  const a = raw as Record<string, unknown>;
  if (typeof a.title !== "string" || !a.title.trim()) throw new ReferenceError("Give the reference a title.");
  const kind = referenceKinds.find(k => k === (a.kind ?? "reference"));
  if (!kind) throw new ReferenceError("Choose a reference type.");
  const item: CreativeReference = { title: a.title.trim(), kind };
  for (const key of ["source", "text", "reason", "quote", "production", "outcome", "actor", "selection", "production_id", "edit_id", "review_id", "workshop_id", "version_id", "event_id", "part_id", "sha256"] as const) {
    const field = a[key];
    if (field == null) continue;
    if (typeof field !== "string") throw new ReferenceError("Use text for " + key);
    if (field.trim()) item[key] = field;
  }
  if (item.sha256 && !/^[a-f0-9]{64}$/i.test(item.sha256)) throw new ReferenceError("Supply a SHA-256 digest in hexadecimal.");
  if (a.observed_at != null) {
    if (typeof a.observed_at !== "number" || !Number.isSafeInteger(a.observed_at) || a.observed_at < 0)
      throw new ReferenceError("Give the original time in milliseconds since the epoch.");
    item.observed_at = a.observed_at;
  }
  if (a.relations != null) {
    if (!Array.isArray(a.relations)) throw new ReferenceError("Give a list of relations.");
    item.relations = a.relations.map(r => {
      const type = relationTypes.find(k => k === r?.type);
      if (!type || typeof r.id !== "string" || !r.id.trim() ||
          (r.revision != null && (!Number.isSafeInteger(r.revision) || r.revision < 1)) ||
          (r.actor != null && typeof r.actor !== "string")) throw new ReferenceError("Check the relation type, id, revision and actor.");
      return { type, id: r.id, ...(r.revision != null && { revision: r.revision }), ...(r.actor && { actor: r.actor }) };
    });
  }
  for (const key of ["tags", "related", "aliases"] as const) {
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

/** One receipt per submission part, independent of content equality across different submissions. */
export function keepReferences(scope: Scope, inputs: CreativeReference[], edit?: { id: string; revision: number }, capture?: ContextItem["capture"],
  pictures?: Map<string, { type: string; bytes: Buffer }>, eventId?: string, dryRun = false, capturedAt?: number): ContextItem[] {
  const origin = capture ? "chat" : "saved";
  const exists = existsSync(file());
  const candidates = new Set<string>();
  const fingerprint = (item: CreativeReference) => digest(JSON.stringify(parseReference(item)));
  if (dryRun && exists) for (const existing of savedReferences(scope)) {
    candidates.add(fingerprint(existing as CreativeReference));
  }

  function apply(db: DatabaseSync | undefined, p: [string, string]): ContextItem[] {
    if (db && !dryRun) db.exec("BEGIN IMMEDIATE");
    const receipts = db && hasReceipts(db);
    const lookup = receipts && db?.prepare("SELECT id, fingerprint FROM receipts WHERE owner=? AND workspace=? AND origin=? AND event=? AND part=?");
    const current = db?.prepare("SELECT item FROM entries WHERE owner=? AND workspace=? AND id=? ORDER BY revision DESC LIMIT 1");
    const insert = dryRun ? undefined : db!.prepare("INSERT INTO entries VALUES(?,?,?,?,?)");
    const remember = dryRun ? undefined : db!.prepare("INSERT INTO receipts VALUES(?,?,?,?,?,?,?)");
    const now = Date.now();
    // A keyed HTTP batch is atomic. A chat may acquire new attachments later, hence independent parts only.
    const batch = eventId && !edit && !capture ? digest(JSON.stringify(inputs)) : undefined;
    const previous = batch && lookup ? lookup.get(...p, origin, digest(eventId!), "") : undefined;
    const changed = previous && previous.fingerprint !== batch;
    if (changed && !dryRun) throw new ReferenceError("This event already has different contents.", 409);
    if (batch && !previous) remember?.run(...p, origin, digest(eventId!), "", batch, "");
    // Allocate identities before resolving links so even cycles and forward references are atomic.
    const parts = new Map<string, string>();
    const planned = inputs.map((input, index) => {
      const key = edit ? undefined : capture?.message ?? eventId ?? input.event_id;
      const event = key && digest(key);
      const part = digest(capture && input.source ? input.source : input.part_id ? "id:" + input.part_id : "row:" + index);
      const receipt = event && lookup ? lookup.get(...p, origin, event, part) : undefined;
      const id = edit?.id ?? (receipt ? String(receipt.id) : randomUUID());
      if (input.part_id) {
        if (parts.has(input.part_id)) throw new ReferenceError("Use distinct part IDs within this batch.");
        parts.set(input.part_id, id);
      }
      return { input, event, part, receipt, id };
    });
    const resolve = (key: string) => {
      if (!key.startsWith("@")) return key;
      const id = parts.get(key.slice(1));
      if (!id) throw new ReferenceError("Missing batch part " + key);
      return id;
    };
    const items = planned.map(({ input, event, part, receipt, id }): ContextItem => {
      const hash = event || dryRun ? fingerprint(input) : undefined;
      const row = (edit || receipt) ? current?.get(...p, id) : undefined;
      const old: ContextItem | undefined = row && JSON.parse(String(row.item));
      const picture = input.source && pictures?.get(input.source);
      // Transport timestamps are not part of an event's content. Redelivery retains the first timestamp.
      const item: ContextItem = { ...input, observed_at: input.observed_at ?? capturedAt, id, revision: (old?.revision ?? 0) + 1, updated: now,
        indexed_at: old?.indexed_at ?? old?.updated ?? now,
        imageSource: picture ? input.source : old?.imageSource,
        origin: old?.origin ?? origin, capture: old?.capture ?? capture };
      if (changed || (receipt && receipt.fingerprint && receipt.fingerprint !== hash)) {
        if (!dryRun) throw new ReferenceError("This event already has different contents.", 409);
        return { ...item, receipt: "conflict" };
      }
      if (receipt) {
        if (!old) return { id, revision: 0, updated: 0, kind: input.kind, title: "Deleted", origin, receipt: "deleted" };
        // Backfill a missing picture without creating another item or changing any edited fields.
        if (picture && !dryRun && old.source === input.source && !old.imageSource) {
          db!.prepare("INSERT OR IGNORE INTO pictures VALUES(?,?,?,?,?,?)").run(...p, id, old.revision, picture.type, picture.bytes);
          old.imageSource = input.source;
          db!.prepare("UPDATE entries SET item=? WHERE owner=? AND workspace=? AND id=? AND revision=?").run(JSON.stringify(old), ...p, id, old.revision);
        }
        return { ...old, receipt: "existing" };
      }
      if (item.relations) item.relations = item.relations.map(link => ({ ...link, id: resolve(link.id) }));
      if (item.related) item.related = item.related.map(resolve);
      if (edit && !old) throw new ReferenceError("Reference not found.", 404);
      if (old && edit?.revision !== old.revision) throw new ReferenceError("This reference changed. Read it again before saving.", 409);
      // A matching historical row without a receipt is only a candidate. Never silently join two observations.
      if (dryRun) return { ...item, receipt: candidates.has(hash!) ? "ambiguous" : "new" };
      insert!.run(...p, id, item.revision, JSON.stringify(item));
      if (event) remember!.run(...p, origin, event, part, hash!, id);
      if (picture) db!.prepare("INSERT INTO pictures VALUES(?,?,?,?,?,?)").run(...p, id, item.revision, picture.type, picture.bytes);
      return event ? { ...item, receipt: "created" } : item;
    });
    if (!dryRun) db!.exec("COMMIT");
    return items;
  }
  return dryRun && !exists ? apply(undefined, [scope.username, scope.workspace]) : withStore(scope, dryRun ? "read" : "write", apply);
}

/** A delayed upload cannot attach itself to a deleted or retargeted reference. */
export function recordAttachment(scope: Scope, id: string, source: string, attachment: ReferenceAttachment) {
  if (!existsSync(file())) return;
  withStore(scope, "write", (db, p) => {
    db.prepare(`INSERT OR REPLACE INTO attachments
      SELECT ?,?,?,?,? WHERE ?=(SELECT json_extract(item,'$.source') FROM entries
        WHERE owner=? AND workspace=? AND id=? ORDER BY revision DESC LIMIT 1)`)
      .run(...p, id, source, JSON.stringify(attachment), source, ...p, id);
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
      if (existsSync(file())) withStore(scope, "write", db => {
        db.exec("BEGIN IMMEDIATE");
        for (const table of ["receipts", "attachments", "entries"]) db.prepare("DELETE FROM " + table + " WHERE " + where).run(...args);
        db.exec("COMMIT");
      });
    },
  };
}

export function removeReference(scope: Scope, id: string, revision: number) {
  if (!existsSync(file())) return false;
  return withStore(scope, "write", (db, p) => {
    db.exec("BEGIN IMMEDIATE");
    const removed = db.prepare(`DELETE FROM entries WHERE owner=? AND workspace=? AND id=?
      AND ?=(SELECT max(revision) FROM entries WHERE owner=? AND workspace=? AND id=?)`).run(...p, id, revision, ...p, id).changes !== 0;
    if (removed) db.prepare("DELETE FROM attachments WHERE owner=? AND workspace=? AND id=?").run(...p, id);
    db.exec("COMMIT");
    return removed;
  });
}

/** Keep pointers to originals. A locator is never authority to read a file or fetch a URL. */
export function chatReferences(m: AssistantMessage, pasted: { name: string; text: string }[] = [], edit?: string | null): CreativeReference[] {
  if (m.role !== "user" || m.internal || m.task || m.resumeOf || m.woke) return [];
  const evidence = { observed_at: m.at, actor: "user", ...(edit && { edit_id: edit }), ...(m.quote && { selection: m.quote }), ...(m.text && { quote: m.text }) };
  const refs = new Map<string, CreativeReference>();
  const add = (source: string, title: string, text?: string) => {
    refs.set(source, { source, title, kind: "reference", ...(text && { text }), ...evidence });
  };
  for (const link of referenceLinks(m.text)) add(link, link);
  for (const r of m.refs ?? []) add([r.kind, r.id, r.subId].filter(Boolean).join(":"), r.title);
  for (const c of m.clips ?? []) add("media:" + c.versionId, c.title);
  for (const f of m.files ?? []) add("file:" + f.id, f.name);
  for (const f of m.images ?? []) add("image:" + f.id, f.name);
  for (const f of m.adds ?? []) add("intake:" + f.libraryId + ":" + f.id, f.name);
  for (const f of [...(m.localFiles ?? []), ...(m.folders ?? [])]) add(f, path.basename(f) || f);
  for (const [i, f] of pasted.entries()) if (f.text.trim()) add("paste:" + m.id + ":" + i, f.name || "Pasted text", f.text);
  if (!refs.size && m.text.trim()) return [{ title: m.text.trim().slice(0, 100), kind: "observation", ...evidence }];
  return [...refs.values()];
}

/** Only references captured by the authenticated chat upload path can request a media promotion.
 * An arbitrary locator supplied by an import must never trigger a file read. */
export function waitingAttachments(username: string, source: string) {
  if (!existsSync(file())) return [];
  return withStore({ username, workspace: "" }, "read", db => {
    if (!hasReceipts(db)) return [];
    return db.prepare(`SELECT workspace, id FROM attachments WHERE owner=? AND source=?
      AND json_extract(data,'$.state')='pending'`).all(username, source) as { workspace: string; id: string }[];
  });
}
