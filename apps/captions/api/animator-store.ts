import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import {
  ANIMATOR_MAX_SECONDS,
  ANIMATOR_MIN_SECONDS,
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
const CLIP_MAX = 40 * 1024 * 1024;
const STILL_MAX = 5 * 1024 * 1024;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

export interface AnimatorMeta {
  id: string;
  owner: string;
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
  customScript: boolean;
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
export const animatorExtOf = (mode: AnimationMode): "webm" | "mp4" => (mode === "overlay" ? "webm" : "mp4");
export const animatorClipPath = (owner: string, id: string, mode: AnimationMode, draw = false) =>
  path.join(animatorItemDir(owner, id), ...(draw ? ["draw"] : []), `clip.${animatorExtOf(mode)}`);
export const animatorStillPath = (owner: string, id: string, which: (typeof STILLS)[number], draw = false) =>
  path.join(animatorItemDir(owner, id), ...(draw ? ["draw"] : []), `${which}.png`);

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
  writeFileSync(tmp, JSON.stringify(meta));
  renameSync(tmp, file);
}

export async function writeAnimatorMeta(meta: AnimatorMeta): Promise<void> {
  const file = animatorMetaFile(meta.owner, meta.id);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify(meta));
  await rename(tmp, file);
}

export function readAnimatorScript(owner: string, id: string): string {
  try {
    return readFileSync(animatorScriptPath(owner, id), "utf8");
  } catch {
    return "";
  }
}

/* ---- Device relay bridge (called by api/editor/reach.ts, worker.ts, cards/device.ts) ---- */

/** Whether this standalone animation requires `CARDS_ALPHA_KIND` (transparent WebM VP9+alpha). */
export function animatorNeedsAlpha(vid: string): boolean {
  const ref = parseAnimatorVersion(vid);
  const meta = ref && readAnimatorMeta(ref.owner, ref.id);
  return meta?.mode === "overlay";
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
  return {
    width: meta.width,
    height: meta.height,
    fps: meta.fps,
    script,
    cards: [
      {
        id: "c1",
        seconds,
        ...(meta.mode === "overlay" ? { transparent: true } : {}),
        content: {
          id: "c1",
          text: meta.text,
          line: "",
          seconds,
          width: meta.width,
          height: meta.height,
          fps: meta.fps,
          words: [],
          mode: meta.mode,
          ...(meta.note ? { note: meta.note } : {}),
        },
      },
    ],
  };
}

/** POST /api/devices/relay/editor/job/:id/cards/:cardId for a standalone Animator job. */
export async function saveAnimatorCard(vid: string, cardId: string, clip: unknown, stills: unknown): Promise<string | null> {
  const ref = parseAnimatorVersion(vid);
  const meta = ref && readAnimatorMeta(ref.owner, ref.id);
  if (!ref || !meta || cardId !== "c1") return "Not found";
  const three = [stills].flat();
  if (!(clip instanceof File) || three.length !== STILLS.length || !three.every((s): s is File => s instanceof File)) {
    return "Send clip, and still three times";
  }
  if (!clip.size || clip.size > CLIP_MAX || three.some((s) => !s.size || s.size > STILL_MAX)) {
    return "A file is empty or too big";
  }
  const film = Buffer.from(await clip.arrayBuffer());
  const pictures = await Promise.all(three.map(async (s) => Buffer.from(await s.arrayBuffer())));
  if (meta.mode === "overlay") {
    if (!film.subarray(0, 4).equals(WEBM)) return "clip is not a webm";
  } else {
    if (film.subarray(4, 8).toString("latin1") !== "ftyp") return "clip is not an mp4";
  }
  if (!pictures.every((p) => p.subarray(0, 4).equals(PNG))) return "A still is not a PNG";
  const target = animatorClipPath(ref.owner, ref.id, meta.mode, true);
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
  const drawClip = animatorClipPath(ref.owner, ref.id, meta.mode, true);
  const allStills = STILLS.every((s) => existsSync(animatorStillPath(ref.owner, ref.id, s, true)));
  if (!existsSync(drawClip) || !allStills) {
    failAnimatorDraw(vid, "The Mac finished without sending the finished clip.");
    return;
  }
  renameSync(drawClip, animatorClipPath(ref.owner, ref.id, meta.mode, false));
  for (const s of STILLS) {
    renameSync(animatorStillPath(ref.owner, ref.id, s, true), animatorStillPath(ref.owner, ref.id, s, false));
  }
  const staleMode: AnimationMode = meta.mode === "overlay" ? "cutaway" : "overlay";
  rmSync(animatorClipPath(ref.owner, ref.id, staleMode, false), { force: true });
  rmSync(path.join(animatorItemDir(ref.owner, ref.id), "draw"), { recursive: true, force: true });
  meta.status = "done";
  meta.error = undefined;
  meta.rev += 1;
  meta.updatedAt = Date.now();
  writeAnimatorMetaSync(meta);
  announce(ref.owner, "animator");
}

/** Records a terminal Mac draw failure on the animation and notifies open tabs. */
export function failAnimatorDraw(vid: string, why: string): void {
  const ref = parseAnimatorVersion(vid);
  const meta = ref && readAnimatorMeta(ref.owner, ref.id);
  if (!ref || !meta) return;
  rmSync(path.join(animatorItemDir(ref.owner, ref.id), "draw"), { recursive: true, force: true });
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

export async function workspaceAnimations(owner: string, has: (stamp?: string) => boolean): Promise<{ n: number; drop: () => Promise<void> }> {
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
      await Promise.all(hit.map((id) => removeAnimatorFolder(owner, id)));
    },
  };
}
