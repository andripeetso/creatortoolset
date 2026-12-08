import { existsSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import path from "node:path";
import { SOUNDS } from "../../../contracts/library";
import { libraryDb, playOf } from "../../library/db";
import { probeShortAudioMetrics, type ProbeSummary } from "../../library/media/probe";
import { wordsOf } from "../../library/transcribe";
import { readable } from "../media";
import { seesClip } from "../store";

/**
 * Deterministic precomputed context packager for the Universal Render Sandbox (`GAP-15`).
 *
 * Mounts only workspace-authorized Media Library assets into `<workdir>/assets/` as read-only
 * aliases (`$ASSET_0`, `$ASSET_1`, ...) and builds an in-memory context pack with precomputed
 * durations, dimensions, FPS, word timestamps, and SFX catalog onset/RMS metrics.
 */

export const SANDBOX_MAX_ASSETS = 32;

export interface SandboxAssetEntry {
  alias: string;
  versionId: string;
  kind: "video" | "audio" | "image";
  title: string;
  durS: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  onsetS?: number;
  activeRmsDbfs?: number;
  peakDbfs?: number;
  words?: Array<{ start: number; end: number; text: string }>;
  /** Symlinked path inside the ephemeral sandbox workdir (never raw host DB/storage paths). */
  sandboxPath: string;
  /** Relative path inside the sandbox workdir (e.g. `assets/ASSET_0.mp4`). */
  relPath: string;
}

export interface SandboxSfxCatalogItem {
  versionId: string;
  title: string;
  durS: number;
  onsetS?: number;
  activeRmsDbfs?: number;
  peakDbfs?: number;
}

export interface SandboxContextPack {
  version: 1;
  editId: string;
  variant: string;
  width: number;
  height: number;
  fps: number;
  durationS: number;
  assets: Array<Omit<SandboxAssetEntry, "sandboxPath">>;
  sfxCatalog: SandboxSfxCatalogItem[];
}

export interface MountedSandboxContext {
  context: SandboxContextPack;
  /** Map from alias (`$ASSET_0`, `ASSET_0`, or `versionId`) to resolved sandbox symlink path. */
  aliasPaths: Record<string, string>;
  /** Map from alias (`$ASSET_0`, `ASSET_0`, or `versionId`) to full entry metadata. */
  byAlias: Record<string, SandboxAssetEntry>;
  entries: SandboxAssetEntry[];
}

const VALID_ID = /^[A-Za-z0-9_-]{2,80}$/;

function parseProbe(raw: string | null): ProbeSummary | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ProbeSummary;
  } catch {
    return null;
  }
}

function extForKind(sourceKey: string, kind: string): string {
  const ext = path.extname(sourceKey).toLowerCase();
  if (/^\.[a-z0-9]{2,5}$/.test(ext)) return ext;
  if (kind === "audio") return ".wav";
  if (kind === "image") return ".png";
  return ".mp4";
}

/**
 * Authorizes and mounts requested Media Library version IDs into `<workdir>/assets/`,
 * refusing any path traversal or cross-workspace asset access.
 */
export async function buildSandboxContext(opts: {
  actor: string;
  editId: string;
  variant: string;
  workdir: string;
  width: number;
  height: number;
  fps: number;
  durationS: number;
  assetIds?: string[];
  signal?: AbortSignal;
}): Promise<MountedSandboxContext> {
  const db = libraryDb();
  const assetsDir = path.join(opts.workdir, "assets");
  await mkdir(assetsDir, { recursive: true });

  const requested = [...new Set((opts.assetIds ?? []).map((x) => x.trim()).filter(Boolean))];
  if (requested.length > SANDBOX_MAX_ASSETS) {
    throw new Error(`Sandbox request exceeds ${SANDBOX_MAX_ASSETS} asset limit (got ${requested.length}).`);
  }
  for (const id of requested) {
    if (!VALID_ID.test(id) || id.includes("..") || id.includes("/") || id.includes("\\")) {
      throw new Error(`Invalid asset ID "${id}" — only Media Library version IDs are allowed in render_sandbox.`);
    }
  }

  const rowStmt = db.prepare(
    `SELECT v.id, v.source_key, v.probe, a.library_id, a.kind, a.title
     FROM asset_versions v
     JOIN assets a ON a.id = v.asset_id
     WHERE v.id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL`,
  );

  const entries: SandboxAssetEntry[] = [];
  const aliasPaths: Record<string, string> = {};
  const byAlias: Record<string, SandboxAssetEntry> = {};
  let primaryLibraryId: string | null = null;

  for (let i = 0; i < requested.length; i++) {
    if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("aborted");
    const versionId = requested[i]!;
    const playId = playOf(versionId);
    const row = rowStmt.get(playId) as
      | { id: string; source_key: string; probe: string | null; library_id: string; kind: string; title: string }
      | undefined;
    if (!row) {
      throw new Error(`Asset version "${versionId}" was not found in the Media Library.`);
    }
    if (!(await seesClip(opts.actor, playId))) {
      throw new Error(`Access denied for asset version "${versionId}".`);
    }
    if (!primaryLibraryId) primaryLibraryId = row.library_id;

    const hostFile = await readable(playId, row.source_key);
    if (!hostFile || !existsSync(hostFile)) {
      throw new Error(`Local media file missing for asset "${versionId}".`);
    }

    const aliasKey = `ASSET_${i}`;
    const alias = `$${aliasKey}`;
    const ext = extForKind(row.source_key, row.kind);
    const relPath = `assets/${aliasKey}${ext}`;
    const sandboxPath = path.join(opts.workdir, relPath);
    await symlink(hostFile, sandboxPath);

    const p = parseProbe(row.probe);
    const durS = typeof p?.duration === "number" && Number.isFinite(p.duration) ? p.duration : 0;
    const width = typeof p?.width === "number" && Number.isFinite(p.width) ? p.width : 0;
    const height = typeof p?.height === "number" && Number.isFinite(p.height) ? p.height : 0;
    const fps = typeof p?.fps === "number" && Number.isFinite(p.fps) && p.fps > 0 ? p.fps : 30;
    const hasAudio = row.kind === "audio" || Boolean(p?.acodec);

    let onsetS = typeof p?.onsetS === "number" ? p.onsetS : undefined;
    let activeRmsDbfs = typeof p?.activeRmsDbfs === "number" ? p.activeRmsDbfs : undefined;
    let peakDbfs = typeof p?.peakDbfs === "number" ? p.peakDbfs : undefined;

    if (row.kind === "audio" && (durS === 0 || durS <= 15) && (onsetS === undefined || activeRmsDbfs === undefined)) {
      const m = await probeShortAudioMetrics(hostFile, durS > 0 ? durS : undefined).catch(() => null);
      if (m) {
        onsetS = m.onsetS;
        activeRmsDbfs = m.activeRmsDbfs;
        peakDbfs = m.peakDbfs;
      }
    }

    const rawWords = wordsOf(db, versionId);
    const words = rawWords?.length
      ? rawWords.map((w) => ({ start: w.s, end: w.e, text: w.w }))
      : undefined;

    const kind: "video" | "audio" | "image" =
      row.kind === "audio" ? "audio" : row.kind === "image" ? "image" : "video";

    const entry: SandboxAssetEntry = {
      alias,
      versionId,
      kind,
      title: row.title || versionId,
      durS,
      width,
      height,
      fps,
      hasAudio,
      ...(onsetS !== undefined ? { onsetS } : {}),
      ...(activeRmsDbfs !== undefined ? { activeRmsDbfs } : {}),
      ...(peakDbfs !== undefined ? { peakDbfs } : {}),
      ...(words ? { words } : {}),
      sandboxPath,
      relPath,
    };

    entries.push(entry);
    aliasPaths[alias] = sandboxPath;
    aliasPaths[aliasKey] = sandboxPath;
    aliasPaths[versionId] = sandboxPath;
    byAlias[alias] = entry;
    byAlias[aliasKey] = entry;
    byAlias[versionId] = entry;
  }

  // Expose up to 24 library SFX entries (metadata only) so the recipe has exact onset/RMS awareness
  const sfxCatalog: SandboxSfxCatalogItem[] = [];
  if (primaryLibraryId) {
    try {
      const sfxRows = db
        .prepare(
          `SELECT v.id, a.title, v.probe
           FROM asset_versions v
           JOIN assets a ON a.id = v.asset_id
           JOIN collection_items ci ON ci.asset_id = a.id
           JOIN collections c ON c.id = ci.collection_id
           WHERE a.library_id = ? AND a.kind = 'audio' AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND c.name = ?
           ORDER BY v.created_at DESC
           LIMIT 24`,
        )
        .all(primaryLibraryId, SOUNDS.effect.folder) as Array<{ id: string; title: string; probe: string | null }>;
      for (const r of sfxRows) {
        const p = parseProbe(r.probe);
        sfxCatalog.push({
          versionId: r.id,
          title: r.title,
          durS: typeof p?.duration === "number" ? p.duration : 0,
          ...(typeof p?.onsetS === "number" ? { onsetS: p.onsetS } : {}),
          ...(typeof p?.activeRmsDbfs === "number" ? { activeRmsDbfs: p.activeRmsDbfs } : {}),
          ...(typeof p?.peakDbfs === "number" ? { peakDbfs: p.peakDbfs } : {}),
        });
      }
    } catch {
      /* collections table optional in minimal test fixtures */
    }
  }

  const context: SandboxContextPack = {
    version: 1,
    editId: opts.editId,
    variant: opts.variant,
    width: opts.width,
    height: opts.height,
    fps: opts.fps,
    durationS: opts.durationS,
    assets: entries.map(({ sandboxPath: _p, ...rest }) => rest),
    sfxCatalog,
  };

  return { context, aliasPaths, byAlias, entries };
}
