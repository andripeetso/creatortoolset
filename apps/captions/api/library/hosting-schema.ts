/** Last observed object sizes. Absence means unchecked, a NULL size means a confirmed missing object.
 * Each key names a single destination (db.ts storeOf). Moving proxies invalidates the old observations. */
export const HOSTING_SCHEMA = `
  CREATE TABLE library_object_checks (
    storage_key TEXT PRIMARY KEY,
    bytes INTEGER,
    checked_at INTEGER NOT NULL
  );
  ALTER TABLE libraries ADD COLUMN hosting_revision INTEGER NOT NULL DEFAULT 0;
  CREATE TRIGGER library_hosting_change AFTER UPDATE OF settings,storage_config,storage_kind ON libraries
  WHEN json_extract(old.settings,'$.upload','$.finalsUpload','$.proxy','$.blurFaces','$.proxyQuality')
       IS NOT json_extract(new.settings,'$.upload','$.finalsUpload','$.proxy','$.blurFaces','$.proxyQuality')
       OR old.storage_config IS NOT new.storage_config OR old.storage_kind IS NOT new.storage_kind
  BEGIN
    UPDATE libraries SET hosting_revision = hosting_revision + 1 WHERE id = new.id;
  END;
  CREATE TABLE library_upload_work (
    job_id INTEGER PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
    batch TEXT,
    policy TEXT NOT NULL,
    requested_by TEXT NOT NULL,
    queued_at INTEGER NOT NULL
  );
`;
