import { randomUUID } from "node:crypto";
import { copyFile, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AnimationLayerSummary, AnimationMode, EffectCraftStatus } from "../contracts/animator";
import { ANIMATOR_APP_KIND, ANIMATOR_CLI_KIND, type DeviceJob } from "../contracts/devices";
import type { Device } from "../contracts/providers";
import {
  assertInsideDir,
  ecBuild,
  ecInspect,
  ecOpenAndWatch,
  ecPatch,
  ecPreview,
  ecRender,
  effectcraftStatus,
  type EcLayerProps,
  type EcPatchCommand,
  type EcPatchEdit,
  type EcPreviewFrame,
  type EcProjectInfo,
} from "./effectcraft";
import { isOnline, listDevices } from "./lib/devices";
import { env } from "./lib/env";
import { wakeEditorPolls } from "./lib/mac-claude";
import type { DeviceJobSlot } from "./lib/plugin";

/**
 * Mac relay bridge for layered Animator operations (`ANIMATOR_CLI_KIND` / `ANIMATOR_APP_KIND`).
 *
 * When the server itself has the layered engine locally (e.g. local Mac app server), operations run
 * directly via `api/effectcraft.ts`. When running on Cloud or a remote Linux server, operations route
 * transparently through an online paired Mac of the same account via the standard `DeviceJobSlot` road.
 */

type RelayOp = "build" | "inspect" | "patch" | "preview" | "render" | "open";

const OP_TIMEOUT_MS: Record<RelayOp, number> = {
  build: 60_000,
  inspect: 30_000,
  patch: 60_000,
  preview: 60_000,
  render: 210_000,
  open: 30_000,
};

const MAX_PROJECT_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_CLIP_BYTES = 200 * 1024 * 1024;
const WEBM_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
const STILLS = ["first", "middle", "last"] as const;

interface RelayAnswer {
  info?: unknown;
  output?: string;
  applied?: string[];
  layerProps?: EcLayerProps[];
  diagnostics?: string[];
  projectBase64?: string;
  frames?: Array<{ time: number; label: string; jpegBase64: string }>;
  stills?: Partial<Record<(typeof STILLS)[number], string>>;
  sheetBase64?: string;
  bytes?: number;
  durationMs?: number;
  launched?: boolean;
  watching?: boolean;
  message?: string;
}

interface Ask {
  id: number;
  device: string;
  owner: string;
  op: RelayOp;
  animId: string;
  payloadJson: string;
  inputFile: string;
  outClipPath?: string;
  outClipMode?: AnimationMode;
  uploadedBytes?: number;
  held?: true;
  resetTimer: () => void;
  stopTimer: () => void;
  end: (r: RelayAnswer | Error) => void;
}

export interface InterruptedAnimatorRelay {
  id: number;
  device: string;
  owner: string;
  op: RelayOp;
  animId: string;
  createdAt: number;
  interruptedAt: number;
}

interface PersistedRelayAsk {
  id: number;
  bootId: string;
  device: string;
  owner: string;
  op: RelayOp;
  animId: string;
  inputFile: string;
  outClipPath?: string;
  createdAt: number;
}

const MAX_INTERRUPTED = 200;
const RELAY_OPS = new Set<RelayOp>(["build", "inspect", "patch", "preview", "render", "open"]);
const relayStateFile = () => path.join(env.dataDir, "animator-relay.json");

const asks = new Map<number, Ask>();
const persistedPending = new Map<number, PersistedRelayAsk>();
const interrupted = new Map<number, InterruptedAnimatorRelay>();
let lastId = 0;
let bootId = randomUUID();
let stateLoaded = false;

function cleanupOrphanedRelayFile(filePath: string | undefined, prefix: string): void {
  if (!filePath || !path.basename(filePath).startsWith(prefix)) return;
  try {
    rmSync(filePath, { force: true });
  } catch {
    /* ignore */
  }
}

function saveRelayState(): void {
  if (process.env.VITEST && !process.env.DATA_DIR) return;
  // Cap persisted interrupted history to most recent MAX_INTERRUPTED entries
  if (interrupted.size > MAX_INTERRUPTED) {
    const sorted = [...interrupted.values()].sort((a, b) => a.interruptedAt - b.interruptedAt);
    for (const old of sorted.slice(0, interrupted.size - MAX_INTERRUPTED)) interrupted.delete(old.id);
  }
  const file = relayStateFile();
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  const payload = {
    lastId,
    pending: Object.fromEntries([...persistedPending.entries()].map(([k, v]) => [String(k), v])),
    interrupted: Object.fromEntries([...interrupted.entries()].map(([k, v]) => [String(k), v])),
  };
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(tmp, JSON.stringify(payload));
    renameSync(tmp, file);
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
  }
}

/**
 * Reconciles persisted animator relay state once at startup: hydrates `lastId` and interrupted history,
 * cleans up orphaned temp files from any previous server process, and records those tasks as interrupted.
 */
export function reconcileAnimatorRelay(now = Date.now()): number {
  if (stateLoaded) return 0;
  stateLoaded = true;
  if (process.env.VITEST && !process.env.DATA_DIR) return 0;
  let reconciled = 0;
  try {
    const raw = JSON.parse(readFileSync(relayStateFile(), "utf8")) as {
      lastId?: unknown;
      pending?: Record<string, Partial<PersistedRelayAsk>>;
      interrupted?: Record<string, Partial<InterruptedAnimatorRelay>>;
    };
    let maxSeen = 0;
    if (raw?.interrupted && typeof raw.interrupted === "object" && !Array.isArray(raw.interrupted)) {
      for (const [k, v] of Object.entries(raw.interrupted)) {
        const id = Number(k);
        if (!Number.isSafeInteger(id) || id <= 0 || !v || typeof v !== "object") continue;
        if (id > maxSeen) maxSeen = id;
        if (typeof v.device === "string" && typeof v.owner === "string" && typeof v.animId === "string" && RELAY_OPS.has(v.op as RelayOp)) {
          interrupted.set(id, {
            id,
            device: v.device,
            owner: v.owner,
            op: v.op as RelayOp,
            animId: v.animId,
            createdAt: typeof v.createdAt === "number" ? v.createdAt : now,
            interruptedAt: typeof v.interruptedAt === "number" ? v.interruptedAt : now,
          });
        }
      }
    }
    if (raw?.pending && typeof raw.pending === "object" && !Array.isArray(raw.pending)) {
      for (const [k, v] of Object.entries(raw.pending)) {
        const id = Number(k);
        if (!Number.isSafeInteger(id) || id <= 0 || !v || typeof v !== "object") continue;
        if (id > maxSeen) maxSeen = id;
        if (typeof v.device !== "string" || typeof v.owner !== "string" || typeof v.animId !== "string" || !RELAY_OPS.has(v.op as RelayOp)) continue;
        if (v.bootId === bootId) {
          persistedPending.set(id, {
            id,
            bootId,
            device: v.device,
            owner: v.owner,
            op: v.op as RelayOp,
            animId: v.animId,
            inputFile: typeof v.inputFile === "string" ? v.inputFile : "",
            ...(typeof v.outClipPath === "string" ? { outClipPath: v.outClipPath } : {}),
            createdAt: typeof v.createdAt === "number" ? v.createdAt : now,
          });
        } else {
          // Left over from a previous server process: clean up orphaned relay temp files and record as interrupted
          cleanupOrphanedRelayFile(typeof v.inputFile === "string" ? v.inputFile : undefined, ".relay-in-");
          cleanupOrphanedRelayFile(typeof v.outClipPath === "string" ? v.outClipPath : undefined, ".relay-clip-");
          interrupted.set(id, {
            id,
            device: v.device,
            owner: v.owner,
            op: v.op as RelayOp,
            animId: v.animId,
            createdAt: typeof v.createdAt === "number" ? v.createdAt : now,
            interruptedAt: now,
          });
          reconciled++;
        }
      }
    }
    const savedLast = typeof raw?.lastId === "number" && Number.isSafeInteger(raw.lastId) && raw.lastId >= 0 ? raw.lastId : 0;
    lastId = Math.max(lastId, savedLast, maxSeen);
  } catch {
    /* first run or unreadable state file */
  }
  if (reconciled > 0) saveRelayState();
  return reconciled;
}

/** Interrupted remote animator tasks from an earlier server restart, newest first (read-only). */
export function interruptedAnimatorRelays(owner: string, animId?: string): InterruptedAnimatorRelay[] {
  return [...interrupted.values()]
    .filter((entry) => entry.owner === owner && (animId === undefined || entry.animId === animId))
    .sort((a, b) => b.interruptedAt - a.interruptedAt);
}

/** Dismisses recorded interrupted animator relay entries for an owner (optionally scoped to one animation). */
export function clearInterruptedAnimatorRelay(owner: string, animId?: string): number {
  reconcileAnimatorRelay();
  let removed = 0;
  for (const [id, entry] of [...interrupted.entries()]) {
    if (entry.owner === owner && (animId === undefined || entry.animId === animId)) {
      interrupted.delete(id);
      removed++;
    }
  }
  if (removed) saveRelayState();
  return removed;
}

/** Tests: simulate a process restart by dropping in-memory state and re-hydrating from disk under a new boot id. */
export function reloadAnimatorRelayForTest(reconcile = true): void {
  for (const ask of asks.values()) ask.stopTimer();
  asks.clear();
  persistedPending.clear();
  interrupted.clear();
  lastId = 0;
  bootId = randomUUID();
  stateLoaded = false;
  if (reconcile) reconcileAnimatorRelay();
}

/** Cancel any in-flight Mac relay asks for an animation (e.g. on delete or stop). */
export function cancelAnimatorRelay(owner: string, animId: string): void {
  for (const ask of [...asks.values()]) {
    if (ask.owner === owner && ask.animId === animId) {
      ask.end(new Error("Animation task was cancelled."));
    }
  }
}

function pickDevice(owner: string, needApp = false): Device | null {
  const online = listDevices((d) => d.owner === owner && isOnline(d.id));
  const eligible = online.filter(
    (d) => d.kinds?.includes(ANIMATOR_CLI_KIND) && (!needApp || d.kinds?.includes(ANIMATOR_APP_KIND)),
  );
  if (!eligible.length) return null;
  eligible.sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0));
  return eligible[0] ?? null;
}

/** Layered Animator capability advertised by any online paired Mac of `owner`. */
export function remoteAnimatorStatus(owner: string): EffectCraftStatus {
  const online = listDevices((d) => d.owner === owner && isOnline(d.id));
  const cli = online.some((d) => d.kinds?.includes(ANIMATOR_CLI_KIND));
  const app = online.some((d) => d.kinds?.includes(ANIMATOR_CLI_KIND) && d.kinds?.includes(ANIMATOR_APP_KIND));
  return { cli, app, ...(cli || app ? { remote: true } : {}) };
}

/** Effective layered Animator capability for `owner`: local engine first, else any online paired Mac. */
export function animatorEngineStatus(owner: string, forceLocal = false): EffectCraftStatus {
  const local = effectcraftStatus(forceLocal);
  if (local.cli) return { ...local, remote: false };
  const remote = remoteAnimatorStatus(owner);
  if (remote.cli || remote.app) return remote;
  return { cli: false, app: false };
}

function parseRemoteInfo(raw: unknown): EcProjectInfo {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const rawLayers = Array.isArray(o.layers) ? (o.layers as Record<string, unknown>[]) : [];
  const layers: AnimationLayerSummary[] = rawLayers.map((l, idx) => ({
    id: typeof l.id === "number" ? l.id : idx + 1,
    index: typeof l.index === "number" ? l.index : idx + 1,
    name: typeof l.name === "string" ? l.name : `Layer ${idx + 1}`,
    type: typeof l.type === "string" ? l.type : "layer",
    in: typeof l.in === "number" && Number.isFinite(l.in) ? l.in : 0,
    out: typeof l.out === "number" && Number.isFinite(l.out) ? l.out : 3,
    parent: typeof l.parent === "number" ? l.parent : null,
    threeD: l.threeD === true,
    enabled: l.enabled !== false,
  }));
  return {
    ...(typeof o.version === "string" ? { version: o.version } : {}),
    compName: typeof o.compName === "string" ? o.compName : "Comp 1",
    width: typeof o.width === "number" && Number.isFinite(o.width) ? o.width : 1080,
    height: typeof o.height === "number" && Number.isFinite(o.height) ? o.height : 1920,
    fps: typeof o.fps === "number" && Number.isFinite(o.fps) ? o.fps : 30,
    duration: typeof o.duration === "number" && Number.isFinite(o.duration) ? o.duration : 3,
    layers,
    raw: (o.raw && typeof o.raw === "object" ? (o.raw as Record<string, unknown>) : o),
  };
}

function decodeBounded(b64: string, maxBytes: number, label: string): Buffer {
  const buf = Buffer.from(b64, "base64");
  if (!buf.length || buf.length > maxBytes) throw new Error(`Invalid ${label} payload size.`);
  return buf;
}

async function writeRemoteArtifacts(
  itemDir: string,
  projPath: string,
  sheetPath: string | undefined,
  ans: RelayAnswer,
  updateStills = true,
): Promise<void> {
  if (!existsSync(itemDir)) return;
  if (typeof ans.projectBase64 === "string" && ans.projectBase64.length > 0) {
    const safeProj = assertInsideDir(itemDir, projPath);
    await writeFile(safeProj, decodeBounded(ans.projectBase64, MAX_PROJECT_BYTES, "project"));
  }
  if (updateStills && ans.stills && typeof ans.stills === "object") {
    for (const which of STILLS) {
      const b64 = ans.stills[which];
      if (typeof b64 === "string" && b64.length > 0) {
        const dst = assertInsideDir(itemDir, path.join(itemDir, `${which}.png`));
        await writeFile(dst, decodeBounded(b64, MAX_IMAGE_BYTES, `${which} still`));
      }
    }
  }
  if (sheetPath && typeof ans.sheetBase64 === "string" && ans.sheetBase64.length > 0) {
    const safeSheet = assertInsideDir(itemDir, sheetPath);
    await writeFile(safeSheet, decodeBounded(ans.sheetBase64, MAX_IMAGE_BYTES, "preview sheet"));
  }
}

async function callRemote(
  owner: string,
  itemDir: string,
  animId: string,
  op: RelayOp,
  payload: Record<string, unknown>,
  inputBundle: Record<string, unknown>,
  opts?: { needApp?: boolean; outClipPath?: string; outClipMode?: AnimationMode },
): Promise<{ ans: RelayAnswer; uploadedBytes?: number }> {
  const device = pickDevice(owner, opts?.needApp === true);
  if (!device) {
    throw new Error(
      opts?.needApp
        ? "No connected Mac with the desktop animation editor is online."
        : "Layered animation engine is not available. Connect a Mac running Creator Toolset or use standard Animator.",
    );
  }
  reconcileAnimatorRelay();
  await mkdir(itemDir, { recursive: true });
  const id = ++lastId;
  const inputFile = assertInsideDir(itemDir, path.join(itemDir, `.relay-in-${id}.json`));
  await writeFile(inputFile, JSON.stringify(inputBundle), "utf8");
  const timeoutMs = OP_TIMEOUT_MS[op];
  persistedPending.set(id, {
    id,
    bootId,
    device: device.id,
    owner,
    op,
    animId,
    inputFile,
    ...(opts?.outClipPath ? { outClipPath: opts.outClipPath } : {}),
    createdAt: Date.now(),
  });
  saveRelayState();

  try {
    let askRef: Ask | undefined;
    const ans = await new Promise<RelayAnswer>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => end(new Error("Timed out waiting for your Mac to finish the animation task.")), timeoutMs);
      };
      const end: Ask["end"] = (r) => {
        clearTimeout(timer);
        asks.delete(id);
        if (persistedPending.delete(id)) saveRelayState();
        if (r instanceof Error) reject(r);
        else resolve(r);
      };
      timer = setTimeout(() => end(new Error("Timed out waiting for your Mac to finish the animation task.")), timeoutMs);
      askRef = {
        id,
        device: device.id,
        owner,
        op,
        animId,
        payloadJson: JSON.stringify(payload),
        inputFile,
        outClipPath: opts?.outClipPath,
        outClipMode: opts?.outClipMode,
        resetTimer: arm,
        stopTimer: () => clearTimeout(timer),
        end,
      };
      asks.set(id, askRef);
      void wakeEditorPolls();
    });
    return { ans, uploadedBytes: askRef?.uploadedBytes };
  } finally {
    if (persistedPending.delete(id)) saveRelayState();
    await rm(inputFile, { force: true }).catch(() => {});
  }
}

const INTERRUPTED_MSG = "Server restarted while this animation task was running; please retry.";

/** DeviceJobSlot registered in `api/devices.ts` for `ANIMATOR_CLI_KIND`. */
export const animatorCliJob: DeviceJobSlot = {
  kind: ANIMATOR_CLI_KIND,
  waits: (owner, device) => [...asks.values()].some((a) => !a.held && a.device === device && a.owner === owner),
  claim: (d): DeviceJob | null => {
    const a = [...asks.values()].find((x) => !x.held && x.device === d.id && x.owner === d.owner);
    if (!a) return null;
    a.held = true;
    return {
      id: a.id,
      kind: ANIMATOR_CLI_KIND,
      editId: "",
      variant: "",
      options: { op: a.op, animId: a.animId, payload: a.payloadJson },
    };
  },
  input: async (device, id) => {
    const a = asks.get(id);
    if (!a || a.device !== device || !existsSync(a.inputFile)) return null;
    return { file: a.inputFile, type: "application/json" };
  },
  file: async (device, id, tempFile) => {
    const a = asks.get(id);
    if (!a || a.device !== device) {
      if (interrupted.get(id)?.device === device) return { error: INTERRUPTED_MSG, status: 409 };
      return { error: "Not found", status: 404 };
    }
    if (a.op !== "render" || !a.outClipPath) return { error: "This task does not accept a clip upload.", status: 400 };
    const st = await stat(tempFile).catch(() => null);
    if (!st || st.size <= 0 || st.size > MAX_CLIP_BYTES) return { error: "Rendered clip is empty or too large.", status: 400 };
    const head = Buffer.alloc(12);
    const fh = await open(tempFile, "r");
    try {
      const { bytesRead } = await fh.read(head, 0, 12, 0);
      if (bytesRead < 8) return { error: "Rendered clip is truncated.", status: 400 };
    } finally {
      await fh.close();
    }
    if (a.outClipMode === "overlay") {
      if (!head.subarray(0, 4).equals(WEBM_MAGIC)) return { error: "Uploaded overlay clip is not a valid WebM.", status: 400 };
    } else if (head.subarray(4, 8).toString("latin1") !== "ftyp") {
      return { error: "Uploaded clip is not a valid MP4.", status: 400 };
    }
    if (!asks.has(id) || !existsSync(path.dirname(a.outClipPath))) return { error: "Not found", status: 404 };
    await copyFile(tempFile, a.outClipPath);
    a.uploadedBytes = st.size;
    a.resetTimer();
    return { reply: { ok: true, bytes: st.size } };
  },
  answer: async (device, id, body) => {
    const a = asks.get(id);
    if (!a || a.device !== device) {
      if (interrupted.get(id)?.device === device) return { error: INTERRUPTED_MSG, status: 409 };
      return { error: "Not found", status: 404 };
    }
    const b = (body && typeof body === "object" ? body : null) as Record<string, unknown> | null;
    if (!b) return { error: "Expected JSON body.", status: 400 };
    if (b.beat === true) {
      a.resetTimer();
      return { reply: { ok: true } };
    }
    a.end(b as RelayAnswer);
    return { reply: { ok: true } };
  },
  fail: (device, id, why) => {
    const a = asks.get(id);
    if (!a || a.device !== device) {
      if (interrupted.get(id)?.device === device) return true;
      return false;
    }
    a.end(new Error(why || "Your Mac could not complete the animation task."));
    return true;
  },
};

/* ---- Unified local-or-remote Animator runners ---- */

export async function runAnimatorBuild(
  owner: string,
  animId: string,
  itemDir: string,
  projectPath: string,
  scriptPath: string,
  script: string,
  opts?: { modifyExisting?: boolean },
): Promise<{ info: EcProjectInfo; output: string; durationMs: number }> {
  if (effectcraftStatus().cli) {
    return ecBuild(itemDir, projectPath, scriptPath, script, opts);
  }
  await mkdir(itemDir, { recursive: true });
  const safeScript = assertInsideDir(itemDir, scriptPath);
  const safeProj = assertInsideDir(itemDir, projectPath);
  await writeFile(safeScript, script, "utf8");
  const projectBase64 = opts?.modifyExisting && existsSync(safeProj) ? (await readFile(safeProj)).toString("base64") : undefined;
  const started = Date.now();
  const { ans } = await callRemote(
    owner,
    itemDir,
    animId,
    "build",
    { modifyExisting: opts?.modifyExisting === true },
    { script, ...(projectBase64 ? { projectBase64 } : {}) },
  );
  await writeRemoteArtifacts(itemDir, safeProj, undefined, ans, false);
  return {
    info: parseRemoteInfo(ans.info),
    output: typeof ans.output === "string" ? ans.output : "",
    durationMs: typeof ans.durationMs === "number" ? ans.durationMs : Date.now() - started,
  };
}

export async function runAnimatorInspect(
  owner: string,
  animId: string,
  itemDir: string,
  projectPath: string,
  opts?: { layers?: string[]; time?: number },
): Promise<{ info: EcProjectInfo; layerProps?: EcLayerProps[]; diagnostics: string[] }> {
  if (effectcraftStatus().cli) {
    return ecInspect(itemDir, projectPath, opts);
  }
  const safeProj = assertInsideDir(itemDir, projectPath);
  if (!existsSync(safeProj)) throw new Error("Animation project has not been built yet.");
  const projectBase64 = (await readFile(safeProj)).toString("base64");
  const { ans } = await callRemote(
    owner,
    itemDir,
    animId,
    "inspect",
    {
      ...(opts?.layers?.length ? { layers: opts.layers } : {}),
      ...(typeof opts?.time === "number" && Number.isFinite(opts.time) ? { time: opts.time } : {}),
    },
    { projectBase64 },
  );
  return {
    info: parseRemoteInfo(ans.info),
    ...(Array.isArray(ans.layerProps) ? { layerProps: ans.layerProps } : {}),
    diagnostics: Array.isArray(ans.diagnostics) ? ans.diagnostics.map(String) : [],
  };
}

export async function runAnimatorPatch(
  owner: string,
  animId: string,
  itemDir: string,
  projectPath: string,
  patch: { edits?: EcPatchEdit[]; commands?: EcPatchCommand[]; script?: string },
): Promise<{ info: EcProjectInfo; applied: string[]; durationMs: number }> {
  if (effectcraftStatus().cli) {
    return ecPatch(itemDir, projectPath, patch);
  }
  const safeProj = assertInsideDir(itemDir, projectPath);
  if (!existsSync(safeProj)) throw new Error("Animation project has not been built yet. Run anim_build first.");
  const projectBase64 = (await readFile(safeProj)).toString("base64");
  const started = Date.now();
  const { ans } = await callRemote(
    owner,
    itemDir,
    animId,
    "patch",
    {
      ...(patch.edits?.length ? { edits: patch.edits } : {}),
      ...(patch.commands?.length ? { commands: patch.commands } : {}),
    },
    {
      projectBase64,
      ...(patch.script ? { script: patch.script } : {}),
    },
  );
  await writeRemoteArtifacts(itemDir, safeProj, undefined, ans, false);
  return {
    info: parseRemoteInfo(ans.info),
    applied: Array.isArray(ans.applied) ? ans.applied.map(String) : [],
    durationMs: typeof ans.durationMs === "number" ? ans.durationMs : Date.now() - started,
  };
}

export async function runAnimatorPreview(
  owner: string,
  animId: string,
  itemDir: string,
  projectPath: string,
  opts?: {
    times?: number[];
    maxSide?: number;
    transparent?: boolean;
    backdropPath?: string;
    sheetPath?: string;
    updateStills?: boolean;
  },
): Promise<{ info: EcProjectInfo; frames: EcPreviewFrame[]; sheetPath?: string; durationMs: number }> {
  if (effectcraftStatus().cli) {
    return ecPreview(itemDir, projectPath, opts);
  }
  const safeProj = assertInsideDir(itemDir, projectPath);
  if (!existsSync(safeProj)) throw new Error("Animation project has not been built yet.");
  const projectBase64 = (await readFile(safeProj)).toString("base64");
  const backdropBase64 = opts?.backdropPath && existsSync(opts.backdropPath)
    ? (await readFile(opts.backdropPath)).toString("base64")
    : undefined;
  const started = Date.now();
  const { ans } = await callRemote(
    owner,
    itemDir,
    animId,
    "preview",
    {
      ...(opts?.times?.length ? { times: opts.times } : {}),
      ...(typeof opts?.maxSide === "number" ? { maxSide: opts.maxSide } : {}),
      transparent: opts?.transparent !== false,
    },
    {
      projectBase64,
      ...(backdropBase64 ? { backdropBase64 } : {}),
    },
  );
  await writeRemoteArtifacts(itemDir, safeProj, opts?.sheetPath, ans, opts?.updateStills !== false);
  const frames: EcPreviewFrame[] = Array.isArray(ans.frames)
    ? ans.frames.map((f) => ({
        time: typeof f.time === "number" ? f.time : 0,
        label: typeof f.label === "string" ? f.label : "frame",
        jpegBase64: typeof f.jpegBase64 === "string" ? f.jpegBase64 : "",
        pngPath: "",
      }))
    : [];
  return {
    info: parseRemoteInfo(ans.info),
    frames,
    ...(opts?.sheetPath && existsSync(opts.sheetPath) ? { sheetPath: opts.sheetPath } : {}),
    durationMs: typeof ans.durationMs === "number" ? ans.durationMs : Date.now() - started,
  };
}

export async function runAnimatorRender(
  owner: string,
  animId: string,
  itemDir: string,
  projectPath: string,
  outClipPath: string,
  opts: { mode: AnimationMode; sheetPath?: string },
): Promise<{ info: EcProjectInfo; bytes: number; durationMs: number }> {
  if (effectcraftStatus().cli) {
    return ecRender(itemDir, projectPath, outClipPath, opts);
  }
  const safeProj = assertInsideDir(itemDir, projectPath);
  const safeOut = assertInsideDir(itemDir, outClipPath);
  if (!existsSync(safeProj)) throw new Error("Animation project has not been built yet.");
  const projectBase64 = (await readFile(safeProj)).toString("base64");
  const stagedOut = assertInsideDir(
    itemDir,
    path.join(itemDir, `.relay-clip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.part`),
  );
  const started = Date.now();
  try {
    const { ans, uploadedBytes } = await callRemote(
      owner,
      itemDir,
      animId,
      "render",
      { mode: opts.mode },
      { projectBase64 },
      { outClipPath: stagedOut, outClipMode: opts.mode },
    );
    if (!uploadedBytes || !existsSync(stagedOut)) {
      throw new Error("Rendered video was not received from your Mac.");
    }
    if (!existsSync(itemDir)) {
      throw new Error("Animation was deleted during render.");
    }
    await rename(stagedOut, safeOut);
    await writeRemoteArtifacts(itemDir, safeProj, opts.sheetPath, ans, true);
    return {
      info: parseRemoteInfo(ans.info),
      bytes: uploadedBytes,
      durationMs: typeof ans.durationMs === "number" ? ans.durationMs : Date.now() - started,
    };
  } finally {
    await rm(stagedOut, { force: true }).catch(() => {});
  }
}

export async function runAnimatorOpen(
  owner: string,
  animId: string,
  key: string,
  itemDir: string,
  projectPath: string,
  onSaved: () => void,
): Promise<{ launched: boolean; watching: boolean; message: string }> {
  if (effectcraftStatus().app) {
    return ecOpenAndWatch(key, itemDir, projectPath, onSaved);
  }
  const safeProj = assertInsideDir(itemDir, projectPath);
  if (!existsSync(safeProj)) throw new Error("Animation project has not been built yet.");
  const projectBase64 = (await readFile(safeProj)).toString("base64");
  const { ans } = await callRemote(
    owner,
    itemDir,
    animId,
    "open",
    {},
    { projectBase64 },
    { needApp: true },
  );
  return {
    launched: ans.launched !== false,
    watching: ans.watching === true,
    message:
      typeof ans.message === "string" && ans.message
        ? ans.message
        : "Opened in the desktop editor on your Mac. Remote Live Link sync isn't active yet — save locally or edit directly from that Mac for auto-sync.",
  };
}
