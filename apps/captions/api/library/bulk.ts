import { DOWNLOAD_KEYS_SQL } from "./availability";
import { hostingApp } from "./hosting";
import { Hono } from "hono";
import { createReadStream, type ReadStream } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { Readable } from "node:stream";
import { ZipFile } from "yazl";
import type { AuthVars } from "../auth";
import { notifyLibraryChanges } from "../lib/events";
import { libraryRole, mayWrite } from "./access";
import { blobs, libraryDb, librarySetting } from "./db";
import { enqueueJob } from "./jobs";
import { downloadName, NOT_HERE, proxyDownloadName } from "./helpers";
import { readerOf } from "./routes";
import { pinCache, unpinCache } from "./storage/cache";
import { downloadKind } from "./upload-gate";
import { assetRef, canSee } from "./sources";
import { learnAll } from "./learn";
import { lookable } from "./shots";

/**
 * The Media Library's moves on many clips at once (the page's selection bar, Library settings → Redo for every clip).
 * Mounted at /api/library. Each clip is checked on its own, as it would be alone: what the caller may not see is left out.
 */

export const bulkApp = new Hono<{ Variables: AuthVars }>();
bulkApp.use("*", notifyLibraryChanges);
bulkApp.route("/", hostingApp);

const db = () => libraryDb();
const notFound = (c: { json: (b: unknown, s: 404) => Response }) => c.json({ error: "Not found", code: "not_found" }, 404);
const MAX_IDS = 500;

/** "clip.mp4", then "clip (2).mp4": two originals with the same name both go in the zip. */
export function uniqueName(name: string, taken: Set<string>): string {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let out = name;
  for (let n = 2; taken.has(out.toLowerCase()); n++) out = `${base} (${n})${ext}`;
  taken.add(out.toLowerCase());
  return out;
}

// GET /api/library/:id/zip?ids=a,b → the originals of those clips as one zip, streamed as it is written (never held whole),
// each named as it downloads alone. A clip the caller may not see (the same check as its media route), one not in this
// library or one whose file is gone is left out; none left: 404.
bulkApp.get("/:id/zip", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  const viewer = await readerOf(user.username, libraryId);
  if (!viewer) return notFound(c);
  const asked = [...new Set((c.req.query("ids") ?? "").split(",").filter(Boolean))];
  const ids = asked.slice(0, MAX_IDS);
  const includeProxies = c.req.query("includeProxies") === "1";
  const check = c.req.query("check") !== undefined;
  const files: { key: string; name: string; size: number }[] = [];
  const taken = new Set<string>();
  const lookup = db().prepare(`SELECT v.id, ${DOWNLOAD_KEYS_SQL} FROM assets a JOIN asset_versions v ON v.id = a.current_version_id
    WHERE a.id = ? AND a.library_id = ? AND a.left_hidden_at IS NULL`);
  for (const id of ids) {
    const v = lookup.get(id, libraryId) as { id: string; originalKey: string | null; proxyKey: string | null } | undefined;
    if (!v || !(await canSee(viewer, assetRef(libraryId, id, v.id)))) continue;
    const version = { id: libraryId, versionId: v.id };
    const proxy = includeProxies && !!v.proxyKey;
    let kind = downloadKind(version, !!v.originalKey, proxy);
    if (!kind) continue;
    let key = kind === "original" ? v.originalKey! : v.proxyKey!;
    try {
      let info = await blobs.stat(key);
      // An unchecked original key may point to a file that's no longer there.
      if (!info && kind === "original" && downloadKind(version, false, proxy) === "proxy") {
        kind = "proxy";
        key = v.proxyKey!;
        info = await blobs.stat(key);
      }
      if (!info) continue;
      files.push({ key, size: info.bytes, name: uniqueName(kind === "original" ? downloadName(v.id) : proxyDownloadName(v.id), taken) });
    } catch {
      return c.json({ error: "Couldn't check all the files. Try the download again." }, 503);
    }
  }
  // Recheck visibility and storage on the download, but never send a different selection from the one just confirmed.
  const zipPlan = createHash("sha256").update(JSON.stringify(files)).digest("hex");
  if (c.req.query("zipPlan") && c.req.query("zipPlan") !== zipPlan)
    return c.json({ error: "The available files changed. Try the download again." }, 409);
  if (!files.length) return c.json({ error: NOT_HERE, code: "not_found" }, 404);
  if (check) return c.json({ files: files.length, leftOut: ids.length - files.length, over: asked.length - ids.length, zipPlan });

  const zip = new ZipFile();
  const output = zip.outputStream as Readable;
  zip.on("error", (err) => output.destroy(err));
  // yazl requests one entry at a time. Pin only that entry, including while it downloads into the cache.
  for (const f of files) {
    zip.addReadStreamLazy(f.name, { compress: false, size: f.size }, async (start) => {
      if (output.destroyed) return;
      pinCache(f.key);
      let reading: ReadStream | undefined;
      const cancel = () => {
        reading?.destroy();
        unpinCache(f.key);
      };
      output.once("close", cancel);
      try {
        const file = await blobs.localCopy(f.key);
        if (output.destroyed) return;
        reading = createReadStream(file);
        reading.once("error", (err) => output.destroy(err));
        reading.once("end", () => {
          output.off("close", cancel);
          unpinCache(f.key);
        });
        start(null, reading);
      } catch (err) {
        output.destroy(err as Error);
      }
    });
  }
  // Stored entries have known lengths. A client can detect an interrupted transfer even after headers were sent.
  let length: number | undefined;
  zip.end(undefined, (size?: number) => { length = size; });
  // Cancellation can arrive before the first read, while the ZIP header is already buffered.
  const chunks = output[Symbol.asyncIterator]();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      output.once("error", (err) => controller.error(err));
    },
    async pull(controller) {
      const chunk = await chunks.next();
      if (controller.desiredSize === null || controller.desiredSize === 0) return;
      if (chunk.done) controller.close();
      else controller.enqueue(chunk.value);
    },
    cancel() {
      output.destroy();
    },
  });
  return new Response(body, {
    headers: {
      "Content-Type": "application/zip",
      ...(length && length > 0 ? { "Content-Length": String(length) } : {}),
      "Content-Disposition": `attachment; filename="Media Library ${files.length} clips.zip"`,
      "Cache-Control": "no-store",
    },
  });
});

/**
 * What can be asked for again on many clips: a fresh transcript, description, search data (vectors), or shot
 * descriptions (the videos that get them: shots.ts lookable; written again only where the context or the level changed).
 */
const REDO = new Set(["transcribe", "describe", "embed", "look"]);

// POST /api/library/:id/jobs { kinds, assetIds?, count? } → { clips }: those jobs queued again on the clips the caller may
// change (every clip in the library when assetIds is left out), with the caller as the actor (their AI and keys). A
// description only for videos; a transcript and search data for videos and sound. `count`: only says how many it would be.
bulkApp.post("/:id/jobs", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  if (!libraryRole(user.username, libraryId)) return notFound(c);
  const b = (await c.req.json().catch(() => null)) as { kinds?: unknown; assetIds?: unknown; count?: unknown } | null;
  const kinds = Array.isArray(b?.kinds) ? b.kinds.filter((k): k is string => typeof k === "string" && REDO.has(k)) : [];
  if (!kinds.length) return c.json({ error: `Nothing to run: kinds may be ${[...REDO].join(", ")}`, code: "invalid" }, 400);
  const asked = Array.isArray(b?.assetIds) ? b.assetIds.filter((x): x is string => typeof x === "string").slice(0, MAX_IDS) : null;
  const rows = (
    asked
      ? asked.map((id) => db().prepare("SELECT id, kind, roll, current_version_id AS v FROM assets WHERE id = ? AND library_id = ? AND trashed_at IS NULL AND left_hidden_at IS NULL").get(id, libraryId))
      : db().prepare("SELECT id, kind, roll, current_version_id AS v FROM assets WHERE library_id = ? AND trashed_at IS NULL AND left_hidden_at IS NULL").all(libraryId)
  ).filter(Boolean) as { id: string; kind: string; roll: string | null; v: string | null }[];
  // the whole library with Transcripts for B-roll off leaves B-roll out; clips picked by hand get what was asked
  const skipB = !asked && !librarySetting(libraryId, "transcribeBroll");
  // described again: what the person's own tags mean is learned first, so this pass already knows (learn.ts)
  if (b?.count !== true && kinds.includes("describe")) await learnAll(db(), libraryId, user.username).catch(() => 0);
  let clips = 0;
  for (const r of rows) {
    const v = r.v;
    const these = kinds.filter((k) => (k === "look" ? !!v && !!lookable(db(), v) : k === "describe" ? r.kind === "video" : (r.kind === "video" || r.kind === "audio") && !(k === "transcribe" && skipB && r.roll === "b")));
    if (!v || !these.length || !(await mayWrite(user.username, libraryId, r.id, v))) continue;
    clips++;
    if (b?.count !== true) for (const k of these) enqueueJob(db(), libraryId, v, k, user.username, true);
  }
  return c.json({ clips });
});

// POST /api/library/:id/retry { assetIds } → { clips, ids }: re-queues failed preparation or upload steps on the selected broken clips
bulkApp.post("/:id/retry", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  if (!libraryRole(user.username, libraryId)) return notFound(c);
  const b = (await c.req.json().catch(() => null)) as { assetIds?: unknown } | null;
  const asked = Array.isArray(b?.assetIds) ? [...new Set(b.assetIds.filter((x): x is string => typeof x === "string"))].slice(0, MAX_IDS) : [];
  if (!asked.length) return c.json({ clips: 0, ids: [] });
  const ids: string[] = [];
  for (const id of asked) {
    const a = db()
      .prepare(
        `SELECT a.current_version_id AS v, v.state, v.source_key, v.created_by
         FROM assets a JOIN asset_versions v ON v.id = a.current_version_id
         WHERE a.id = ? AND a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL`,
      )
      .get(id, libraryId) as { v: string; state: string; source_key: string; created_by: string | null } | undefined;
    if (!a || !(await mayWrite(user.username, libraryId, id, a.v))) continue;
    const failed = db().prepare("SELECT kind, actor FROM jobs WHERE version_id = ? AND state = 'failed'").all(a.v) as { kind: string; actor: string | null }[];
    if (!failed.length && a.state !== "failed") continue;
    for (const j of failed) enqueueJob(db(), libraryId, a.v, j.kind, j.actor ?? a.created_by ?? user.username);
    let open = !!db().prepare("SELECT 1 FROM jobs WHERE version_id = ? AND state IN ('queued', 'running')").get(a.v);
    if (!open && a.state === "failed") {
      enqueueJob(db(), libraryId, a.v, a.source_key.startsWith("mac:") ? "send" : "probe", a.created_by ?? user.username, true);
      open = !!db().prepare("SELECT 1 FROM jobs WHERE version_id = ? AND state IN ('queued', 'running')").get(a.v);
    }
    if (!open) continue;
    if (a.state === "failed") db().prepare("UPDATE asset_versions SET state = 'processing' WHERE id = ? AND state = 'failed'").run(a.v);
    ids.push(id);
  }
  return c.json({ clips: ids.length, ids });
});
