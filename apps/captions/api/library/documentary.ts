import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ancestorRoll, rollOf, sortRoll } from "./roll";
import { FINISHED } from "./query";

export const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function atomic<T>(d: DatabaseSync, run: () => T) {
  d.exec("SAVEPOINT film");
  try {
    const result = run();
    d.exec("RELEASE film");
    return result;
  } catch (error) {
    d.exec("ROLLBACK TO film; RELEASE film");
    throw error;
  }
}

export const eligibleSource = () => `NOT ${FINISHED} AND a.has_review IS NOT 1 AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM derived_from df WHERE df.version_id=v.id AND df.note='export')
  AND NOT EXISTS (SELECT 1 FROM source_ranges r JOIN source_blocks b ON b.library_id=r.library_id AND b.origin=r.origin WHERE r.version=v.id)
  AND NOT EXISTS (SELECT 1 FROM output_versions ov JOIN outputs o ON o.id=ov.asset_id WHERE o.library_id=a.library_id
    AND (ov.sha256 IN (v.sha256,v.full_sha256) OR (ov.quick=v.quick AND ov.bytes=v.bytes))
    AND NOT EXISTS (SELECT 1 FROM output_inputs i WHERE i.version_id=ov.id AND i.source_version_id=v.id))`;

type Group = { id: string; name: string; kind: string; query: string | null; parent_id: string | null };
export const projectRoot = (d: DatabaseSync, lib: string) =>
  (d.prepare("SELECT folder FROM project_groups WHERE library_id=?").get(lib) as { folder: string } | undefined)?.folder;
function createFolder(d: DatabaseSync, lib: string, actor: string, name: string, parent: string | null, query?: string) {
  const id = "col_" + randomUUID().replaceAll("-", "").slice(0, 16);
  d.prepare("INSERT INTO collections(id,library_id,parent_id,kind,query,name,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)").run(
    id,
    lib,
    parent,
    query ? "smart" : "manual",
    query ?? null,
    name,
    actor,
    Date.now(),
  );
  return id;
}

export function bindProjects(d: DatabaseSync, lib: string, actor: string, id: string, undo = false) {
  return atomic(d, () => {
    const row = d.prepare("SELECT id,name,kind,query,parent_id FROM collections WHERE library_id=? AND id=?").get(lib, id) as Group | undefined;
    if (!row || row.parent_id) throw new Error("Choose a top-level folder in this workspace");
    const old = d.prepare("SELECT folder,previous FROM project_groups WHERE library_id=?").get(lib) as
      { folder: string; previous: string } | undefined;
    if (old && old.folder !== id) throw new Error("Undo the previous Projects folder choice first");
    if (undo) {
      if (!old) return;
      const saved = JSON.parse(old.previous);
      if (saved.replacement)
        d.prepare(
          `DELETE FROM collections WHERE id=? AND name='A-roll' AND query=?
        AND NOT EXISTS(SELECT 1 FROM collections WHERE parent_id=?) AND NOT EXISTS(SELECT 1 FROM collection_items WHERE collection_id=?)`,
        ).run(saved.replacement, saved.query, saved.replacement, saved.replacement);
      d.prepare("UPDATE collections SET kind=?,query=? WHERE id=?").run(saved.kind, saved.query, id);
      for (const clip of saved.changed)
        d.prepare(
          "UPDATE assets SET filed_roll='a',roll='a',inherited_roll=? WHERE id=? AND filed_roll IS NULL AND EXISTS (SELECT 1 FROM collection_items WHERE asset_id=? AND collection_id=?)",
        ).run(clip.folder, clip.id, clip.id, clip.folder);
      d.prepare("DELETE FROM project_groups WHERE library_id=?").run(lib);
      return;
    }
    if (old) return id;
    if (row.kind !== "manual" && rollOf(row.query) !== "a") throw new Error("Choose a plain folder or the former A-roll folder");
    const changed = [];
    let replacement;
    if (row.kind === "smart") {
      d.prepare("UPDATE collections SET kind='manual',query=NULL WHERE id=?").run(id);
      const other = d.prepare("SELECT query FROM collections WHERE library_id=? AND kind='smart'").all(lib);
      if (!other.some((x) => rollOf(x.query as string) === "a")) replacement = createFolder(d, lib, actor, "A-roll", null, row.query!);
      const before = d
        .prepare(
          `WITH RECURSIVE sub AS (SELECT id FROM collections WHERE id=? UNION SELECT c.id FROM collections c JOIN sub ON c.parent_id=sub.id)
        SELECT id,current_version_id AS version,inherited_roll AS folder FROM assets WHERE library_id=? AND filed_roll='a' AND inherited_roll IN sub`,
        )
        .all(id, lib);
      for (const item of before) {
        const folders = d.prepare("SELECT collection_id FROM collection_items WHERE asset_id=?").all(item.id!);
        if (folders.some((f) => ancestorRoll(d, lib, String(f.collection_id)) === "a")) continue;
        d.prepare("UPDATE assets SET filed_roll=NULL,inherited_roll=NULL,roll=NULL WHERE id=?").run(item.id!);
        if (item.version) sortRoll(d, String(item.version));
        changed.push(item);
      }
    }
    d.prepare("INSERT INTO project_groups VALUES(?,?,?)").run(lib, id, JSON.stringify({ ...row, replacement, changed }));
    return id;
  });
}

export function projectFolder(d: DatabaseSync, lib: string, actor: string, name: string) {
  const parent = projectRoot(d, lib);
  if (!parent || !name.trim()) throw new Error("Choose the Projects folder and a project name");
  const rows = d
    .prepare("SELECT id FROM collections WHERE library_id=? AND parent_id=? AND name=? COLLATE NOCASE AND kind='manual'")
    .all(lib, parent, name.trim());
  if (rows.length > 1) throw new Error("Use the existing project folder ID");
  return rows.length ? String(rows[0]!.id) : createFolder(d, lib, actor, name.trim(), parent);
}

export function requireProject(d: DatabaseSync, lib: string, project: string) {
  const row = d
    .prepare(
      `SELECT c.name FROM collections c JOIN project_groups g ON g.library_id=c.library_id AND c.parent_id=g.folder
    WHERE c.library_id=? AND c.id=? AND c.kind='manual'`,
    )
    .get(lib, project);
  if (!row) throw new Error("Project folder not found in this workspace");
  return String(row.name);
}

// Manual removals win, even if they happen during a long download or automatic sort.
export function fileSource(d: DatabaseSync, lib: string, project: string, category: string, version: string, actor: string) {
  requireProject(d, lib, project);
  const row = d
    .prepare(`SELECT a.id FROM assets a JOIN asset_versions v ON v.asset_id=a.id WHERE a.library_id=? AND v.id=? AND ${eligibleSource()}`)
    .get(lib, version);
  if (!row) throw new Error("Cannot file this source");
  for (const id of new Set([project, category])) {
    if (!d.prepare("SELECT 1 FROM collections WHERE library_id=? AND id=? AND kind='manual'").get(lib, id) || ancestorRoll(d, lib, id))
      throw new Error("Choose a category independent of A-roll and B-roll");
    if (d.prepare("SELECT 1 FROM folder_out WHERE asset_id=? AND collection_id=?").get(row.id!, id)) continue;
    d.prepare(
      `INSERT OR IGNORE INTO collection_items(collection_id,asset_id,position,added_by)
      SELECT ?,?,COALESCE(MAX(position),0)+1,? FROM collection_items WHERE collection_id=?`,
    ).run(id, row.id!, actor, id);
  }
}

export interface Origin {
  id: string;
  provider: string;
  url?: string;
  creator?: string;
  published?: string;
  event?: string;
  terms?: string;
  credit?: string;
  kind: "own" | "archive" | "staged" | "graphic" | "unknown" | "page";
  parent?: string;
}
export interface Moment {
  must_show?: string[];
  seen?: string[];
  observations?: { at: number; label: string }[];
  recipe?: string;
  line: string;
  action: string;
  intent?: string;
  era?: string;
  edition?: string;
  duration: number;
  evidence?: string;
  decision: "pending" | "selected" | "rejected" | "missing";
  reason?: string;
  version?: string;
  start?: number;
  end?: number;
  inspected?: number[];
  own?: boolean;
  staged?: boolean;
  edit?: string;
  callback?: string;
}
export function recordOrigin(d: DatabaseSync, lib: string, origin: Origin, version: string, offset: number, details: unknown) {
  if (
    !Number.isFinite(offset) ||
    offset < 0 ||
    !d.prepare("SELECT 1 FROM asset_versions v JOIN assets a ON a.id=v.asset_id WHERE v.id=? AND a.library_id=?").get(version, lib)
  )
    throw new Error("Unknown source version");
  d.prepare(`INSERT INTO documentary_sources VALUES(?,?,?) ON CONFLICT(library_id,origin) DO UPDATE SET data=json_patch(data,excluded.data)`).run(
    lib,
    origin.id,
    JSON.stringify(origin),
  );
  d.prepare(
    `INSERT INTO source_ranges VALUES(?,?,?,?,?) ON CONFLICT(version) DO UPDATE SET data=json_patch(data,excluded.data)
    WHERE origin=excluded.origin AND offset=excluded.offset`,
  ).run(version, lib, origin.id, offset, JSON.stringify(details));
  const saved = d.prepare("SELECT origin,offset FROM source_ranges WHERE version=?").get(version)!;
  if (saved.origin !== origin.id || saved.offset !== offset) throw new Error("This version already has another origin or offset");
}
export function saveMoment(d: DatabaseSync, lib: string, project: string, beat: string, candidate: string, m: Moment, revision = 0, undo = false) {
  requireProject(d, lib, project);
  const key = [lib, project, beat, candidate];
  const prior = d.prepare("SELECT * FROM film_moments WHERE library_id=? AND project=? AND beat=? AND candidate=?").get(...key);
  if ((prior?.revision ?? 0) !== revision) throw new Error("Read the latest decision before changing it");
  if (undo) {
    if (!prior?.previous)
      return d.prepare("DELETE FROM film_moments WHERE library_id=? AND project=? AND beat=? AND candidate=?").run(...key).changes;
    m = JSON.parse(String(prior.previous));
  }
  if (!beat || !candidate || !m.action || !m.line || !(m.duration > 0)) throw new Error("Give the spoken line, action and required duration");
  if (m.decision === "selected") {
    if (m.observations !== undefined && (!Array.isArray(m.observations) ||
      m.observations.some(o => typeof o?.label !== "string" || !o.label.trim() || !Number.isFinite(o.at) || o.at < (m.start ?? 0) || o.at >= (m.end ?? Infinity))))
      throw new Error("Give each observation a label and a source time inside the selected range");
    const row = d
      .prepare(
        `SELECT s.data, r.offset, v.probe,a.kind FROM source_ranges r JOIN documentary_sources s USING(library_id,origin)
      JOIN asset_versions v ON v.id=r.version JOIN assets a ON a.id=v.asset_id WHERE r.library_id=? AND r.version=? AND ${eligibleSource()}`,
      )
      .get(lib, m.version ?? "");
    if (!row || !m.evidence) throw new Error("Record the source, inspection and visible evidence first");
    const origin: Origin = JSON.parse(String(row.data));
    if (m.own && origin.kind !== "own" && origin.kind !== "staged") throw new Error("The original recording is missing");
    m.staged = origin.kind === "staged";
    if (row.kind === "video") {
      const start = m.start ?? -1,
        end = m.end ?? -1,
        duration = JSON.parse(String(row.probe ?? "{}")).duration;
      if (start < 0 || end - start < m.duration - 1e-6 || !duration || end > duration + 1e-6) throw new Error("The verified range is too short");
      const times = [...(m.inspected ?? []), ...(m.observations ?? []).map(o => o.at)];
      if (new Set(times.filter((t) => t >= start && t < end)).size < 2) throw new Error("Inspect movement inside the selected range");
    }
  }
  d.prepare("INSERT OR REPLACE INTO film_moments VALUES(?,?,?,?,?,?,?)").run(...key, revision + 1, JSON.stringify(m), prior?.data ?? null);
  return revision + 1;
}
