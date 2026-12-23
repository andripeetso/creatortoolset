/**
 * Item 4B: which place a step goes to (design 5), and what a computer working on a step last said.
 *
 * A core step that reads video or sound (engine.ts `place`) goes to one of the asker's own computers first: one that has
 * every file on it (rank 3), else one that can get the rest as the server's proxies (rank 2); among several of the same
 * rank, load balancing (lib/balance.ts: load, Prefer / Normal / Less often / Off) picks. Only the asker's own computers,
 * and only those whose worker reads this server's package (WORK_MIN). The server (work/server-work.ts) takes such a step
 * only where its video work is on for the edit's workspace: after the asker's computers (none online can take it), or
 * first where the person set it to Prefer; set to Off, or switched off, never, and the step waits with its line.
 */
import path from "node:path";
import type { Device } from "../../contracts/providers";
import type { StorageFolder } from "../../contracts/storage";
import { WORK_MIN, type WorkBeat } from "../../contracts/work";
import { coreKinds, placeOf, type StepContext } from "../editor/engine";
import { atFor, computers, editOf, either, foldersForDevice, foldersOf, jobFiles, lightKey, rankOf, winsClaim, type FileRow } from "../editor/reach";
import { downloadsAllowFor } from "./offline";
import { readEdit, readStep } from "../editor/store";
import { claimsFresh, offOf, readBalance } from "../lib/balance";
import { canClaimFor, deviceOf, devicesForActor, isOnline, isSharedDevice, isThisMachine } from "../lib/devices";
import { serverKind } from "../lib/env";
import { pluginEditorSteps } from "../lib/plugin";
import { folderFor } from "../lib/storage";
import { libraryDb } from "../library/db";
import type { JobRow } from "../library/jobs";
import { libraryWaits } from "./library-package";
import { picturesWait } from "./pictures";
import { serverPreferred, serverWeight, serverWorks, stepWorkspace, stepWorkspaceIds } from "./server-work";
import { mayRunHere } from "./may-run";
import { tasksWait } from "./tasks";

export { mayRunHere };

export interface WorkProgress extends WorkBeat {
  /** the computer's name, as Settings → Devices shows it */
  device: string;
  at: number;
}

/**
 * The gate of a computer kind (analyze's transcripts, a planned script's index), run on the server when a computer
 * claims, since it reads the server's queue and memory. It throws Waiting to put the step back with its line; what it
 * returns goes to the computer as `pkg.gate`. Filled by the step's own module (item 4C); a kind with none runs as is.
 */
export const gates: Partial<Record<string, (ctx: StepContext) => Promise<unknown>>> = {};

/** A computer whose worker reads this server's package. */
const works = (d: Pick<Device, "work">): boolean => (d.work?.v ?? 0) >= WORK_MIN && !d.work?.libraryOnly;
/**
 * A computer a step can be left to. Never This Mac's own app on its own server: it runs no worker there (the Mac app's
 * Worker.swift), the server does those steps itself; left to it, a step would stay queued for good.
 */
const takes = (d: Pick<Device, "id" | "work">): boolean => works(d) && !(serverKind() === "mac" && isThisMachine(d.id));

const variantOf = (job: Pick<JobRow, "version_id">) => {
  const vid = job.version_id ?? "";
  return vid.slice(vid.indexOf(":") + 1);
};

/**
 * Per-tick memoization of placement and ranking inputs: avoids re-querying devices, folders, workspace settings,
 * edit JSON, and job files when scanning a long queue of waiting steps in one idle tick or claim pass.
 */
export interface PlacementMemo {
  off(owner: string): Set<string>;
  workspace(versionId: string | null): string | null;
  workspaceIds(versionId: string | null): string[];
  serverWorks(ws: string | null, actor: string | null): boolean;
  serverWeight(actor: string | null): number;
  serverPreferred(ws: string | null, actor: string | null): boolean;
  downloadsAllow(actor: string): (libraryId: string | undefined) => boolean;
  files(job: Pick<JobRow, "kind" | "version_id">): FileRow[];
  folders(actor: string, device: Device): StorageFolder[];
  onlinePool(actor: string, wsIds: string[]): Device[];
  edit(editId: string): ReturnType<typeof readEdit>;
  postStep(editId: string): ReturnType<typeof readStep<"post">>;
  rank(d: Device, job: Pick<JobRow, "kind" | "version_id" | "actor">, rows: FileRow[], folders: StorageFolder[]): number;
  serverMayTake(job: JobRow): boolean;
  /** Counters for diagnostics and unit tests verifying deduplication within a tick. */
  readonly stats: { hits: number; misses: number };
}

function memoize<K, V>(map: Map<K, V>, key: K, compute: () => V, stats: { hits: number; misses: number }): V {
  if (map.has(key)) {
    stats.hits++;
    return map.get(key)!;
  }
  stats.misses++;
  const v = compute();
  map.set(key, v);
  return v;
}

export function createPlacementMemo(): PlacementMemo {
  const stats = { hits: 0, misses: 0 };
  const offMap = new Map<string, Set<string>>();
  const wsMap = new Map<string, string | null>();
  const wsIdsMap = new Map<string, string[]>();
  const worksMap = new Map<string, boolean>();
  const weightMap = new Map<string, number>();
  const prefMap = new Map<string, boolean>();
  const allowMap = new Map<string, (libraryId: string | undefined) => boolean>();
  const filesMap = new Map<string, FileRow[]>();
  const foldersMap = new Map<string, StorageFolder[]>();
  const poolMap = new Map<string, Device[]>();
  const editMap = new Map<string, ReturnType<typeof readEdit>>();
  const postStepMap = new Map<string, ReturnType<typeof readStep<"post">>>();
  const rankMap = new Map<string, number>();
  const mayTakeMap = new Map<string, boolean>();

  const memo: PlacementMemo = {
    stats,
    off: (owner) => memoize(offMap, owner, () => offOf(owner), stats),
    workspace: (versionId) => memoize(wsMap, versionId ?? "", () => stepWorkspace(versionId), stats),
    workspaceIds: (versionId) => memoize(wsIdsMap, versionId ?? "", () => stepWorkspaceIds(versionId), stats),
    serverWorks: (ws, actor) => memoize(worksMap, `${ws ?? ""}\0${actor ?? ""}`, () => serverWorks(ws, actor), stats),
    serverWeight: (actor) => memoize(weightMap, actor ?? "", () => serverWeight(actor), stats),
    serverPreferred: (ws, actor) => memoize(prefMap, `${ws ?? ""}\0${actor ?? ""}`, () => serverPreferred(ws, actor), stats),
    downloadsAllow: (actor) => memoize(allowMap, actor, () => downloadsAllowFor(actor), stats),
    files: (job) => memoize(filesMap, `${job.kind}\0${job.version_id ?? ""}`, () => jobFiles(job), stats),
    folders: (actor, device) => memoize(foldersMap, `${actor}\0${device.id}`, () => foldersForDevice(actor, device), stats),
    onlinePool: (actor, wsIds) =>
      memoize(
        poolMap,
        `${actor}\0${wsIds.join(",")}`,
        () => {
          const off = memo.off(actor);
          return devicesForActor(actor, wsIds, (x) => isOnline(x.id) && takes(x) && !off.has(x.id) && !memo.off(x.owner).has(x.id));
        },
        stats,
      ),
    edit: (editId) => memoize(editMap, editId, () => readEdit(editId), stats),
    postStep: (editId) => memoize(postStepMap, editId, () => readStep(editId, "post"), stats),
    rank: (d, job, rows, folders) =>
      memoize(rankMap, `${d.id}\0${job.kind}\0${job.version_id ?? ""}\0${job.actor ?? ""}`, () => computeRankFor(d, job, rows, folders, memo), stats),
    serverMayTake: (job) =>
      memoize(
        mayTakeMap,
        `${job.kind}\0${job.version_id ?? ""}\0${job.actor ?? ""}`,
        () =>
          mayRunHere({
            reads: placeOf(job) === "computer",
            open: () => serverOpen(job, memo),
            first: () => serverFirst(job, memo.files(job), memo),
            computer: () => computerCanTake(job, memo),
          }) === "server",
        stats,
      ),
  };
  return memo;
}

let activeTickMemo: PlacementMemo | null = null;

/** Clears the synchronous tick memo immediately (used by tests that mutate state without awaiting a microtask). */
export function resetPlacementTickMemo(): void {
  activeTickMemo = null;
}

function currentTickMemo(): PlacementMemo {
  if (!activeTickMemo) {
    activeTickMemo = createPlacementMemo();
    queueMicrotask(() => {
      activeTickMemo = null;
    });
  }
  return activeTickMemo;
}

function computeRankFor(
  d: Device,
  job: Pick<JobRow, "kind" | "version_id" | "actor">,
  rows: FileRow[],
  folders: StorageFolder[],
  memo?: PlacementMemo,
): number {
  if (!works(d)) return 0;
  // the same rule as the AI Editor's placement (reach.ts atFor): a server copy only when the server won't run it and Downloads allows
  const serverRuns = serverOpen(job, memo);
  const actor = job.actor ?? d.owner;
  const allows = memo ? memo.downloadsAllow(actor) : downloadsAllowFor(actor);
  const at = rows.map((r) => atFor(r, d.id, folders, allows, serverRuns));
  if (job.kind === "post") {
    // a plug-in step it lacks would be skipped, and the cut go out without it (post.ts): never
    const edit = memo ? memo.edit(editOf(job)) : readEdit(editOf(job));
    if ((edit?.steps ?? []).some((s) => !d.work!.steps.includes(s.id))) return 0;
    // post rewrites the originals: only a computer that has every one
    return at.every((f) => f && "path" in f) ? 3 : 0;
  }
  // a preview plays the post copies, which stay on the computer that made them
  const postStep = job.kind === "preview" ? (memo ? memo.postStep(editOf(job)) : readStep(editOf(job), "post")) : undefined;
  const on = (postStep?.[variantOf(job)] as { on?: string } | undefined)?.on;
  return on && on !== d.id ? 0 : rankOf(at);
}

/** How well computer `d` can take `job`: 3 has every file, 2 gets the rest as the server's proxies, 0 never. */
export function rankFor(
  d: Device,
  job: Pick<JobRow, "kind" | "version_id" | "actor">,
  rows: FileRow[],
  folders: StorageFolder[],
  memo?: PlacementMemo,
): number {
  return memo ? memo.rank(d, job, rows, folders) : computeRankFor(d, job, rows, folders);
}

/**
 * Whether computer `d` may take each queued step now (claimStep's `fits`): a step placed on a computer, authorized by
 * `canClaimFor`, whose files it gets at, that no free authorized computer gets at a better way, and that load balancing
 * gives to `d` among those that get at them as well.
 */
export async function fitsWork(d: Device, now = Date.now()): Promise<(job: JobRow) => boolean> {
  const full = deviceOf(d.id) ?? d;
  const shared = isSharedDevice(full);
  const balance = await readBalance(full.owner);
  const memo = createPlacementMemo();
  // the one asking has a free slot, whatever the list says
  const off = memo.off(full.owner);
  // a peer that has not asked for work lately (its worker stopped) holds no step back
  const ownPeers = computers(full.owner)
    .filter((c) => c.x.id === full.id || (c.free && claimsFresh(c.x, now)))
    .map((c) => (c.x.id === full.id ? full : c.x))
    .filter((x) => works(x) && !off.has(x.id));
  const sharedPeersCache = new Map<string, Device[]>();
  const serverFree = !libraryDb().prepare("SELECT 1 FROM edit_jobs WHERE state = 'running' AND device IS NULL").get();
  return (job) => {
    if (placeOf(job) !== "computer") return false;
    const wsIds = memo.workspaceIds(job.version_id);
    if (!canClaimFor(full, { actor: job.actor, workspaceIds: wsIds })) return false;
    // the person prefers the server: it goes there first, and to a computer only while the server is busy
    const rows = memo.files(job);
    if (serverFree && serverFirst(job, rows, memo)) return false;
    const actor = job.actor ?? full.owner;
    let peers = ownPeers;
    if (shared && actor !== full.owner) {
      const key = `${actor}\0${wsIds.join(",")}`;
      let cached = sharedPeersCache.get(key);
      if (!cached) {
        cached = computers(actor, wsIds)
          .filter((c) => c.x.id === full.id || (c.free && claimsFresh(c.x, now)))
          .map((c) => (c.x.id === full.id ? full : c.x))
          .filter((x) => works(x) && !memo.off(x.owner).has(x.id));
        sharedPeersCache.set(key, cached);
      }
      peers = cached;
    }
    const ranked = peers.map((x) => ({ x, r: rankFor(x, job, rows, memo.folders(actor, x), memo) }));
    return winsClaim(job, full.id, ranked, balance, now);
  };
}

/** One of the asker's personal or shared workspace/org computers that can take this step is online (busy or not): the server's loop leaves it to that one. */
export function computerCanTake(job: JobRow, memo?: PlacementMemo, except?: string): boolean {
  if (!job.actor) return false;
  const wsIds = memo ? memo.workspaceIds(job.version_id) : stepWorkspaceIds(job.version_id);
  const pool = memo
    ? memo.onlinePool(job.actor, wsIds)
    : (() => {
        const off = offOf(job.actor!);
        return devicesForActor(job.actor!, wsIds, (x) => isOnline(x.id) && takes(x) && !off.has(x.id) && !offOf(x.owner).has(x.id));
      })();
  if (!pool.length) return false;
  const rows = memo ? memo.files(job) : jobFiles(job);
  return pool.some((x) => x.id !== except && rankFor(x, job, rows, memo ? memo.folders(job.actor!, x) : foldersForDevice(job.actor!, x), memo) > 0);
}

/**
 * What the server's own loop may take: a step that reads no video or sound; else, where its video work is on for the
 * step (server-work.ts) and the person did not set the server to Off, one they prefer it for or no computer of theirs
 * can take now. Placement and ranking inputs are memoized per synchronous tick (or caller-supplied `memo`).
 */
export const serverMayTake = (job: JobRow, memo?: PlacementMemo): boolean =>
  (memo ?? currentTickMemo()).serverMayTake(job);

/** The person prefers the server for this step and it has every file (an upload or its proxy): it goes there first. */
const serverFirst = (job: JobRow, rows: FileRow[], memo?: PlacementMemo): boolean => {
  const ws = memo ? memo.workspace(job.version_id) : stepWorkspace(job.version_id);
  const preferred = memo ? memo.serverPreferred(ws, job.actor) : serverPreferred(ws, job.actor);
  return preferred && rows.every((r) => !r.source_key.startsWith("mac:") || !!r.proxy);
};

/** The server may run this video step at all: its video work is on for it, and the asker has not set it to Off. */
export const serverOpen = (job: Pick<JobRow, "version_id" | "actor">, memo?: PlacementMemo): boolean => {
  const ws = memo ? memo.workspace(job.version_id) : stepWorkspace(job.version_id);
  const ok = memo ? memo.serverWorks(ws, job.actor) : serverWorks(ws, job.actor);
  const weight = memo ? memo.serverWeight(job.actor) : serverWeight(job.actor);
  return ok && weight > 0;
};

/** Whether a step waits that computer `d` would be handed by a work claim now: what its device runner's long poll is told. */
export async function workWaits(d: Device, now = Date.now()): Promise<boolean> {
  if (!works(d)) return false;
  const full = deviceOf(d.id) ?? d;
  if ((await libraryWaits(full, now)) || picturesWait(full) || tasksWait(full, now)) return true;
  if (!takes(full)) return false;
  const k = coreKinds();
  const fits = await fitsWork(full, now);
  if (isSharedDevice(full)) {
    return (
      libraryDb()
        .prepare(`SELECT * FROM edit_jobs WHERE state = 'queued' AND run_after <= ? AND kind IN (${k.map(() => "?").join(", ")}) ORDER BY id LIMIT 200`)
        .all(now, ...k) as unknown as JobRow[]
    ).some(fits);
  }
  return (
    libraryDb()
      .prepare(`SELECT * FROM edit_jobs WHERE state = 'queued' AND run_after <= ? AND actor = ? AND kind IN (${k.map(() => "?").join(", ")}) ORDER BY id LIMIT 200`)
      .all(now, full.owner, ...k) as unknown as JobRow[]
  ).some(fits);
}

/**
 * Why a queued step placed on a computer waits, in one line (reach.ts waitLine, beside the step on the edit page);
 * undefined while a free computer can take it (it is about to), or for a step that stays on the server.
 */
export function workWaitLine(owner: string, job: Pick<JobRow, "kind" | "version_id">): string | undefined {
  if (placeOf(job) !== "computer") return undefined;
  const off = offOf(owner);
  const wsIds = stepWorkspaceIds(job.version_id);
  const online = computers(owner, wsIds).filter((c) => isOnline(c.x.id) && !off.has(c.x.id) && !offOf(c.x.owner).has(c.x.id));
  const rows = jobFiles(job);
  const folders = foldersOf(owner);
  const can = online.filter((c) => rankFor(c.x, { ...job, actor: owner }, rows, foldersForDevice(owner, c.x)) > 0);
  if (can.some((c) => c.free)) return undefined;
  if (can.length) return `Waits for ${either(can.map((c) => c.x.name))}`;
  const ready = online.filter((c) => works(c.x));
  if (!ready.length) {
    const old = online.filter((c) => c.x.work && !c.x.work.libraryOnly && !works(c.x));
    if (old.length) return `Update Creator Toolset on ${either(old.map((c) => c.x.name))}`;
  }
  if (job.kind === "post") {
    const need = readEdit(editOf(job))?.steps ?? [];
    for (const c of ready) {
      const lacks = need.find((s) => !c.x.work!.steps.includes(s.id));
      if (lacks) return `${pluginEditorSteps().find((s) => s.id === lacks.id)?.title ?? lacks.id} isn't on ${c.x.name}`;
    }
    return "Needs the original files: open Creator Toolset on the Mac that has them";
  }
  if (job.kind === "preview") {
    const on = (readStep(editOf(job), "post")?.[variantOf(job)] as { on?: string } | undefined)?.on;
    if (on && !online.some((c) => c.x.id === on)) return `Waits for ${deviceOf(on)?.name ?? "the computer that ran post"}`;
  }
  if (ready.length && rows.length) {
    const serverRuns = serverOpen({ ...job, actor: owner });
    const allows = downloadsAllowFor(owner);
    const missing = rows.find((r) => ready.some((c) => !atFor(r, c.x.id, foldersForDevice(owner, c.x), allows, serverRuns)));
    if (missing && !serverRuns) {
      const at = missing.mac_path ?? missing.source_path;
      const what = (at && ((folderFor(at, folders, missing.mac_device ?? undefined) ?? folderFor(at, folders))?.folder.name ?? path.basename(at))) || "this footage";
      if (lightKey(missing) && !allows(missing.library_id)) {
        return `Turn on Automatic downloads, or open Creator Toolset on the computer with ${what}`;
      }
      return `No online computer can read ${what}: connect its folder or make a proxy for it`;
    }
  }
  return "Waits for one of your computers. Open Creator Toolset on your Mac";
}

/** What each computer working on a step last said (its beats), by job id. */
const progress = new Map<number, WorkProgress & { deviceId: string }>();

/** Keeps a beat's line and download progress for the edit page. */
export function noteProgress(jobId: number, d: Pick<Device, "id" | "name">, beat: WorkBeat, now = Date.now()): void {
  progress.set(jobId, { ...beat, device: d.name, deviceId: d.id, at: now });
  if (progress.size > 32) {
    const running = libraryDb().prepare("SELECT 1 FROM edit_jobs WHERE id = ? AND device = ? AND state = 'running'");
    for (const [id, p] of progress) {
      if (id !== jobId && !running.get(id, p.deviceId)) progress.delete(id);
    }
  }
}

/** A beat's body, as far as it is one: a line and non-negative numbers. */
export function parseBeat(b: unknown): WorkBeat {
  const o = (b && typeof b === "object" ? b : {}) as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  const out: WorkBeat = {};
  if (typeof o.line === "string" && o.line) out.line = o.line.slice(0, 300);
  for (const k of ["done", "total", "leftS"] as const) if (n(o[k]) !== undefined) out[k] = n(o[k]);
  return out;
}

/** What the computer holding `jobId` last reported, while it holds it. */
export function progressOf(jobId: number): WorkProgress | undefined {
  const p = progress.get(jobId);
  if (!p) return undefined;
  if (!libraryDb().prepare("SELECT 1 FROM edit_jobs WHERE id = ? AND device = ? AND state = 'running'").get(jobId, p.deviceId)) {
    progress.delete(jobId);
    return undefined;
  }
  const { deviceId: _, ...out } = p;
  return out;
}
