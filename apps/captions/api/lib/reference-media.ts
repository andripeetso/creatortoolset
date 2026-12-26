import type { ContextItem, ReferenceAttachment } from "../../contracts/creative-context";
import { isWindowsPath } from "../../contracts/places";
import { clipsHere, ensureLibrary, librariesHere, libraryRole, mainSourceFor } from "../library/access";
import { libraryDb } from "../library/db";
import { hasMembers } from "../library/upload-gate";
import { whereIs } from "../library/whereis";
import { findUser, LOCAL_USER, mayChange, mayUse } from "../users";
import { mediaDigest, mediaVersion, recordAttachment, savedReferences, waitingAttachments, type Scope } from "./creative-references";
import { sha256File } from "./uploads";
import { explicitWorkspaceId, workspaceScope } from "./workspace-scope";
import { workspacePermissionsOf } from "./workspaces";

const account = (name: string) => findUser(name) ?? (name === LOCAL_USER.username ? LOCAL_USER : null);
const mediaAccess = async ({ username, workspace }: Scope) => {
  const user = account(username);
  if (!user || (workspace && !(await explicitWorkspaceId(user, workspace)))) return null;
  return mayUse(user, "media", workspace ? workspacePermissionsOf(username, workspace) : null) ? user : null;
};
const unavailable: ReferenceAttachment = { state: "incomplete", reason: "No access to the original in this workspace." };

function intake(scope: Scope, source: string) {
  const [, library, upload] = source.split(":");
  if (!library || !upload) return;
  return libraryDb().prepare("SELECT state,version_id FROM uploads WHERE id=? AND library_id=? AND created_by=?")
    .get(upload, library, scope.username) as { state: string; version_id: string | null } | undefined;
}

/** Look up an exact recorded version, never the asset's latest revision. No downloads or probes on a read. */
export async function availableAttachment(scope: Scope, item: ContextItem): Promise<ReferenceAttachment | undefined> {
  const source = item.source ?? (item.version_id && "media:" + item.version_id);
  if (!source) return;
  if (source === item.imageSource || (source.startsWith("paste:") && item.text)) return { state: "saved" };
  if (source.startsWith("image:")) return { state: "incomplete", reason: "The original picture could not be recovered." };
  let version = mediaVersion(item);
  const sha256 = mediaDigest(item);
  if (!version && source.startsWith("intake:")) {
    const row = intake(scope, source);
    if (!row?.version_id) return row && ["open", "finishing"].includes(row.state)
      ? { state: "pending", reason: "Upload in progress." }
      : { state: "incomplete", reason: "No completed upload was found." };
    version = row.version_id;
  }
  if (!version && item.attachment?.save_id && sha256) {
    const library = item.attachment.save_id.split(":")[0];
    const saved = libraryDb().prepare(`SELECT v.id FROM asset_versions v JOIN assets a ON a.id=v.asset_id
      WHERE a.library_id=? AND (v.full_sha256=? OR v.sha256=?) AND a.trashed_at IS NULL LIMIT 1`)
      .get(library, sha256, sha256) as { id: string } | undefined;
    version = saved?.id;
  }
  if (!version) return item.attachment ?? { state: "pointer", reason: "Only the original location is saved." };
  if (!(await mediaAccess(scope))) return unavailable;
  const id = version;
  const clip = await workspaceScope.run({ id: scope.workspace }, () => clipsHere(scope.username, [id]));
  if (!clip?.length) return unavailable;
  const row = libraryDb().prepare("SELECT full_sha256,sha256 FROM asset_versions WHERE id=?").get(id);
  const current = [row?.full_sha256, row?.sha256].find(v => typeof v === "string" && /^[a-f0-9]{64}$/i.test(v)) as string | undefined;
  if (sha256 && !current)
    return { state: "incomplete", reason: "The original digest has not been verified.", version_id: id, sha256 };
  if (sha256 && current && current.toLowerCase() !== sha256.toLowerCase())
    return { state: "incomplete", reason: "The recorded digest differs from this version.", version_id: id, sha256 };
  const location = whereIs(id);
  const details = { version_id: id, sha256: sha256 ?? current };
  if (location?.server.original || location?.computers.some(c => c.original?.state === "verified" || c.original?.state === "found"))
    return { state: "saved", ...details, reason: "Original registered in the Media Library." };
  const proxy = location?.server.proxy || location?.computers.some(c => c.proxy && c.proxy.state !== "gone");
  const away = location?.computers.some(c => c.diskAway);
  return { state: "incomplete", ...details, reason: proxy ? "Only a proxy is available." :
    away ? "The disk with this original is disconnected." : "Original missing or not checked yet." };
}

// Match a path only at capture, under the sender's library access. Later reads always use this
// exact version even if another clip takes its place on disk. Never open a supplied filesystem path.
async function identifyLocal(scope: Scope, item: ContextItem): Promise<ReferenceAttachment> {
  if (!(await mediaAccess(scope))) return unavailable;
  const libraries = (await librariesHere(scope.username)).map(l => l.id);
  const rows = libraryDb().prepare(`SELECT DISTINCT v.id FROM asset_versions v JOIN assets a ON a.id=v.asset_id
    LEFT JOIN version_places p ON p.version_id=v.id AND p.kind='original'
    WHERE a.library_id IN (SELECT value FROM json_each(?)) AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL
    AND (p.path=? OR v.mac_path=? OR v.source_path=?)`).all(JSON.stringify(libraries), item.source!, item.source!, item.source!);
  if (rows.length !== 1) return { state: "pointer", reason: "No unique Media Library version at this location." };
  return await availableAttachment(scope, { ...item, source: "media:" + rows[0].id }) ?? unavailable;
}

async function promote(scope: Scope, fileId: string): Promise<ReferenceAttachment> {
  const user = await mediaAccess(scope);
  if (!user || !mayChange(user, "media", scope.workspace ? workspacePermissionsOf(scope.username, scope.workspace) : null)) return unavailable;
  const { fileOf, uploadOf, useFile } = await import("../assistant-files");
  const upload = await uploadOf(scope.username, fileId);
  if (!upload) return { state: "incomplete", reason: "Temporary upload no longer available." };
  if (!("file" in upload)) return { state: "pending", reason: "Upload in progress." };
  // Personal references must not silently publish private chat attachments into a shared workspace.
  if (await mainSourceFor(scope.username)) return { state: "pointer", reason: "Use the workspace’s media plug-in to keep this file." };
  const lib = await ensureLibrary(scope.username);
  if (!lib || !libraryRole(scope.username, lib) || await hasMembers(lib))
    return { state: "pointer", reason: "Add this file to the shared Media Library to preserve it for the team." };
  const sha256 = await sha256File(fileOf(scope.username, fileId));
  // useFile handles the existing upload preferences, local-only computer saves, deduplication and storage checks.
  const saved = await useFile(user, fileId, "library");
  if (saved.waiting) return { state: "pending", save_id: saved.id, sha256, reason: "Waiting for a computer to save the original." };
  if (!saved.versionId) return { state: "incomplete", sha256, reason: "No Media Library version was returned." };
  // Duplicate imports may point at a newer revision of the asset. Prefer the actual original digest.
  const row = libraryDb().prepare("SELECT id FROM asset_versions WHERE asset_id=? AND (sha256=? OR full_sha256=?) LIMIT 1")
    .get(saved.id, sha256, sha256);
  return { state: "saved", version_id: row ? String(row.id) : saved.versionId, sha256 };
}

const pending = new Map<string, Promise<void>>();
/** No model, no blocking upload on the chat path. Retry a failed or interrupted part through Import older chats. */
export function preserveAttachment(scope: Scope, item: ContextItem) {
  if (!item.source || item.receipt === "deleted" || item.origin !== "chat") return;
  const source = item.source;
  const local = source.startsWith("/") || isWindowsPath(source);
  if (!local && !/^(file|intake|media):/.test(source)) return;
  const key = JSON.stringify([scope.username, scope.workspace, item.id]);
  const running = pending.get(key);
  if (running) return running;
  const prior = item.receipt === "existing" ? savedReferences(scope, item.id)[0]?.attachment : item.attachment;
  if (prior?.version_id || prior?.save_id || (local && prior?.state === "pointer")) return;
  recordAttachment(scope, item.id, source, { state: "pending" });
  const job = workspaceScope.run({ id: scope.workspace }, async () => {
    try {
      const result = local ? await identifyLocal(scope, item)
        : source.startsWith("file:") ? await promote(scope, source.slice(5))
        : await availableAttachment(scope, item);
      if (result) recordAttachment(scope, item.id, source, result);
    } catch {
      recordAttachment(scope, item.id, source, { state: "failed", reason: "Could not save the original. Retry with Import older chats." });
    }
  }).catch(() => console.warn("[assistant] Could not update attachment status", item.id)).finally(() => pending.delete(key));
  pending.set(key, job);
  return job;
}

export async function finishReferences(username: string, source: string) {
  for (const row of waitingAttachments(username, source)) {
    const scope = { username, workspace: row.workspace };
    const item = savedReferences(scope, row.id)[0];
    if (item?.source === source) await preserveAttachment(scope, item);
  }
}
