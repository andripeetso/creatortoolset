import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { blobs, libraryDb, meter, rememberObject, storeOf } from "./db";
import type { Derived, DerivedFile } from "./derived";
import { noteStrip } from "./media/sprite";
import { originalKeyWithExt } from "./storage/bunny";

const NAMES: Record<Exclude<DerivedFile, "original">, string> = { proxy: "proxy.mp4", thumb: "thumb.jpg", wave: "wave.json", sprite: "sprite.jpg" };

type Version = { id: string; library_id: string; title: string; source_key: string; source_path: string | null; from_path: string | null };

export async function storeDerivedFiles(v: Version, files: Derived["files"], guard: () => Promise<void>, keepSource = false) {
  if (!Object.keys(files).length) return;
  const db = libraryDb();
  // Never overwrite a live key before a computer's claim is checked. A result owns
  // its own keys until all files, references and usage can be published together.
  const base = `libraries/${v.library_id}/v/${v.id}/${randomUUID()}`;
  const staged: { name: DerivedFile; key: string; store: ReturnType<typeof storeOf>; bytes: number; strip?: Buffer }[] = [];
  const replaced: string[] = [];
  try {
    for (const [name, file] of Object.entries(files) as [DerivedFile, string][]) {
      const strip = name === "sprite" ? await readFile(file) : undefined;
      await guard();
      let key = base + "/" + (name === "original" ? "source" : NAMES[name]);
      const store = storeOf(key);
      if (name === "original" && store.kind === "bunny") key = originalKeyWithExt(key, v.source_path ?? v.from_path ?? v.title);
      const item = { name, key, store, bytes: 0, strip };
      staged.push(item);
      item.bytes = (await store.put(key, file)).bytes;
    }
    await guard();
    if (staged.length) {
      db.exec("BEGIN IMMEDIATE");
      try {
        if (!db.prepare("SELECT 1 FROM asset_versions WHERE id=? AND source_key=?").get(v.id, v.source_key))
          throw new Error("The original changed during upload");
        for (const { name, store, key, bytes, strip } of staged) {
          if (storeOf(key) !== store) throw new Error("The storage destination changed during upload");
          rememberObject(key, bytes);
          if (store.kind !== "local") meter(v.library_id, bytes);
          if (name === "original") {
            db.prepare("UPDATE asset_versions SET source_key=?, mac_path=NULL, mac_device=NULL WHERE id=?").run(key, v.id);
            continue;
          }
          const old = db.prepare("SELECT storage_key FROM derivatives WHERE version_id=? AND kind=?").get(v.id, name) as { storage_key: string | null } | undefined;
          if (old?.storage_key) replaced.push(old.storage_key);
          db.prepare("INSERT OR REPLACE INTO derivatives (version_id, kind, storage_key, bytes) VALUES (?, ?, ?, ?)").run(v.id, name, key, bytes);
          if (name === "proxy" && !keepSource && !staged.some(f => f.name === "original") &&
              (v.source_key.startsWith("mac:") || v.source_key === old?.storage_key)) {
            db.prepare("UPDATE asset_versions SET source_key=? WHERE id=?").run(key, v.id);
          }
          if (strip) noteStrip(db, v.id, strip);
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
  } catch (error) {
    // Delete from the store that received the bytes even if the setting changed.
    await Promise.all(staged.map(({ store, key }) => store.delete(key)));
    throw error;
  }
  for (const key of replaced) {
    const used = db.prepare(`SELECT 1 FROM asset_versions WHERE source_key=? UNION ALL SELECT 1 FROM derivatives WHERE storage_key=?
      UNION ALL SELECT 1 FROM copy_sends WHERE storage_key=? UNION ALL SELECT 1 FROM phone_receipts WHERE source_key=? AND removed_at IS NULL`).get(key, key, key, key);
    if (!used && key.startsWith(`libraries/${v.library_id}/v/${v.id}/`)) await blobs.delete(key);
  }
}
