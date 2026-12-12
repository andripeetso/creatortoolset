import { createHash, randomUUID } from "node:crypto";
import { Hono } from "hono";
import type { HostingInventory, HostingPreview } from "../../contracts/library-hosting";
import type { AuthVars } from "../auth";
import { deviceOf } from "../lib/devices";
import { serverKind } from "../lib/env";
import { proxyBytes } from "../work/cache";
import { serverNameOf } from "../work/server-work-routes";
import { givenLibrary, inAskedWorkspace, libraryChanged, libraryRole } from "./access";
import { checkObjects, storedObjects } from "./availability";
import { libraryDb, libraryProxyQuality, proxyPlace } from "./db";
import { assetRef, canSee, libraryGatedByPlugin } from "./sources";
import { queueUpload, uploadChoices, type UploadChoice } from "./upload-work";

export const hostingApp = new Hono<{ Variables: AuthVars }>();
hostingApp.use("/:id/hosting/*", async (c, next) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const memberRead = c.req.method === "GET" && c.req.path.endsWith("/inventory") && await givenLibrary(user.username, id);
  if ((!memberRead && !libraryRole(user.username, id)) || !(await inAskedWorkspace(user, id)))
    return c.json({ error: "Library not found" }, 404);
  return next();
});

// The built-in owner and workspace member policies cover the library. Extra plug-in policies
// can hide individual clips, including from counts and previews.
async function visibleVersions(id: string, username: string): Promise<string | null> {
  if (!libraryGatedByPlugin()) return null;
  const owner = libraryRole(username, id);
  const rows = libraryDb().prepare("SELECT id, current_version_id AS v FROM assets WHERE library_id = ? AND trashed_at IS NULL AND left_hidden_at IS NULL").all(id) as { id: string; v: string }[];
  const allowed: string[] = [];
  for (const row of rows) if (await canSee({ username, role: owner ?? "member", given: owner ? undefined : true }, assetRef(id, row.id, row.v))) allowed.push(row.v);
  return JSON.stringify(allowed);
}

function inventory(id: string, owner: boolean, visible: string | null): HostingInventory {
  const db = libraryDb();
  const { storage_kind } = db.prepare("SELECT storage_kind FROM libraries WHERE id = ?").get(id) as { storage_kind: string };
  const place = (kind: string) => kind === "s3" ? "S3 bucket" : kind === "bunny" ? "Bunny Storage" : "Server disk";
  const counts = db.prepare(`SELECT COUNT(v.source_path) AS linked, COUNT(r.version_id) AS files, COUNT(r.verified_at) AS verified,
      COALESCE(SUM(r.bytes), 0) AS bytes, COALESCE(SUM(EXISTS (SELECT 1 FROM version_places p WHERE p.version_id = v.id
        AND p.kind = 'proxy' AND p.state IN ('verified','found'))), 0) AS cached
    FROM assets a JOIN asset_versions v ON v.id = a.current_version_id
    LEFT JOIN phone_receipts r ON r.version_id = v.id AND r.removed_at IS NULL
    WHERE a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL
    AND (? IS NULL OR v.id IN (SELECT value FROM json_each(?)))`).get(id, visible, visible) as { linked: number; files: number; verified: number; bytes: number; cached: number };
  const jobs = { queued: 0, running: 0, stopped: 0, failed: 0 };
  if (owner) {
    const rows = db.prepare(`SELECT j.state, COUNT(*) AS n FROM library_upload_work w JOIN jobs j ON j.id = w.job_id
      JOIN assets a ON a.current_version_id = j.version_id WHERE j.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL
      AND (? IS NULL OR j.version_id IN (SELECT value FROM json_each(?))) AND w.batch IS NOT NULL
      AND j.state IN ('queued','running','stopped','failed') GROUP BY j.state`).all(id, visible, visible) as { state: keyof typeof jobs; n: number }[];
    for (const row of rows) jobs[row.state] = row.n;
  }
  return {
    owner, server: serverNameOf(serverKind()) ?? "This server",
    originals: storedObjects(id, "original", false, visible), proxies: storedObjects(id, "proxy", false, visible),
    temporary: { files: counts.files, bytes: counts.bytes, verified: counts.verified }, linked: counts.linked, cached: counts.cached,
    originalsStore: place(storage_kind), proxiesStore: place(proxyPlace(id)?.kind ?? storage_kind),
    jobs: owner ? jobs : null,
  };
}

function preview(id: string, visible: string | null) {
  const versions = visible === null ? null : new Set(JSON.parse(visible) as string[]);
  const picked: UploadChoice[] = [];
  const computers = new Map<string, number>();
  const quality = libraryProxyQuality(id);
  const summary: HostingPreview = { token: "", files: 0, originals: 0, originalBytes: 0, proxies: 0, proxyBytes: 0, finals: 0, unavailable: 0, exceptions: 0, active: 0, computers: [] };
  const digest = createHash("sha256").update(id);
  for (const c of uploadChoices(id)) {
    const { v } = c;
    if (versions && !versions.has(v.id)) continue;
    if (c.excepted) summary.exceptions++;
    if (!c.original && !c.proxy) continue;
    if (v.active) { summary.active++; continue; }
    if (!v.original && !v.computer) { summary.unavailable++; continue; }
    const from = v.original ? "Server original" : v.computer!;
    computers.set(from, (computers.get(from) ?? 0) + 1);
    if (c.original) { summary.originals++; summary.originalBytes += v.bytes; }
    if (c.proxy) {
      summary.proxies++;
      summary.proxyBytes += proxyBytes(v.bytes, JSON.parse(v.probe ?? "null")?.duration ?? 0, quality);
    }
    if (v.fin) summary.finals++;
    picked.push(c);
    digest.update(JSON.stringify([c.policy, c.original, c.proxy, from, v.bytes]));
  }
  summary.computers = [...computers].map(([from, files]) => ({ name: from === "Server original" ? from : deviceOf(from)?.name ?? "A computer", files }));
  summary.files = picked.length;
  summary.token = digest.digest("hex");
  return { summary, picked };
}

hostingApp.get("/:id/hosting/inventory", async (c) => {
  const id = c.req.param("id");
  const user = c.get("user").username;
  return c.json(inventory(id, !!libraryRole(user, id), await visibleVersions(id, user)));
});

hostingApp.post("/:id/hosting/check", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json<{ after?: string }>().catch(() => null);
  const result = await checkObjects(id, typeof body?.after === "string" ? body.after : "", await visibleVersions(id, c.get("user").username));
  if (!result.next) libraryChanged(id);
  return c.json(result);
});

hostingApp.get("/:id/hosting/preview", async (c) => {
  const id = c.req.param("id");
  return c.json(preview(id, await visibleVersions(id, c.get("user").username)).summary);
});

hostingApp.post("/:id/hosting/start", async (c) => {
  const id = c.req.param("id");
  const user = c.get("user").username;
  const body = await c.req.json<{ token?: string }>().catch(() => null);
  const visible = await visibleVersions(id, user);
  const db = libraryDb();
  const batch = randomUUID();
  db.exec("BEGIN IMMEDIATE");
  try {
    const { summary, picked } = preview(id, visible);
    if (summary.token !== body?.token) {
      db.exec("ROLLBACK");
      return c.json({ error: "The files or hosting settings changed. Preview the uploads again." }, 409);
    }
    for (const item of picked) queueUpload(item, user, batch);
    db.exec("COMMIT");
    libraryChanged(id);
    return c.json({ queued: picked.length });
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
});

// Match the library's Stop command. Transfers already in progress finish, and unrelated jobs stay queued.
hostingApp.post("/:id/hosting/stop", async (c) => {
  const id = c.req.param("id");
  const visible = await visibleVersions(id, c.get("user").username);
  const result = libraryDb().prepare(`UPDATE jobs SET state = 'stopped', error = NULL
    WHERE library_id = ? AND state = 'queued' AND id IN (SELECT job_id FROM library_upload_work WHERE batch IS NOT NULL)
    AND (? IS NULL OR version_id IN (SELECT value FROM json_each(?)))`).run(id, visible, visible);
  libraryChanged(id);
  return c.json({ stopped: Number(result.changes) });
});
