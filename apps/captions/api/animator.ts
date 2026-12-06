import { existsSync, rmSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { Hono } from "hono";
import {
  ANIMATOR_FPS,
  ANIMATOR_NAME_MAX,
  ANIMATOR_NOTE_MAX,
  ANIMATOR_TEXT_MAX,
  type AnimationDetailView,
  type AnimationItem,
  type AnimationListView,
  type AnimationMode,
  type AnimationStatus,
  type AnimationSummary,
} from "../contracts/animator";
import { CARDS_DRAW_KIND } from "../contracts/devices";
import {
  ANIMATOR_USER,
  animatorClipPath,
  animatorExtOf,
  animatorItemDir,
  animatorOwnerDir,
  animatorScriptPath,
  animatorStillPath,
  animatorVersionId,
  clampAnimatorSeconds,
  readAnimatorMeta,
  readAnimatorScript,
  removeAnimatorFolder,
  writeAnimatorMetaSync,
  type AnimatorMeta,
} from "./animator-store";
import type { AuthVars } from "./auth";
import { addPicture, animationApp, findAnimation } from "./editor/animation-styles";
import { fixPrompt, makePrompt, parseScript } from "./editor/cards/prompts";
import { SCRIPT_MAX, STILLS, type PlannedCard } from "./editor/cards/state";
import { answer, macStatus, MAKE_PICTURES, stylePictures, withdraw } from "./editor/cards/step";
import { plainWhy } from "./editor/store";
import { wakeEditorPolls } from "./lib/mac-claude";
import { FILE_HEADERS, sendFile } from "./lib/send-file";
import { announce } from "./lib/sync";
import { resolveProjectId } from "./lib/workshop/workspace";
import { inCurrentWorkspace } from "./lib/workspace-scope";
import { libraryDb } from "./library/db";
import { enqueueJob } from "./library/jobs";

/**
 * Standalone Animator HTTP routes (`/api/animator`): CRUD, AI script generation or custom JS validation,
 * Mac `cards-draw` queueing, Range-aware clip playback/download, stills, and Animation styles (`/api/animator/styles`).
 */

const MIN_SIDE = 320;
const MAX_SIDE = 3840;

/** In-flight AI script generations, keyed by `<owner>:<id>` so Delete / Stop / re-draw aborts the previous call. */
const writing = new Map<string, AbortController>();
const keyOf = (owner: string, id: string) => `${owner}:${id}`;

/** Count of AI script calls currently in flight (for `/api/health` deploy-wait checks). */
export const animatorWritesAtRisk = (): number => writing.size;

const clampEven = (n: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(n / 2) * 2));

function liveJob(owner: string, id: string): { state: string; error: string | null } | undefined {
  return libraryDb()
    .prepare("SELECT state, error FROM edit_jobs WHERE version_id = ? AND kind = ? ORDER BY id DESC LIMIT 1")
    .get(animatorVersionId(owner, id), CARDS_DRAW_KIND) as { state: string; error: string | null } | undefined;
}

function hasFinalClip(meta: AnimatorMeta): boolean {
  return existsSync(animatorClipPath(meta.owner, meta.id, meta.clipMode ?? meta.mode));
}

function toSummary(meta: AnimatorMeta): AnimationSummary {
  let status: AnimationStatus = meta.status;
  let error = meta.error;
  if (writing.has(keyOf(meta.owner, meta.id))) {
    status = "writing";
    error = undefined;
  } else {
    const job = liveJob(meta.owner, meta.id);
    if (job?.state === "queued") {
      status = "queued";
      error = undefined;
    } else if (job?.state === "running") {
      status = "drawing";
      error = undefined;
    } else if (job?.state === "failed" && (status === "queued" || status === "drawing")) {
      status = "failed";
      error = job.error ?? "The draw failed";
    } else if (status === "writing") {
      status = "failed";
      error = "Interrupted by a server restart. Try again.";
    }
  }
  const hasClip = hasFinalClip(meta);
  return {
    id: meta.id,
    name: meta.name,
    text: meta.text,
    mode: meta.mode,
    ...(hasClip ? { clipMode: meta.clipMode ?? meta.mode } : {}),
    ...(meta.styleId ? { styleId: meta.styleId } : {}),
    width: meta.width,
    height: meta.height,
    fps: meta.fps,
    seconds: meta.seconds,
    status,
    ...(error ? { error } : {}),
    hasClip,
    hasStill: existsSync(animatorStillPath(meta.owner, meta.id, "middle")),
    rev: meta.rev,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    ...(meta.likedAt ? { likedAt: meta.likedAt } : {}),
  };
}

function toItem(meta: AnimatorMeta): AnimationItem {
  return {
    ...toSummary(meta),
    note: meta.note,
    script: readAnimatorScript(meta.owner, meta.id),
    customScript: meta.customScript,
    ...(meta.projectId ? { projectId: meta.projectId } : {}),
  };
}

function macProblem(owner: string, mode: AnimationMode): string | null {
  const st = macStatus(owner, mode === "overlay");
  if (st === "ok") return null;
  if (st === "needs_update") return "Update Creator Toolset on your Mac to draw transparent overlays.";
  return "Open Creator Toolset on your Mac to draw animations.";
}

function asPlannedCard(meta: AnimatorMeta): PlannedCard {
  return {
    id: "c1",
    first: 1,
    last: 1,
    text: meta.text,
    seconds: meta.seconds,
    mode: meta.mode,
    ...(meta.note ? { note: meta.note } : {}),
  };
}

function queueMacDraw(meta: AnimatorMeta): void {
  const db = libraryDb();
  const vid = animatorVersionId(meta.owner, meta.id);
  withdraw(db, vid);
  rmSync(path.join(animatorItemDir(meta.owner, meta.id), "draw"), { recursive: true, force: true });
  meta.drawMode = meta.mode;
  meta.status = "queued";
  meta.error = undefined;
  meta.updatedAt = Date.now();
  writeAnimatorMetaSync(meta);
  enqueueJob(db, "animator", vid, CARDS_DRAW_KIND, meta.owner, true, "edit_jobs");
  announce(meta.owner, "animator");
  void wakeEditorPolls();
}

export async function dropAnimation(owner: string, id: string): Promise<void> {
  const key = keyOf(owner, id);
  writing.get(key)?.abort();
  writing.delete(key);
  await removeAnimatorFolder(owner, id);
}

export const animatorApp = new Hono<{ Variables: AuthVars }>();

// Shared Animation styles store, gated under /api/animator so Animator works even if Editor is turned off
animatorApp.route("/styles", animationApp);

animatorApp.get("/", async (c) => {
  const user = c.get("user");
  const owner = user.username;
  if (!ANIMATOR_USER.test(owner)) return c.json({ error: "Unauthorized" }, 401);
  const inWs = await inCurrentWorkspace(user);
  const ids = await readdir(animatorOwnerDir(owner)).catch(() => [] as string[]);
  const items: AnimationSummary[] = [];
  for (const id of ids) {
    const meta = readAnimatorMeta(owner, id);
    if (!meta || (inWs && !inWs(meta.projectId))) continue;
    items.push(toSummary(meta));
  }
  items.sort((a, b) => b.updatedAt - a.updatedAt);
  const view: AnimationListView = {
    items,
    mac: macStatus(owner, false),
    macAlpha: macStatus(owner, true),
  };
  return c.json(view);
});

animatorApp.post("/", async (c) => {
  const user = c.get("user");
  const owner = user.username;
  if (!ANIMATOR_USER.test(owner)) return c.json({ error: "Unauthorized" }, 401);
  const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const now = Date.now();
  const id = randomUUID();
  const mode: AnimationMode = b.mode === "overlay" ? "overlay" : "cutaway";
  const width = typeof b.width === "number" && Number.isFinite(b.width) ? clampEven(b.width, MIN_SIDE, MAX_SIDE) : 1080;
  const height = typeof b.height === "number" && Number.isFinite(b.height) ? clampEven(b.height, MIN_SIDE, MAX_SIDE) : 1920;
  const fps = b.fps === 60 ? 60 : 30;
  const seconds = typeof b.seconds === "number" && Number.isFinite(b.seconds) ? clampAnimatorSeconds(b.seconds) : 3;
  const name = (typeof b.name === "string" ? b.name.trim() : "").slice(0, ANIMATOR_NAME_MAX) || "Untitled animation";
  const text = (typeof b.text === "string" ? b.text.trim() : "").slice(0, ANIMATOR_TEXT_MAX);
  const note = (typeof b.note === "string" ? b.note.trim() : "").slice(0, ANIMATOR_NOTE_MAX);
  const styleId = typeof b.styleId === "string" && findAnimation(owner, b.styleId) ? b.styleId : undefined;
  const projectId = await resolveProjectId(user, typeof b.projectId === "string" ? b.projectId : undefined);
  const meta: AnimatorMeta = {
    id,
    owner,
    ...(projectId ? { projectId } : {}),
    name,
    text,
    note,
    ...(styleId ? { styleId } : {}),
    width,
    height,
    fps,
    seconds,
    mode,
    customScript: b.customScript === true,
    status: "draft",
    rev: 0,
    createdAt: now,
    updatedAt: now,
  };
  writeAnimatorMetaSync(meta);
  if (typeof b.script === "string" && b.script.length <= SCRIPT_MAX) {
    await writeFile(animatorScriptPath(owner, id), b.script);
  }
  const view: AnimationDetailView = {
    item: toItem(meta),
    mac: macStatus(owner, false),
    macAlpha: macStatus(owner, true),
  };
  return c.json(view, 201);
});

animatorApp.get("/:id", (c) => {
  const owner = c.get("user").username;
  const meta = readAnimatorMeta(owner, c.req.param("id"));
  if (!meta) return c.json({ error: "Not found" }, 404);
  const view: AnimationDetailView = {
    item: toItem(meta),
    mac: macStatus(owner, false),
    macAlpha: macStatus(owner, true),
  };
  return c.json(view);
});

animatorApp.patch("/:id", async (c) => {
  const owner = c.get("user").username;
  const id = c.req.param("id");
  if (!readAnimatorMeta(owner, id)) return c.json({ error: "Not found" }, 404);
  const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b) return c.json({ error: "Expected JSON body" }, 400);

  let cleanName: string | undefined;
  if (typeof b.name === "string") {
    cleanName = b.name.trim().slice(0, ANIMATOR_NAME_MAX);
    if (!cleanName) return c.json({ error: "Name cannot be empty" }, 400);
  }
  if (typeof b.styleId === "string" && b.styleId && !findAnimation(owner, b.styleId)) {
    return c.json({ error: "Animation style not found" }, 400);
  }
  if (typeof b.script === "string") {
    if (b.script.length > SCRIPT_MAX) return c.json({ error: `Script is over ${SCRIPT_MAX.toLocaleString("en-US")} characters` }, 400);
    await mkdir(animatorItemDir(owner, id), { recursive: true });
    await writeFile(animatorScriptPath(owner, id), b.script);
  }

  // Re-read after awaits so we never overwrite a Mac draw completion, rev bump, or concurrent update.
  const meta = readAnimatorMeta(owner, id);
  if (!meta) return c.json({ error: "Not found" }, 404);
  if (cleanName !== undefined) meta.name = cleanName;
  if (typeof b.text === "string") meta.text = b.text.trim().slice(0, ANIMATOR_TEXT_MAX);
  if (typeof b.note === "string") meta.note = b.note.trim().slice(0, ANIMATOR_NOTE_MAX);
  if (b.styleId === null || b.styleId === "") {
    delete meta.styleId;
  } else if (typeof b.styleId === "string") {
    meta.styleId = b.styleId;
  }
  if (typeof b.width === "number" && Number.isFinite(b.width)) meta.width = clampEven(b.width, MIN_SIDE, MAX_SIDE);
  if (typeof b.height === "number" && Number.isFinite(b.height)) meta.height = clampEven(b.height, MIN_SIDE, MAX_SIDE);
  if (typeof b.fps === "number" && (ANIMATOR_FPS as readonly number[]).includes(b.fps)) meta.fps = b.fps;
  if (typeof b.seconds === "number" && Number.isFinite(b.seconds)) meta.seconds = clampAnimatorSeconds(b.seconds);
  if (b.mode === "cutaway" || b.mode === "overlay") meta.mode = b.mode;
  if (typeof b.customScript === "boolean") meta.customScript = b.customScript;
  meta.updatedAt = Date.now();
  writeAnimatorMetaSync(meta);
  return c.json({ item: toItem(meta), mac: macStatus(owner, false), macAlpha: macStatus(owner, true) } satisfies AnimationDetailView);
});

animatorApp.delete("/:id", async (c) => {
  const owner = c.get("user").username;
  const id = c.req.param("id");
  const meta = readAnimatorMeta(owner, id);
  if (!meta) return c.json({ error: "Not found" }, 404);
  await dropAnimation(owner, id);
  return c.json({ ok: true });
});

animatorApp.post("/:id/draw", async (c) => {
  const owner = c.get("user").username;
  const id = c.req.param("id");
  if (!readAnimatorMeta(owner, id)) return c.json({ error: "Not found" }, 404);
  const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const meta = readAnimatorMeta(owner, id);
  if (!meta) return c.json({ error: "Not found" }, 404);

  const useScript = b.mode === "script" || (b.mode !== "ai" && meta.customScript);
  const fix = b.fix === true;

  const needMac = macProblem(owner, meta.mode);
  if (needMac) return c.json({ error: needMac }, 409);

  const key = keyOf(owner, id);

  if (useScript) {
    const raw = typeof b.script === "string" ? b.script : readAnimatorScript(owner, id);
    let checked: string;
    try {
      checked = parseScript(raw);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
    writing.get(key)?.abort();
    writing.delete(key);
    await mkdir(animatorItemDir(owner, id), { recursive: true });
    await writeFile(animatorScriptPath(owner, id), checked);
    const fresh = readAnimatorMeta(owner, id);
    if (!fresh) return c.json({ error: "Not found" }, 404);
    fresh.customScript = true;
    queueMacDraw(fresh);
    return c.json({ item: toItem(fresh), mac: macStatus(owner, false), macAlpha: macStatus(owner, true) } satisfies AnimationDetailView);
  }

  if (!meta.text.trim() && !meta.note.trim()) {
    return c.json({ error: "Add words on screen or a description first." }, 400);
  }

  // Cancel any earlier in-flight generation for this item now that the new request is valid
  writing.get(key)?.abort();
  writing.delete(key);

  const style = meta.styleId ? findAnimation(owner, meta.styleId) : undefined;
  const existingScript = readAnimatorScript(owner, id);
  const prevError = meta.error;
  const ctl = new AbortController();
  writing.set(key, ctl);
  withdraw(libraryDb(), animatorVersionId(owner, id));
  delete meta.drawMode;
  meta.customScript = false;
  meta.status = "writing";
  meta.error = undefined;
  meta.updatedAt = Date.now();
  writeAnimatorMetaSync(meta);
  announce(owner, "animator");

  // Run AI generation in the background so the HTTP response returns immediately without proxy timeouts
  void (async () => {
    try {
      const card = asPlannedCard(meta);
      const brief = style?.brief ?? "";
      const frame = { brief, width: meta.width, height: meta.height, fps: meta.fps, cards: [card] };
      let script: string;
      if (fix && existingScript.trim() && prevError) {
        const prompt = fixPrompt({ ...frame, script: existingScript, error: prevError });
        script = await answer(owner, prompt, [], parseScript, ctl.signal);
      } else {
        const pics = style ? await stylePictures(owner, style, MAKE_PICTURES) : { images: [], made: 0, inspirations: 0 };
        const prompt = makePrompt({ ...frame, made: pics.made, inspirations: pics.inspirations });
        script = await answer(owner, prompt, pics.images, parseScript, ctl.signal);
      }
      if (ctl.signal.aborted || writing.get(key) !== ctl) return;
      if (!readAnimatorMeta(owner, id)) return;
      await mkdir(animatorItemDir(owner, id), { recursive: true });
      await writeFile(animatorScriptPath(owner, id), script);
      if (ctl.signal.aborted || writing.get(key) !== ctl) return;
      writing.delete(key);
      const fresh = readAnimatorMeta(owner, id);
      if (!fresh) return;
      const macErr = macProblem(owner, fresh.mode);
      if (macErr) {
        fresh.status = "failed";
        fresh.error = macErr;
        fresh.updatedAt = Date.now();
        writeAnimatorMetaSync(fresh);
        announce(owner, "animator");
        return;
      }
      queueMacDraw(fresh);
    } catch (e) {
      if (ctl.signal.aborted || writing.get(key) !== ctl) return;
      writing.delete(key);
      const fresh = readAnimatorMeta(owner, id);
      if (!fresh) return;
      fresh.status = "failed";
      fresh.error = plainWhy(e instanceof Error ? e.message : String(e))?.slice(0, 300) || "Could not write the animation script.";
      fresh.updatedAt = Date.now();
      writeAnimatorMetaSync(fresh);
      announce(owner, "animator");
    }
  })();

  return c.json({ item: toItem(meta), mac: macStatus(owner, false), macAlpha: macStatus(owner, true) } satisfies AnimationDetailView, 202);
});

animatorApp.post("/:id/stop", (c) => {
  const owner = c.get("user").username;
  const id = c.req.param("id");
  const meta = readAnimatorMeta(owner, id);
  if (!meta) return c.json({ error: "Not found" }, 404);
  const key = keyOf(owner, id);
  writing.get(key)?.abort();
  writing.delete(key);
  withdraw(libraryDb(), animatorVersionId(owner, id));
  delete meta.drawMode;
  meta.status = hasFinalClip(meta) ? "done" : "draft";
  meta.error = undefined;
  meta.updatedAt = Date.now();
  writeAnimatorMetaSync(meta);
  announce(owner, "animator");
  return c.json({ item: toItem(meta), mac: macStatus(owner, false), macAlpha: macStatus(owner, true) } satisfies AnimationDetailView);
});

animatorApp.post("/:id/like", async (c) => {
  const owner = c.get("user").username;
  const id = c.req.param("id");
  const initial = readAnimatorMeta(owner, id);
  if (!initial) return c.json({ error: "Not found" }, 404);
  const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const styleId = typeof b.styleId === "string" && b.styleId ? b.styleId : initial.styleId;
  if (!styleId || !findAnimation(owner, styleId)) {
    return c.json({ error: "Pick an animation style first to save liked stills to it." }, 400);
  }
  const stillFile = animatorStillPath(owner, id, "middle");
  if (!existsSync(stillFile)) return c.json({ error: "Create the animation before saving a still." }, 400);
  const saved = await addPicture(owner, styleId, stillFile, "made");
  if (!saved) return c.json({ error: "Animation style not found" }, 404);
  if (typeof saved === "string") return c.json({ error: saved }, 400);
  const meta = readAnimatorMeta(owner, id);
  if (!meta) return c.json({ error: "Not found" }, 404);
  meta.likedAt = Date.now();
  meta.updatedAt = Date.now();
  writeAnimatorMetaSync(meta);
  return c.json({ item: toItem(meta), mac: macStatus(owner, false), macAlpha: macStatus(owner, true) } satisfies AnimationDetailView);
});

animatorApp.get("/:id/still/:which", async (c) => {
  const owner = c.get("user").username;
  const meta = readAnimatorMeta(owner, c.req.param("id"));
  const which = c.req.param("which");
  if (!meta || !(STILLS as readonly string[]).includes(which)) return c.json({ error: "Not found" }, 404);
  const bytes = await readFile(animatorStillPath(owner, meta.id, which as (typeof STILLS)[number])).catch(() => null);
  if (!bytes) return c.json({ error: "Not found" }, 404);
  return new Response(bytes, { headers: { ...FILE_HEADERS, "Content-Type": "image/png", "Cache-Control": "no-store" } });
});

animatorApp.get("/:id/clip", async (c) => {
  const owner = c.get("user").username;
  const meta = readAnimatorMeta(owner, c.req.param("id"));
  if (!meta) return c.json({ error: "Not found" }, 404);
  const clipMode = meta.clipMode ?? meta.mode;
  const file = animatorClipPath(owner, meta.id, clipMode);
  if (!existsSync(file)) return c.json({ error: "Not found" }, 404);
  const ext = animatorExtOf(clipMode);
  const contentType = ext === "webm" ? "video/webm" : "video/mp4";
  const baseName = meta.name.replace(/[\\/\x00-\x1f]+/g, " ").trim().slice(0, 64) || "animation";
  const download = c.req.query("download") === "1" ? `${baseName}.${ext}` : undefined;
  return sendFile(c, file, contentType, download, "no-store");
});
