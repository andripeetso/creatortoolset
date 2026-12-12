import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Context } from "hono";
import {
  ANALYSIS_DEFAULT, cantFind, flagsOf, HOSTED_DEFAULT, hostedSettings, LIBRARY_UPLOADS, LOOK_LEVELS, PROXY_QUALITIES,
  proxyQualityOf, WATCH_MODELS, type LibrarySettings, type LibrarySummary,
} from "../../contracts/library";
import type { LibrarySetupRequest } from "../../contracts/library-setup";
import { FOLDER_LABELS, libraryBase, THIS_COMPUTER, type FolderPlan, type StorageState } from "../../contracts/storage";
import type { AuthVars } from "../auth";
import { folderRevision, restoreFolderPlan, withFolderPlan } from "../devices-storage";
import { deviceOf, isOnline } from "../lib/devices";
import { currentWorkspaceId } from "../lib/workspace-scope";
import { workspaceById } from "../lib/workspaces";
import { mayChange } from "../users";
import { inAskedWorkspace, librariesHere, libraryRole } from "./access";
import { libraryDb } from "./db";
import { settingsOf } from "./routes";
import { watchAllowed } from "./watch";

type C = Context<{ Variables: AuthVars }>;
type Effect = () => void | Promise<void>;
type Patch = (c: C, id: string, patch: { settings: Record<string, unknown> }, effects: Effect[]) => Response;
type Pending = { library: string; operation: string; owner: string; revision: string; before_json: string };
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// The JSON file is published before SQLite commits. Readers see the old snapshot under the storage lock.
// A crash between those writes leaves a durable undo record. Keep only the receipt after completion.
function journal() {
  const db = libraryDb();
  db.exec(`CREATE TABLE IF NOT EXISTS library_setup_operations (
    library TEXT NOT NULL, operation TEXT NOT NULL, owner TEXT NOT NULL, digest TEXT NOT NULL,
    revision TEXT, before_json TEXT, complete INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(library, operation)
  )`);
  return db;
}

/** Before any reader or worker starts, undo interrupted publishes unless a newer configuration has won.
 * A retry can then reuse the reviewed revision and operation id without repeating a completed save. */
export async function recoverLibrarySetups(): Promise<void> {
  const db = journal();
  const pending = db.prepare("SELECT * FROM library_setup_operations WHERE before_json IS NOT NULL").all() as Pending[];
  for (const row of pending) {
    await restoreFolderPlan(row.owner, row.revision, JSON.parse(row.before_json) as StorageState);
    db.prepare("UPDATE library_setup_operations SET before_json = NULL WHERE library = ? AND operation = ? AND complete = 0").run(row.library, row.operation);
  }
}

function current(id: string): LibrarySummary {
  const row = libraryDb().prepare("SELECT name, storage_kind, settings FROM libraries WHERE id = ?").get(id) as {
    name: string; storage_kind: LibrarySummary["storage"]; settings: string;
  };
  return { id, name: row.name, storage: row.storage_kind, settings: settingsOf(row.settings), mayKeepAsFilmed: true };
}

const switches = new Set(["describe", "embed", "pictures", "look", "timeline", "proxy", "transcribe", "lookTalking", "blurFaces", "defaultFolders"]);
function validSettings(changes: Partial<LibrarySettings>) {
  return !!changes && typeof changes === "object" && !Array.isArray(changes) && Object.entries(changes).every(([key, value]) => {
    if (switches.has(key)) return typeof value === "boolean";
    if (key === "upload" || key === "finalsUpload") return LIBRARY_UPLOADS.some((u) => value === u);
    if (key === "organize") return value === "ai" || value === "own";
    if (key === "proxyQuality") return PROXY_QUALITIES.some((q) => value === q.value);
    if (key === "timelineModel") return WATCH_MODELS.some((m) => value === m.value);
    return key === "lookLevel" && LOOK_LEVELS.some((l) => value === l.value);
  });
}

function quickPlan(c: C, body: Record<string, unknown>, workspace: string | null, library: LibrarySummary): LibrarySetupRequest | Response {
  const user = c.get("user").username;
  const host = typeof body.device === "string" ? body.device : "";
  const d = deviceOf(host);
  const local = watchAllowed(user);
  if (!(host === THIS_COMPUTER && local) && d?.owner !== user) return c.json({ error: "Needs a computer of yours" }, 400);
  if (library.settings.setupAt) return c.json(library);
  if (d && !isOnline(d.id)) return c.json({ error: cantFind(d.name) }, 409);
  const selected = typeof body.base === "string" && body.base.trim();
  const base = selected || libraryBase((workspace && workspaceById(workspace)?.name) || "Media Library");
  const rows = (["footage", "projects", "library"] as const).map((role) => ({
    role, path: `${base.replace(/\/+$/, "")}/${FOLDER_LABELS[role]}`, make: true,
  }));
  return {
    operationId: "quick-" + hash([workspace, host, base, body.proxy, body.proxyQuality]),
    workspace, expectedSettings: library.settings,
    folders: { host, rows, preferredPath: rows[0]!.path },
    settings: {
      ...flagsOf(ANALYSIS_DEFAULT), timelineModel: WATCH_MODELS[0]!.value, organize: "ai",
      proxy: body.proxy === true, proxyQuality: proxyQualityOf(body.proxyQuality), defaultFolders: !selected,
      ...(local ? {} : hostedSettings(HOSTED_DEFAULT)),
    },
  };
}

export async function saveLibrarySetup(c: C, patchLibrary: Patch, quick = false): Promise<Response> {
  const user = c.get("user");
  const id = c.req.param("id")!;
  const workspace = (await currentWorkspaceId(user)) ?? null;
  if (!mayChange(user, "media") || !libraryRole(user.username, id) || !(await inAskedWorkspace(user, id)) ||
      !(await librariesHere(user.username, workspace ?? undefined)).some((row) => row.id === id)) {
    return c.json({ error: "Not found", code: "not_found" }, 404);
  }
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object") return c.json({ error: "Check the setup" }, 400);
  const request = quick ? quickPlan(c, body, workspace, current(id)) : body as LibrarySetupRequest;
  if (request instanceof Response) return request;
  const { operationId, settings, expectedSettings, folders } = request;
  if (workspace !== request.workspace) return c.json({ error: "Reopen setup in the selected workspace." }, 409);
  if (typeof operationId !== "string" || !operationId.trim() || !validSettings(settings) || !expectedSettings ||
      (!quick && folders && typeof folders.expectedRevision !== "string")) {
    return c.json({ error: "Check the setup and try again." }, 400);
  }
  const db = journal();
  const digest = hash(request);
  const conflict = () => c.json({ error: "The library changed. Reopen setup to review the current settings." }, 409);
  const replay = () => {
    const row = db.prepare("SELECT digest, complete FROM library_setup_operations WHERE library = ? AND operation = ?")
      .get(id, operationId) as { digest: string; complete: number } | undefined;
    if (row && row.digest !== digest) return conflict();
    if (row?.complete) return c.json(current(id));
    if (!isDeepStrictEqual(current(id).settings, expectedSettings)) return conflict();
  };

  const effects: Effect[] = [];
  const plan: FolderPlan = folders ?? { host: "", rows: [] };
  const response = await withFolderPlan(c, plan, async ({ before, after, publish, activate, rollback }) => {
    const changed = folderRevision(before) !== folderRevision(after);
    const changes = Object.fromEntries(Object.entries(settings).filter(([k, v]) =>
      !expectedSettings.setupAt || v !== expectedSettings[k as keyof LibrarySettings]));
    if (!expectedSettings.setupAt) changes.setupAt = new Date().toISOString();
    if (!changed && !Object.keys(changes).length) return c.json(current(id));
    db.prepare(`INSERT INTO library_setup_operations (library, operation, owner, digest, revision, before_json) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(library, operation) DO UPDATE SET revision = excluded.revision, before_json = excluded.before_json`)
      .run(id, operationId, user.username, digest, folderRevision(after), changed ? JSON.stringify(before) : null);
    const undo = async () => {
      await rollback();
      db.prepare("UPDATE library_setup_operations SET before_json = NULL WHERE library = ? AND operation = ? AND complete = 0")
        .run(id, operationId);
    };
    try {
      await publish(true);
      // Folder validation and publication can take time. Never apply an old draft over a concurrent Settings edit.
      if (!libraryRole(user.username, id) || !isDeepStrictEqual(current(id).settings, expectedSettings)) {
        await undo();
        return conflict();
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        const saved = patchLibrary(c, id, { settings: changes }, effects);
        if (!saved.ok) throw saved;
        db.prepare("UPDATE library_setup_operations SET complete = 1, before_json = NULL WHERE library = ? AND operation = ?")
          .run(id, operationId);
        activate();
        db.exec("COMMIT");
        return saved;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      await undo();
      if (error instanceof Response) return error;
      throw error;
    }
  }, replay);
  if (response.ok) {
    for (const effect of effects) await effect();
  }
  return response;
}
