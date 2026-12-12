export const PHONE_SCHEMA = `
  CREATE TABLE phone_receipts (
    version_id TEXT PRIMARY KEY REFERENCES asset_versions(id) ON DELETE CASCADE,
    source_key TEXT NOT NULL, sha256 TEXT, bytes INTEGER NOT NULL,
    computer TEXT, folder TEXT, target TEXT, path TEXT, verified_at INTEGER, removed_at INTEGER,
    removing INTEGER NOT NULL DEFAULT 0, error TEXT
  );
  CREATE TABLE folder_scans (
    library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
    folder_id TEXT NOT NULL, computer TEXT NOT NULL, revision TEXT NOT NULL, run TEXT NOT NULL,
    requested INTEGER, started INTEGER NOT NULL, updated INTEGER NOT NULL, finished INTEGER, last_success INTEGER,
    found INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(library_id, folder_id, computer)
  );
  CREATE INDEX folder_scans_reader ON folder_scans(computer, folder_id, revision, requested);
`;
