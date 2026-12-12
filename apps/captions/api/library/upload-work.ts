import { hostsOriginals, hostsProxies, type LibraryUpload } from "../../contracts/library";
import { SERVER_PROXY_SQL, STORED_ORIGINAL_SQL, storedOriginal } from "./availability";
import { BLUR_SQL, finalsUpload, libraryDb, librarySetting, libraryUpload, linkOriginal, makesProxyOf, versionUpload } from "./db";
import { enqueueJob, type JobRow } from "./jobs";
import type { ProbeSummary } from "./media/probe";
import { wantsProxy } from "./media/proxy";

type Source = {
  id: string; asset: string; lib: string; by: string; kind: string; bytes: number; probe: string | null;
  skip: number; blur: number; proxy: "yes" | "no" | null; fin: number; revision: number;
  mac_path: string | null; computer: string | null; original: number; hosted: number; cached: number;
  active: number; linked: number; pending: number;
};

// Read the whole selection with one statement for a preview. The same query, by version, runs at
// intake and completion. A different current version, hidden or trashed asset no longer matches.
function sources(library: string | null, version?: string): Source[] {
  return libraryDb().prepare(`
    SELECT v.id, a.id AS asset, a.library_id AS lib, v.created_by AS by, a.kind, v.bytes, v.probe, a.proxy, a.upload IS 'no' AS skip,
      l.hosting_revision AS revision, v.mac_path, v.source_path IS NOT NULL AS linked,
      (v.blurred_of IS NULL AND ${BLUR_SQL} = 'yes') AS blur,
      EXISTS (SELECT 1 FROM collection_items ci JOIN collections fc ON fc.id = ci.collection_id
        WHERE ci.asset_id = a.id AND fc.parent_id IS NULL AND fc.kind = 'manual' AND fc.name = 'Finals') AS fin,
      ${STORED_ORIGINAL_SQL} AS original, ${SERVER_PROXY_SQL} AS hosted,
      EXISTS (SELECT 1 FROM phone_receipts pr WHERE pr.version_id = v.id AND pr.removed_at IS NULL AND pr.source_key = v.source_key) AS pending,
      EXISTS (SELECT 1 FROM version_places p WHERE p.version_id = v.id AND p.kind = 'proxy' AND p.state IN ('verified','found')) AS cached,
      (SELECT p.device FROM version_places p WHERE p.version_id = v.id AND p.kind = 'original' AND p.state IN ('verified','found')
        ORDER BY p.state = 'verified' DESC, p.checked_at DESC, p.device LIMIT 1) AS computer,
      EXISTS (SELECT 1 FROM jobs j WHERE j.version_id = v.id AND j.kind IN ('send','proxy') AND j.state IN ('queued','running')) AS active
    FROM assets a JOIN asset_versions v ON v.id = a.current_version_id JOIN libraries l ON l.id = a.library_id
    WHERE ${version ? "v.id = ?" : "a.library_id = ?"} AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL
    ORDER BY v.id`).all(version ?? library) as Source[];
}

export interface UploadChoice {
  v: Source;
  policy: string;
  original: boolean;
  proxy: boolean;
  localProxy: boolean;
  excepted: boolean;
  job: "send" | "proxy";
}

function choice(v: Source, upload: LibraryUpload, generate: boolean): UploadChoice {
  const on = v.proxy === "yes" || (v.proxy !== "no" && generate);
  const video = v.kind === "video" || v.kind === "audio";
  const proxyWanted = on && video && hostsProxies(upload) && (!v.probe || wantsProxy(JSON.parse(v.probe) as ProbeSummary, { cloud: true, on }));
  const excepted = !!(v.skip || v.blur || v.pending);
  const original = !excepted && hostsOriginals(upload) && !v.original;
  const proxy = !excepted && proxyWanted && !v.hosted;
  const localProxy = !v.cached && !v.hosted && on && v.kind === "video" && !!v.probe &&
    !hostsProxies(upload) && wantsProxy(JSON.parse(v.probe) as ProbeSummary, { cloud: false, on });
  return {
    v, original, proxy, localProxy, job: v.original ? "proxy" : "send",
    excepted: excepted || (video && hostsProxies(upload) && v.proxy === "no"),
    policy: JSON.stringify([v.id, v.revision, upload, v.skip, v.blur, v.fin, v.proxy, v.pending]),
  };
}

export function uploadChoices(library: string): UploadChoice[] {
  const source = libraryUpload(library);
  const finals = finalsUpload(library);
  const generate = librarySetting(library, "proxy");
  return sources(library).map((v) => choice(v, v.skip ? "none" : v.fin ? finals : source, generate));
}

function current(version: string) {
  const v = sources(null, version)[0];
  return v && choice(v, versionUpload(version), makesProxyOf(v.lib, version));
}

export function queueUpload(c: UploadChoice, requestedBy: string, batch: string | null): void {
  const db = libraryDb();
  const { v, job } = c;
  if (job === "send") {
    db.prepare("UPDATE asset_versions SET from_path = mac_path, from_device = mac_device WHERE id = ? AND mac_path IS NOT NULL").run(v.id);
  }
  enqueueJob(db, v.lib, v.id, job, v.by, true);
  db.prepare(`INSERT OR REPLACE INTO library_upload_work (job_id, policy, requested_by, batch, queued_at)
    SELECT id, ?, ?, ?, ? FROM jobs WHERE version_id = ? AND kind = ? AND state = 'queued'`)
    .run(c.policy, requestedBy, batch, Date.now(), v.id, job);
}

/** Only called for a new version or when a blur decision finishes. A repeated folder listing never
 * calls this for an existing version. Failed or stopped work is retried only by an explicit action. */
export function followUpload(version: string): void {
  const c = current(version);
  if (!c || !c.v.mac_path) return;
  const { v } = c;
  const db = libraryDb();
  const has = (kind: string) => db.prepare("SELECT 1 FROM jobs WHERE version_id = ? AND kind = ?").get(version, kind);
  // A local playback proxy may be made during blur. Keep it local even if the hosting
  // settings change before the job is claimed. No upload is scheduled until blur finishes.
  if (c.localProxy && !has("proxy")) queueUpload({ ...c, job: "proxy" }, v.by, null);
  if (v.blur) return;
  // A direct add still needs its computer to probe it, even when no proxy can be made.
  const needsProbe = !v.probe && hostsProxies(versionUpload(version)) && (v.kind === "video" || v.kind === "audio");
  if ((c.original || c.proxy || needsProbe) && !has(c.job)) queueUpload(c, v.by, null);
}

type Work = Pick<JobRow, "id" | "kind" | "version_id">;

/** Existing work, explicit share links, and jobs outside the hosting workflow keep their own gates. */
export function uploadWorkCurrent(job: Work): boolean {
  if ((job.kind !== "send" && job.kind !== "proxy") || !job.version_id) return true;
  const work = libraryDb().prepare("SELECT policy FROM library_upload_work WHERE job_id = ?").get(job.id) as { policy: string } | undefined;
  if (!work) return true;
  return current(job.version_id)?.policy === work.policy;
}

export function sendingOriginal(version: string): boolean {
  return (hostsOriginals(versionUpload(version)) || linkOriginal(version)) && !storedOriginal(version);
}
