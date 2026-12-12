import type { DatabaseSync } from "node:sqlite";

/**
 * A blurred copy (Face Blur's render, `asset_versions.blurred_of` = its original's SHA-256) is the same footage as its
 * original: same sound, same shots. Every analysis runs on the original, where the AI sees the faces as filmed, and the
 * copy takes the results over (owner, 2026-11-24): nothing is transcribed, described or watched twice. Only what shows
 * the blur is made from the copy itself (its card picture, strip and proxy).
 */

/** The analysis jobs a blurred copy never runs: queued on its original instead (jobs.ts enqueueJob). */
export const ON_ORIGINAL: ReadonlySet<string> = new Set(["transcribe", "describe", "look", "embed", "fingerprint"]);

// SQL: version `o` is blurred copy `b`'s original: an older version of the same clip with the SHA-256 the copy was made from
const pairOn = (b: string, o: string) =>
  `${b}.blurred_of IS NOT NULL AND ${o}.asset_id = ${b}.asset_id AND ${o}.id != ${b}.id AND ${o}.blurred_of IS NULL AND (${o}.full_sha256 = ${b}.blurred_of OR ${o}.sha256 = ${b}.blurred_of)`;
// each blurred copy with its original
const PAIRS = `SELECT b.id AS copy, o.id AS original FROM asset_versions b JOIN asset_versions o ON ${pairOn("b", "o")}`;

/** SQL: the versions whose `kind` job is version `v`'s: `v`, and for an analysis of a blurred copy its original. */
export function jobVersions(kind: string, v = "v"): string {
  return ON_ORIGINAL.has(kind) ? `(${v}.id, (SELECT o.id FROM asset_versions o WHERE ${pairOn(v, "o")} LIMIT 1))` : `(${v}.id)`;
}

/** SQL: the version the analysis of version `v` runs on, where its results and failures are kept: a blurred copy's original, else `v`. */
export const analysedVersion = (v = "v"): string => `IFNULL((SELECT o.id FROM asset_versions o WHERE ${pairOn(v, "o")} LIMIT 1), ${v}.id)`;

/** The original a blurred copy was made from, else undefined. */
export function originalOf(db: DatabaseSync, versionId: string): string | undefined {
  return (db.prepare(`SELECT original FROM (${PAIRS}) WHERE copy = ? LIMIT 1`).get(versionId) as { original: string } | undefined)?.original;
}

/** Changing which faces are covered keeps the person's words. Leave the version's AI description intact. */
export function carryPhotoDescription(db: DatabaseSync, from: string, to: string) {
  db.prepare(`INSERT OR REPLACE INTO descriptions (version_id, source, text, provider, created_at)
    SELECT ?, source, text, provider, created_at FROM descriptions WHERE version_id = ? AND source = 'user'`).run(to, from);
}

// each analysis: its rows by version, the search index filled with it, the job whose result it is. `ai`: the rows a new
// result replaces (what the person wrote stays); `keep`: copied once, never replaced (their notes from edits)
const PARTS: { table: string; where?: string; ai?: string; keep?: true; fts?: { table: string; cols: string[] }; job?: string }[] = [
  { table: "transcripts", fts: { table: "search_segments", cols: ["seg", "text"] }, job: "transcribe" },
  { table: "descriptions", ai: "source = 'ai'", job: "describe" },
  { table: "embeddings", job: "embed" },
  { table: "stretches", ai: "source = 'ai'", job: "look" },
  { table: "stretch_notes", keep: true },
  { table: "timelines", where: "error IS NULL", fts: { table: "search_timeline", cols: ["a", "text"] } },
  { table: "pictures" },
  // a duplicate check is kept in its row; a waveform is a file the copy makes itself (copying its key would let removing
  // the copy delete the original's file, trash.ts deleteVersions)
  { table: "derivatives", where: "kind = 'fingerprint'", job: "fingerprint" },
];

const colsOf = (db: DatabaseSync, table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

import { invalidatePhashIndex } from "./similar";
import { invalidateVectors } from "./vector-store";

/**
 * Copies `from`'s analysis to the blurred copy `to`: each part the copy has none of, or every part when `replace` (a
 * result made again on the original). The copy's jobs for what it now has read done. True when its description changed.
 */
export function mirrorTo(db: DatabaseSync, from: string, to: string, replace = false, now = Date.now()): boolean {
  let described = false;
  let shots = false;
  let vectorsMirrored = false;
  let phashMirrored = false;
  const owner = db.prepare("SELECT a.library_id, v.created_by FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?").get(to) as
    | { library_id: string; created_by: string | null }
    | undefined;
  // the copy's job reads done once it holds the result: the sweeps that look for a missing job (shots.ts sweepLook,
  // worker.ts backfillSprite, embed.ts catchUpEmbeds) see it made, not missing
  const doneJob = db.prepare(
    `INSERT INTO jobs (library_id, version_id, kind, state, actor, done_at) VALUES (?, ?, ?, 'done', ?, ?)
     ON CONFLICT (version_id, kind) DO UPDATE SET state = 'done', error = NULL, lease_until = NULL, done_at = excluded.done_at
     WHERE jobs.state IN ('queued', 'failed', 'needs_key', 'stopped')`,
  );
  const bumpDoneJob = db.prepare(
    `INSERT INTO jobs (library_id, version_id, kind, state, actor, done_at) VALUES (?, ?, ?, 'done', ?, ?)
     ON CONFLICT (version_id, kind) DO UPDATE SET state = 'done', error = NULL, lease_until = NULL,
       done_at = MAX(IFNULL(jobs.done_at, 0) + 1, excluded.done_at)
     WHERE jobs.state IN ('queued', 'failed', 'needs_key', 'stopped', 'done')`,
  );
  db.exec("SAVEPOINT blur_mirror");
  try {
    for (const p of PARTS) {
      const where = p.where ? ` AND ${p.where}` : "";
      if (!db.prepare(`SELECT 1 FROM ${p.table} WHERE version_id = ?${where} LIMIT 1`).get(from)) continue;
      const has = !!db.prepare(`SELECT 1 FROM ${p.table} WHERE version_id = ?${where} LIMIT 1`).get(to);
      if (has && (!replace || p.keep)) {
        if (p.job && owner) doneJob.run(owner.library_id, to, p.job, owner.created_by, now);
        continue;
      }
      if (p.job && owner) bumpDoneJob.run(owner.library_id, to, p.job, owner.created_by, now);
      // a result made again replaces the copy's made rows only; the first copy takes the person's too
      const rows = `${where}${has && p.ai ? ` AND ${p.ai}` : ""}`;
      const cols = colsOf(db, p.table).filter((c) => c !== "version_id");
      const stampCol = !p.keep ? cols.find((c) => c === "created_at" || c === "at") : undefined;
      let stamp = now;
      if (stampCol && has) {
        const prev = (db.prepare(`SELECT MAX(${stampCol}) AS m FROM ${p.table} WHERE version_id = ?${rows}`).get(to) as { m: number | null } | undefined)?.m ?? 0;
        stamp = Math.max(now, prev + 1);
      }
      if (has) {
        db.prepare(`DELETE FROM ${p.table} WHERE version_id = ?${rows}`).run(to);
        if (p.fts) db.prepare(`DELETE FROM ${p.fts.table} WHERE version_id = ?`).run(to);
      }
      const selectCols = cols.map((c) => (c === stampCol ? "?" : c));
      const selectArgs = stampCol ? [to, stamp, from] : [to, from];
      db.prepare(`INSERT OR REPLACE INTO ${p.table} (version_id, ${cols.join(", ")}) SELECT ?, ${selectCols.join(", ")} FROM ${p.table} WHERE version_id = ?${rows}`).run(...selectArgs);
      if (p.fts) db.prepare(`INSERT INTO ${p.fts.table} (version_id, ${p.fts.cols.join(", ")}) SELECT ?, ${p.fts.cols.join(", ")} FROM ${p.fts.table} WHERE version_id = ?`).run(to, from);
      if (p.table === "descriptions") described = true;
      if (p.table === "stretches") shots = true;
      if (p.table === "embeddings" || p.table === "pictures") vectorsMirrored = true;
      if (p.table === "derivatives") phashMirrored = true;
    }
    // the level and cut finder the shots were read at, so no sweep reads them again for a level that differs
    db.prepare(
      `UPDATE asset_versions SET look_level = IFNULL(look_level, (SELECT look_level FROM asset_versions WHERE id = ?)), cuts_by = IFNULL(cuts_by, (SELECT cuts_by FROM asset_versions WHERE id = ?)) WHERE id = ?`,
    ).run(from, from, to);
    db.exec("RELEASE blur_mirror");
  } catch (e) {
    db.exec("ROLLBACK TO blur_mirror");
    db.exec("RELEASE blur_mirror");
    throw e;
  }
  if (vectorsMirrored) invalidateVectors(db, undefined, to);
  if (phashMirrored) invalidatePhashIndex(db, to);
  if (described || shots) reindex(db, to, described, shots);
  return described;
}

/** A job done on an original: its blurred copies take the new result (jobs.ts finishJob). */
export function mirrorFromOriginal(db: DatabaseSync, versionId: string): void {
  const copies = db.prepare(`SELECT copy FROM (${PAIRS}) WHERE original = ?`).all(versionId) as { copy: string }[];
  for (const c of copies) mirrorTo(db, versionId, c.copy, true);
}

/**
 * Every blurred copy takes what its original has and it lacks: each minute, for what lands later (a timeline). One query
 * per part finds the pairs short of it, so a library of a thousand pairs with nothing new reads eight queries, not thousands.
 */
export function mirrorBlurred(db: DatabaseSync): number {
  const short = new Map<string, string>();
  for (const p of PARTS) {
    const where = p.where ? ` AND ${p.where}` : "";
    const rows = db
      .prepare(
        `SELECT copy, original FROM (${PAIRS}) WHERE EXISTS (SELECT 1 FROM ${p.table} WHERE version_id = original${where})
           AND NOT EXISTS (SELECT 1 FROM ${p.table} WHERE version_id = copy${where})`,
      )
      .all() as { copy: string; original: string }[];
    for (const r of rows) short.set(r.copy, r.original);
  }
  for (const [copy, original] of short) mirrorTo(db, original, copy);
  endPicturesOfOriginals(db);
  return short.size;
}

/**
 * What shows the blur is made from the copy (above): a card picture, strip or proxy still queued on an original whose
 * blurred copy plays in its place ends. Nothing may be cut of that original and no screen would show it, so the job
 * waited for good: counted on the Activity list and as a step of every run its clip was in, and never taken.
 */
function endPicturesOfOriginals(db: DatabaseSync): void {
  db.prepare(
    `UPDATE jobs SET state = 'stopped', lease_until = NULL, error = NULL
     WHERE state = 'queued' AND kind IN ('send', 'thumb', 'sprite', 'proxy')
       AND EXISTS (SELECT 1 FROM asset_versions o JOIN assets a ON a.id = o.asset_id JOIN asset_versions b ON b.id = a.current_version_id WHERE o.id = jobs.version_id AND ${pairOn("b", "o")})`,
  ).run();
}

// the clip's search row reads the description of its current version (query.ts indexAsset), and a shot's row the line
// shown, the person's where they wrote one (stretches.ts indexStretches). Loaded when used: those modules reach most of
// the library's, and this one is read by the job queue itself
function reindex(db: DatabaseSync, versionId: string, described: boolean, shots: boolean): void {
  const a = db.prepare("SELECT asset_id FROM asset_versions WHERE id = ?").get(versionId) as { asset_id: string } | undefined;
  if (described && a) void import("./query").then(({ indexAsset }) => indexAsset(db, a.asset_id)).catch((e) => console.warn("[library] blurred copy search row:", e));
  if (shots) void import("./stretches").then(({ indexStretches }) => indexStretches(db, versionId)).catch((e) => console.warn("[library] blurred copy shots search:", e));
}
