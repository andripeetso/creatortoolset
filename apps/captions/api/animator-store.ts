import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import {
  ANIMATOR_MAX_SECONDS,
  ANIMATOR_MIN_SECONDS,
  type AnimationEngine,
  type AnimationLayerSummary,
  type AnimationLinkedEdit,
  type AnimationMode,
  type AnimationStatus,
} from "../contracts/animator";
import { CARDS_DRAW_KIND, type CardsDraw } from "../contracts/devices";
import { STILLS } from "./editor/cards/state";
import { env } from "./lib/env";
import { announce } from "./lib/sync";
import { libraryDb } from "./library/db";

/**
 * Storage and Mac `cards-draw` device bridge for standalone Animator (`api/animator.ts`).
 * Kept separate from `api/animator.ts` so `editor/reach.ts`, `editor/worker.ts` and `editor/cards/device.ts`
 * can call these sync helpers without introducing an ESM import cycle through `editor/cards/step.ts`.
 */

export const ANIMATOR_USER = /^[a-zA-Z0-9._-]{1,64}$/;
export const ANIMATOR_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ANIMATOR_PREFIX = "animator:";

export interface AnimatorMeta {
  id: string;
  owner: string;
  /** Backing engine: `"effectcraft"` (layered `.ecproj`) or legacy `"kit"` (`kitFrame` JS card). */
  engine?: AnimationEngine;
  projectId?: string;
  name: string;
  text: string;
  note: string;
  styleId?: string;
  width: number;
  height: number;
  fps: number;
  seconds: number;
  mode: AnimationMode;
  /** Mode of the finished clip currently on disk (may differ from `mode` if toggled before redrawing). */
  clipMode?: AnimationMode;
  clipRev?: number;
  clipFps?: number;
  drawFps?: number;
  /** Mode snapshotted when the active Mac draw was queued, so a mid-draw mode toggle cannot reject the upload. */
  drawMode?: AnimationMode;
  customScript: boolean;
  /** Active EffectCraft composition name (when `engine === "effectcraft"`). */
  compName?: string;
  /** Latest inspected layer summaries from `project.ecproj`. */
  layers?: AnimationLayerSummary[];
  /** Optional link to an Editor draft where this animation is placed. */
  linkedEdit?: AnimationLinkedEdit;
  status: AnimationStatus;
  error?: string;
  rev: number;
  createdAt: number;
  updatedAt: number;
  likedAt?: number;
}

export const animatorVersionId = (owner: string, id: string) => `${ANIMATOR_PREFIX}${owner}:${id}`;
export const isAnimatorVersion = (vid: string | null | undefined): boolean => !!vid && vid.startsWith(ANIMATOR_PREFIX);

export function parseAnimatorVersion(vid: string | null | undefined): { owner: string; id: string } | null {
  if (!vid || !vid.startsWith(ANIMATOR_PREFIX)) return null;
  const rest = vid.slice(ANIMATOR_PREFIX.length);
  const cut = rest.indexOf(":");
  if (cut <= 0) return null;
  const owner = rest.slice(0, cut);
  const id = rest.slice(cut + 1);
  if (!ANIMATOR_USER.test(owner) || !ANIMATOR_UUID.test(id)) return null;
  return { owner, id };
}

export const animatorOwnerDir = (owner: string) => path.join(env.dataDir, "animator", owner);
export const animatorItemDir = (owner: string, id: string) => path.join(animatorOwnerDir(owner), id);
export const animatorMetaFile = (owner: string, id: string) => path.join(animatorItemDir(owner, id), "meta.json");
export const animatorScriptPath = (owner: string, id: string) => path.join(animatorItemDir(owner, id), "script.js");
export const animatorEcScriptPath = (owner: string, id: string) => path.join(animatorItemDir(owner, id), "script.jsx");
export const animatorProjectPath = (owner: string, id: string) => path.join(animatorItemDir(owner, id), "project.ecproj");
export const animatorPreviewSheetPath = (owner: string, id: string) => path.join(animatorItemDir(owner, id), "preview.jpg");
export const animatorExtOf = (mode: AnimationMode): "webm" | "mp4" => (mode === "overlay" ? "webm" : "mp4");
export const animatorClipPath = (owner: string, id: string, mode: AnimationMode, draw = false) =>
  path.join(animatorItemDir(owner, id), ...(draw ? ["draw"] : []), `clip.${animatorExtOf(mode)}`);
export const animatorStillPath = (owner: string, id: string, which: (typeof STILLS)[number], draw = false) =>
  path.join(animatorItemDir(owner, id), ...(draw ? ["draw"] : []), `${which}.png`);

export function animatorEngineOf(meta: AnimatorMeta): AnimationEngine {
  if (meta.engine === "effectcraft" || meta.engine === "kit") return meta.engine;
  return existsSync(animatorProjectPath(meta.owner, meta.id)) ? "effectcraft" : "kit";
}

export const clampAnimatorSeconds = (n: number) =>
  Math.round(Math.max(ANIMATOR_MIN_SECONDS, Math.min(ANIMATOR_MAX_SECONDS, n)) * 10) / 10;

export function readAnimatorMeta(owner: string, id: string): AnimatorMeta | null {
  if (!ANIMATOR_USER.test(owner) || !ANIMATOR_UUID.test(id)) return null;
  try {
    return JSON.parse(readFileSync(animatorMetaFile(owner, id), "utf8")) as AnimatorMeta;
  } catch {
    return null;
  }
}

export function writeAnimatorMetaSync(meta: AnimatorMeta): void {
  const file = animatorMetaFile(meta.owner, meta.id);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(meta));
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export function readAnimatorScript(owner: string, id: string): string {
  try {
    return readFileSync(animatorScriptPath(owner, id), "utf8");
  } catch {
    return "";
  }
}

export function readAnimatorEcScript(owner: string, id: string): string {
  try {
    return readFileSync(animatorEcScriptPath(owner, id), "utf8");
  } catch {
    return "";
  }
}

/* ---- Device relay bridge (called by api/editor/reach.ts, worker.ts, cards/device.ts) ---- */

/** Whether this standalone animation requires `CARDS_ALPHA_KIND` (transparent WebM VP9+alpha). */
export function animatorNeedsAlpha(vid: string): boolean {
  const ref = parseAnimatorVersion(vid);
  const meta = ref && readAnimatorMeta(ref.owner, ref.id);
  return (meta?.drawMode ?? meta?.mode) === "overlay";
}

export function animatorExists(vid: string): boolean {
  const ref = parseAnimatorVersion(vid);
  return !!(ref && readAnimatorMeta(ref.owner, ref.id));
}

/** GET /api/devices/relay/editor/job/:id/cards for a standalone Animator job. */
export function animatorCardsDraw(vid: string): CardsDraw | null {
  const ref = parseAnimatorVersion(vid);
  const meta = ref && readAnimatorMeta(ref.owner, ref.id);
  if (!ref || !meta) return null;
  const script = readAnimatorScript(ref.owner, ref.id);
  if (!script.trim()) return null;
  const seconds = clampAnimatorSeconds(meta.seconds);
  const mode = meta.drawMode ?? meta.mode;
  return {
    width: meta.width,
    height: meta.height,
    fps: meta.drawFps ?? meta.fps,
    script,
    cards: [
      {
        id: "c1",
        seconds,
        ...(mode === "overlay" ? { transparent: true } : {}),
        content: {
          id: "c1",
          text: meta.text,
          line: "",
          seconds,
          width: meta.width,
          height: meta.height,
          fps: meta.drawFps ?? meta.fps,
          words: [],
          mode,
          ...(meta.note ? { note: meta.note } : {}),
        },
      },
    ],
  };
}

/** Expected mode for a standalone Animator card upload, or null when the animation/card does not exist. */
export function animatorUploadMode(vid: string, cardId: string): AnimationMode | null {
  if (cardId !== "c1") return null;
  const ref = parseAnimatorVersion(vid);
  const meta = ref && readAnimatorMeta(ref.owner, ref.id);
  return meta ? (meta.drawMode ?? meta.mode) : null;
}

/** Writes already-validated clip and still buffers for a standalone Animator job (`editor/cards/device.ts`). */
export async function saveAnimatorCard(vid: string, mode: AnimationMode, film: Buffer, pictures: Buffer[]): Promise<string | null> {
  const ref = parseAnimatorVersion(vid);
  if (!ref || !readAnimatorMeta(ref.owner, ref.id)) return "Not found";
  const target = animatorClipPath(ref.owner, ref.id, mode, true);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, film);
  for (const [k, s] of STILLS.entries()) {
    await writeFile(animatorStillPath(ref.owner, ref.id, s, true), pictures[k]!);
  }
  return null;
}

/** Synchronous commit when the Mac reports `/done` so the clip is on disk before the client refetches. */
export function finishAnimatorDraw(vid: string): void {
  const ref = parseAnimatorVersion(vid);
  const meta = ref && readAnimatorMeta(ref.owner, ref.id);
  if (!ref || !meta) return;
  const mode = meta.drawMode ?? meta.mode;
  const drawClip = animatorClipPath(ref.owner, ref.id, mode, true);
  const allStills = STILLS.every((s) => existsSync(animatorStillPath(ref.owner, ref.id, s, true)));
  if (!existsSync(drawClip) || !allStills) {
    failAnimatorDraw(vid, "The Mac finished without sending the finished clip.");
    return;
  }
  renameSync(drawClip, animatorClipPath(ref.owner, ref.id, mode, false));
  for (const s of STILLS) {
    renameSync(animatorStillPath(ref.owner, ref.id, s, true), animatorStillPath(ref.owner, ref.id, s, false));
  }
  const staleMode: AnimationMode = mode === "overlay" ? "cutaway" : "overlay";
  rmSync(animatorClipPath(ref.owner, ref.id, staleMode, false), { force: true });
  rmSync(path.join(animatorItemDir(ref.owner, ref.id), "draw"), { recursive: true, force: true });
  meta.clipMode = mode;
  meta.clipRev = meta.rev + 1;
  meta.clipFps = meta.drawFps ?? meta.fps;
  delete meta.drawMode;
  delete meta.drawFps;
  meta.status = "done";
  meta.error = undefined;
  meta.rev += 1;
  meta.updatedAt = Date.now();
  writeAnimatorMetaSync(meta);
  if (meta.styleId) {
    const clip = animatorClipPath(ref.owner, ref.id, mode, false);
    void import("./editor/animation-styles").then((m) => m.saveStylePreview(ref.owner, meta.styleId!, clip, mode === "overlay", meta.projectId)).catch(() => {});
  }
  announce(ref.owner, "animator");
}

/** Records a terminal Mac draw failure on the animation and notifies open tabs. */
export function failAnimatorDraw(vid: string, why: string): void {
  const ref = parseAnimatorVersion(vid);
  const meta = ref && readAnimatorMeta(ref.owner, ref.id);
  if (!ref || !meta) return;
  rmSync(path.join(animatorItemDir(ref.owner, ref.id), "draw"), { recursive: true, force: true });
  delete meta.drawMode;
  delete meta.drawFps;
  meta.status = "failed";
  meta.error = why.slice(0, 500) || "The draw failed";
  meta.updatedAt = Date.now();
  writeAnimatorMetaSync(meta);
  announce(ref.owner, "animator");
}

export async function removeAnimatorFolder(owner: string, id: string): Promise<void> {
  if (!ANIMATOR_USER.test(owner) || !ANIMATOR_UUID.test(id)) return;
  libraryDb().prepare("DELETE FROM edit_jobs WHERE version_id = ? AND kind = ?").run(animatorVersionId(owner, id), CARDS_DRAW_KIND);
  await rm(animatorItemDir(owner, id), { recursive: true, force: true, maxRetries: 3 });
}

export async function workspaceAnimations(
  owner: string,
  has: (stamp?: string) => boolean,
  remove: (id: string) => Promise<void> = (id) => removeAnimatorFolder(owner, id),
): Promise<{ n: number; drop: () => Promise<void> }> {
  if (!ANIMATOR_USER.test(owner)) return { n: 0, drop: async () => {} };
  const ids = await readdir(animatorOwnerDir(owner)).catch(() => [] as string[]);
  const hit: string[] = [];
  for (const id of ids) {
    const meta = readAnimatorMeta(owner, id);
    if (meta && has(meta.projectId)) hit.push(id);
  }
  return {
    n: hit.length,
    drop: async () => {
      await Promise.all(hit.map(remove));
    },
  };
}
