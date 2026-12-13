import { randomUUID } from "node:crypto";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

export function outputMatch(db: DatabaseSync, lib: string, sha?: string, quick?: string, size?: number) {
  return db
    .prepare(
      `SELECT v.id AS versionId, a.id AS assetId FROM output_versions v JOIN outputs a ON a.id=v.asset_id
    WHERE a.library_id=? AND (v.sha256=? OR (v.quick=? AND v.bytes=?)) LIMIT 1`,
    )
    .get(lib, sha || null, quick || null, size ?? null) as { assetId: string; versionId: string } | undefined;
}

export function saveOutput(
  db: DatabaseSync,
  lib: string,
  owner: string,
  file: {
    name: string;
    sha: string;
    size: number;
    key?: string;
    version?: string;
    quick?: string;
    path?: string;
    device?: string;
    probe?: unknown;
    sources: string[];
  },
) {
  const versionId = file.version ?? randomUUID();
  const assetId = randomUUID();
  const now = Date.now();
  const ext = path.extname(file.name).toLowerCase();
  const image = /\.(png|jpg|jpeg|webp)$/.test(ext);
  db.exec("SAVEPOINT delivery");
  try {
    db.prepare(
      `INSERT INTO outputs (id,library_id,kind,title,current_version_id,created_by,created_at,filed_roll,has_review)
      VALUES (?,?,?,?,?,?,?,'none',0)`,
    ).run(assetId, lib, image ? "image" : "video", path.parse(file.name).name, versionId, owner, now);
    db.prepare(
      `INSERT INTO output_versions (id,asset_id,n,source_key,bytes,sha256,mime,probe,state,created_by,created_at,quick,mac_path,mac_device)
      VALUES (?,?,1,?,?,?,?,?,'ready',?,?,?,?,?)`,
    ).run(
      versionId,
      assetId,
      file.key ?? "mac:" + versionId,
      file.size,
      file.sha,
      image ? "image/" + (ext === ".jpg" ? "jpeg" : ext.slice(1)) : ext === ".mov" ? "video/quicktime" : "video/mp4",
      file.probe ? JSON.stringify(file.probe) : null,
      owner,
      now,
      file.quick ?? null,
      file.path ?? null,
      file.device ?? null,
    );
    // A delivered original can keep its source role even when the bytes match.
    db.prepare(
      `INSERT OR IGNORE INTO output_inputs SELECT ?,v.id FROM asset_versions v
      JOIN assets a ON a.id=v.asset_id WHERE a.library_id=? AND a.filed_roll IS NOT 'none' AND a.has_review IS NOT 1
      AND (? IN (v.sha256,v.full_sha256) OR (v.quick=? AND v.bytes=?))`,
    ).run(versionId, lib, file.sha, file.quick ?? null, file.size);
    for (const src of file.sources)
      db.prepare(
        `INSERT OR IGNORE INTO output_inputs SELECT ?,v.id FROM asset_versions v
      JOIN assets a ON a.id=v.asset_id WHERE v.id=? AND a.library_id=?`,
      ).run(versionId, src, lib);
    db.exec("RELEASE delivery");
    return { assetId, versionId };
  } catch (error) {
    db.exec("ROLLBACK TO delivery; RELEASE delivery");
    throw error;
  }
}
