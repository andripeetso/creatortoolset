import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import {
  ANIMATION_BRIEF_MAX,
  CAROUSEL_BRIEF_MAX,
  MAX_ANIMATION_STYLES,
  MAX_CAROUSEL_STYLES,
  MAX_EARLIER_BRIEFS,
  MAX_INSPIRATIONS,
  MAX_MADE,
  PICTURE_MAX_BYTES,
  PICTURE_MAX_SIDE,
  STYLE_NAME_MAX,
  VIDEO_STILLS,
  type AnimationStyle,
  type AnimationStylesView,
  type StylePicture,
  type StylePreview,
} from "../../contracts/editor-styles";
import { picturesInChat } from "../assistant";
import { jobTurn, type AuthVars } from "../auth";
import { env } from "../lib/env";
import { sendFile } from "../lib/send-file";
import { libraryDb } from "../library/db";
import { canReferenceLibraryFromWorkspace } from "../library/access";
import { currentWorkspaceId, inCurrentWorkspace, workspaceScope } from "../lib/workspace-scope";
import { workspaceOwnerFor, workspacePermissionsOf } from "../lib/workspaces";
import { pictureMade } from "../lib/clip-frame";
import { mayChange } from "../users";
import { notTyped } from "./own-words";
import { ownerOf, sourcesWorkspace } from "./store";
import { change, changeWorkspaceStyles, listedIn, ownedWorkspaceIds, read, type Saved } from "./styles";

/**
 * Animation styles and carousel styles (contracts/editor-styles.ts):
 * - Workspace-scoped styles live in $DATA_DIR/workspaces/<workspaceId>/animation-styles.json and their pictures in
 *   $DATA_DIR/workspaces/<workspaceId>/animation-styles/<styleId>/<pictureId>.jpg, shared by all members of that
 *   workspace with independent per-workspace caps.
 * - Solo/legacy account styles live in $DATA_DIR/editor-styles/<username>.json and their pictures in
 *   $DATA_DIR/editor-styles/<username>/<styleId>/<pictureId>.jpg.
 */

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const USER = /^[a-zA-Z0-9._-]{1,64}$/;
const SAFE_WS = /^[a-zA-Z0-9._-]{1,128}$/;
const isSafeWs = (ws: string | undefined): ws is string => !!ws && SAFE_WS.test(ws) && !ws.includes("..");
/** The biggest file taken as a picture, before it is made small. */
const UPLOAD_MAX = 20 * 1024 * 1024;

export type StyleKind = "animation" | "carousel";
/** What sets the two lists apart: how many an account/workspace keeps, the longest brief, and where the person finds them. */
const KIND = {
  animation: { most: MAX_ANIMATION_STYLES, brief: ANIMATION_BRIEF_MAX, many: "animation styles", place: "Editor, Animation styles" },
  carousel: { most: MAX_CAROUSEL_STYLES, brief: CAROUSEL_BRIEF_MAX, many: "carousel styles", place: "Designer, Carousel styles" },
} as const;

/** What a save from the assistant's reply is told when the brief is not the person's own words (own-words.ts). */
export const briefNotTyped = (kind: StyleKind) =>
  `The description was not saved: it is not the user's own words in this chat. Send a whole phrase they typed themselves, or a passage of a long text they pasted with this message, word for word, or leave brief out: they write it on the style's sheet (${KIND[kind].place}).`;
export const BRIEF_NOT_TYPED = briefNotTyped("animation");
const FULL = `A style keeps at most ${MAX_INSPIRATIONS} inspirations: remove one first`;

interface WorkspaceAnimSaved {
  animation?: AnimationStyle[];
  carousel?: AnimationStyle[];
}

export const workspaceAnimationStylesFile = (workspaceId: string) => path.join(env.dataDir, "workspaces", workspaceId, "animation-styles.json");
const wsDirOf = (workspaceId: string, styleId: string) => path.join(env.dataDir, "workspaces", workspaceId, "animation-styles", styleId);
const dirOf = (username: string, styleId: string) => path.join(env.dataDir, "editor-styles", username, styleId);

function readWorkspaceAnim(workspaceId: string): WorkspaceAnimSaved {
  try {
    if (!isSafeWs(workspaceId)) return {};
    const f = JSON.parse(readFileSync(workspaceAnimationStylesFile(workspaceId), "utf8")) as WorkspaceAnimSaved;
    return {
      ...(Array.isArray(f.animation) ? { animation: f.animation } : {}),
      ...(Array.isArray(f.carousel) ? { carousel: f.carousel } : {}),
    };
  } catch {
    return {};
  }
}

function changeWorkspaceAnim<T>(workspaceId: string, fn: (f: WorkspaceAnimSaved) => T): T {
  if (!isSafeWs(workspaceId)) throw new Error("Bad workspace id");
  const f = readWorkspaceAnim(workspaceId);
  const out = fn(f);
  if (typeof out === "string") return out;
  const file = workspaceAnimationStylesFile(workspaceId);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(f, null, 2));
  renameSync(`${file}.tmp`, file);
  return out;
}

/** A style of either list, in a file read now or in hand. */
const inFile = (f: Pick<Saved, "animation" | "carousel">, id: string) => [...(f.animation ?? []), ...(f.carousel ?? [])].find((s) => s.id === id) ?? null;

/** Workspace id holding `styleId`, or null when stored in legacy account file or absent. */
function animWorkspaceFor(username: string, styleId: string, ws?: string): string | null {
  if (isSafeWs(ws) && inFile(readWorkspaceAnim(ws), styleId)) return ws;
  if (inFile(read(username), styleId)) return null;
  for (const projId of ownedWorkspaceIds(username)) {
    if (projId === ws) continue;
    if (inFile(readWorkspaceAnim(projId), styleId)) return projId;
  }
  return null;
}

export function stylesOf(username: string, kind: StyleKind, workspaceId?: string): AnimationStyle[] {
  const ws = workspaceId ?? workspaceScope.getStore()?.id;
  if (isSafeWs(ws)) {
    const wsList = readWorkspaceAnim(ws)[kind] ?? [];
    const owner = workspaceOwnerFor(username, ws) ?? username;
    const legacyList = (read(owner)[kind] ?? []).filter(listedIn(ws));
    if (!legacyList.length) return wsList;
    const seen = new Set(wsList.map((s) => s.id));
    const merged = [...wsList];
    for (const s of legacyList) {
      if (!seen.has(s.id)) {
        seen.add(s.id);
        merged.push(s);
      }
    }
    return merged;
  }
  const byId = new Map<string, AnimationStyle>();
  for (const s of read(username)[kind] ?? []) byId.set(s.id, s);
  for (const projId of ownedWorkspaceIds(username)) {
    for (const s of readWorkspaceAnim(projId)[kind] ?? []) byId.set(s.id, s);
  }
  return [...byId.values()];
}
export const animationStyles = (username: string, workspaceId?: string): AnimationStyle[] => stylesOf(username, "animation", workspaceId);
export const carouselStyles = (username: string, workspaceId?: string): AnimationStyle[] => stylesOf(username, "carousel", workspaceId);
export const findAnimation = (username: string, id: string, workspaceId?: string): AnimationStyle | null => animationStyles(username, workspaceId).find((s) => s.id === id) ?? null;

/** A picture's file, or null when no style of the workspace/account has such a picture. */
export function pictureFile(username: string, styleId: string, pictureId: string, workspaceId?: string): string | null {
  if (!USER.test(username) || !ID.test(styleId) || !ID.test(pictureId)) return null;
  const ws = workspaceId ?? workspaceScope.getStore()?.id;
  if (isSafeWs(ws)) {
    if (inFile(readWorkspaceAnim(ws), styleId)?.pictures.some((p) => p.id === pictureId)) {
      return path.join(wsDirOf(ws, styleId), `${pictureId}.jpg`);
    }
    const owner = workspaceOwnerFor(username, ws);
    if (owner && owner !== username && inFile(read(owner), styleId)?.pictures.some((p) => p.id === pictureId)) {
      return path.join(dirOf(owner, styleId), `${pictureId}.jpg`);
    }
  }
  if (inFile(read(username), styleId)?.pictures.some((p) => p.id === pictureId)) {
    return path.join(dirOf(username, styleId), `${pictureId}.jpg`);
  }
  for (const projId of ownedWorkspaceIds(username)) {
    if (projId === ws) continue;
    if (inFile(readWorkspaceAnim(projId), styleId)?.pictures.some((p) => p.id === pictureId)) {
      return path.join(wsDirOf(projId, styleId), `${pictureId}.jpg`);
    }
  }
  return null;
}

/** The name and the brief a body carries, checked. A string is what is wrong with it. Nothing else of a style can be sent. */
function clean(body: Record<string, unknown>, kind: StyleKind): { name?: string; brief?: string } | string {
  const out: { name?: string; brief?: string } = {};
  if (body.name !== undefined) {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) return "Give the style a name";
    if (name.length > STYLE_NAME_MAX) return `A style's name is at most ${STYLE_NAME_MAX} characters`;
    out.name = name;
  }
  if (body.brief !== undefined) {
    if (typeof body.brief !== "string") return "brief is text";
    const brief = body.brief.trim();
    if (brief.length > KIND[kind].brief) return `The brief is at most ${KIND[kind].brief} characters`;
    out.brief = brief;
  }
  return out;
}

export function createAnimation(
  username: string,
  body: Record<string, unknown>,
  kind: StyleKind = "animation",
  projectId?: string,
  workspaceId?: string,
): AnimationStyle | string {
  const given = clean(body, kind);
  if (typeof given === "string") return given;
  if (!given.name) return "Give the style a name";
  const ws = workspaceId ?? projectId;
  const now = Date.now();
  const style: AnimationStyle = { id: randomUUID(), name: given.name, brief: given.brief ?? "", pictures: [], ...(ws ? { projectId: ws } : {}), createdAt: now, updatedAt: now };
  if (isSafeWs(ws)) {
    return changeWorkspaceAnim(ws, (f) => {
      const list = (f[kind] ??= []);
      if (list.length >= KIND[kind].most) return `A workspace keeps at most ${KIND[kind].most} ${KIND[kind].many}: delete one first`;
      list.push(style);
      return style;
    });
  }
  return change(username, (f) => {
    const list = (f[kind] ??= []);
    if (list.length >= KIND[kind].most) return `An account keeps at most ${KIND[kind].most} ${KIND[kind].many}: delete one first`;
    list.push(style);
    return style;
  });
}

/** Changes the name or the brief. Null: no such style. A string is why it was refused. */
export function updateAnimation(
  username: string,
  id: string,
  body: Record<string, unknown>,
  kind: StyleKind = "animation",
  workspaceId?: string,
): AnimationStyle | string | null {
  const given = clean(body, kind);
  if (typeof given === "string") return given;
  const apply = (f: WorkspaceAnimSaved): AnimationStyle | null => {
    const list = f[kind] ?? [];
    const at = list.findIndex((s) => s.id === id);
    if (at < 0) return null;
    const was = list[at]!;
    // a brief replaced is kept, so the person can put it back (restoreBrief); `at` is its key, so two in one
    // millisecond still get their own
    const earlier = given.brief !== undefined && was.brief && given.brief !== was.brief
      ? { earlier: [{ brief: was.brief, at: Math.max(Date.now(), (was.earlier?.[0]?.at ?? 0) + 1) }, ...(was.earlier ?? [])].slice(0, MAX_EARLIER_BRIEFS) }
      : {};
    return (list[at] = { ...was, ...given, ...earlier, updatedAt: Date.now() });
  };
  const ws = workspaceId ?? workspaceScope.getStore()?.id;
  const targetWs = animWorkspaceFor(username, id, ws);
  return targetWs ? changeWorkspaceAnim(targetWs, apply) : change(username, apply);
}

/** An earlier brief (by when it was replaced) as the brief again; the one it replaces is kept in its place. Null: no such style or brief. */
export function restoreBrief(username: string, id: string, at: number, kind: StyleKind = "animation", workspaceId?: string): AnimationStyle | null {
  const ws = workspaceId ?? workspaceScope.getStore()?.id;
  const old = stylesOf(username, kind, ws).find((s) => s.id === id)?.earlier?.find((e) => e.at === at);
  if (!old) return null;
  const done = updateAnimation(username, id, { brief: old.brief }, kind, ws);
  if (!done || typeof done === "string") return null;
  const drop = (f: WorkspaceAnimSaved) => {
    const s = inFile(f, id);
    if (!s) return null;
    s.earlier = (s.earlier ?? []).filter((e) => !(e.at === at && e.brief === old.brief));
    return s;
  };
  const targetWs = animWorkspaceFor(username, id, ws);
  // the restored one leaves the list: it is the brief now
  return targetWs ? changeWorkspaceAnim(targetWs, drop) : change(username, drop);
}

/** The style goes with its pictures, and the editing styles that named an animation style name none. False: no such style. */
export async function deleteAnimation(username: string, id: string, kind: StyleKind = "animation", workspaceId?: string): Promise<boolean> {
  const ws = workspaceId ?? workspaceScope.getStore()?.id;
  const targetWs = animWorkspaceFor(username, id, ws);
  if (targetWs) {
    const goneWs = changeWorkspaceAnim(targetWs, (f) => {
      const n = f[kind]?.length ?? 0;
      const left = (f[kind] = (f[kind] ?? []).filter((s) => s.id !== id));
      return left.length < n;
    });
    if (goneWs) {
      if (kind === "animation") {
        changeWorkspaceStyles(targetWs, (f) => {
          for (const s of f.editing) if (s.animation === id) s.animation = null;
        });
        change(username, (f) => {
          for (const s of f.editing) if (s.animation === id) s.animation = null;
        });
      }
      if (ID.test(id)) await rm(wsDirOf(targetWs, id), { recursive: true, force: true });
      clearPreviewCache();
      return true;
    }
  }
  const gone = change(username, (f) => {
    const n = f[kind]?.length ?? 0;
    const left = (f[kind] = (f[kind] ?? []).filter((s) => s.id !== id));
    if (kind === "animation") for (const s of f.editing) if (s.animation === id) s.animation = null;
    return left.length < n;
  });
  if (gone && USER.test(username) && ID.test(id)) {
    await rm(dirOf(username, id), { recursive: true, force: true });
    clearPreviewCache(username);
  }
  return gone;
}

/**
 * `src` as a JPEG at `out`, no longer than `side` on its long side and no bigger than `bytes`: the quality goes down,
 * then the size, until it fits. Made by the `picture` task (work/tasks/frames.ts): on one of `actor`'s computers unless
 * the server's video work is on. True when made, else the line why not.
 */
export const fitJpeg = (
  actor: string,
  src: string,
  out: string,
  side: number,
  bytes: number,
  workspaceId?: string | null,
): Promise<true | string> =>
  pictureMade(
    actor,
    { files: { src }, out: [], ext: "jpg", to: out, fit: { side, bytes } },
    undefined,
    workspaceId ?? workspaceScope.getStore()?.id ?? null,
  );

/**
 * Tiles the numbered pictures in `dir` (001.png, …) into one sheet at `out`, each 540 wide and `h` high, `cols` × `rows`:
 * the cards' stills a Mac drew, for the look call (cards/step.ts lookSheet), by the `picture` task as fitJpeg.
 */
export const tilePictures = (
  actor: string,
  dir: string,
  out: string,
  h: number,
  cols: number,
  rows: number,
  workspaceId?: string | null,
): Promise<true | string> =>
  pictureMade(
    actor,
    {
      files: Object.fromEntries(readdirSync(dir).filter((n) => /^\d{3}\.png$/.test(n)).map((n) => [n, path.join(dir, n)])),
      out: [],
      ext: "png",
      to: out,
      tile: { h, cols, rows },
    },
    undefined,
    workspaceId ?? workspaceScope.getStore()?.id ?? null,
  );

/**
 * Adds the picture at `src` to a style, made small (PICTURE_MAX_SIDE, PICTURE_MAX_BYTES). An inspiration over
 * MAX_INSPIRATIONS is refused; a made one over MAX_MADE takes the place of the oldest made one. Null: no such style.
 * A string is why it was refused. `chat`: the assistant chat's picture it comes from; one the style already has from
 * there is not added again (the style comes back as it is).
 */
export async function addPicture(
  username: string,
  styleId: string,
  src: string,
  kind: StylePicture["kind"],
  chat?: string,
  video?: string,
  workspaceId?: string,
): Promise<AnimationStyle | string | null> {
  const full = FULL;
  if (!USER.test(username) || !ID.test(styleId)) return null;
  const ws = workspaceId ?? workspaceScope.getStore()?.id;
  const targetWs = animWorkspaceFor(username, styleId, ws);
  const now = targetWs ? inFile(readWorkspaceAnim(targetWs), styleId) : inFile(read(username), styleId);
  if (!now) return null;
  if (chat && now.pictures.some((p) => p.chat === chat)) return now;
  if (video && now.pictures.some((p) => p.video === video)) return now;
  if (kind === "inspiration" && now.pictures.filter((p) => p.kind === kind).length >= MAX_INSPIRATIONS) return full;
  const dir = targetWs ? wsDirOf(targetWs, styleId) : dirOf(username, styleId);
  const pic: StylePicture = { id: randomUUID(), kind, at: Date.now(), ...(chat ? { chat } : {}), ...(video ? { video } : {}) };
  const file = path.join(dir, `${pic.id}.jpg`);
  await mkdir(dir, { recursive: true });
  const made = await fitJpeg(username, src, file, PICTURE_MAX_SIDE, PICTURE_MAX_BYTES);
  if (made !== true) {
    await rm(file, { force: true });
    return made === "That picture could not be read" ? "That file is not a picture this app can read" : made;
  }
  const dropped: string[] = [];
  const mutate = (f: WorkspaceAnimSaved) => {
    const s = inFile(f, styleId);
    if (!s) return null;
    const same = s.pictures.filter((p) => p.kind === kind);
    if (kind === "inspiration" && same.length >= MAX_INSPIRATIONS) return full;
    // the oldest liked stills make room: the collection follows what the person likes now
    for (const old of kind === "made" ? same.sort((a, b) => a.at - b.at).slice(0, Math.max(0, same.length + 1 - MAX_MADE)) : []) dropped.push(old.id);
    s.pictures = [...s.pictures.filter((p) => !dropped.includes(p.id)), pic];
    s.updatedAt = Date.now();
    return s;
  };
  const saved = targetWs ? changeWorkspaceAnim(targetWs, mutate) : change(username, mutate);
  if (!saved || typeof saved === "string") await rm(file, { force: true });
  for (const id of dropped) await rm(path.join(dir, `${id}.jpg`), { force: true });
  return saved;
}

/**
 * Pictures already made small (a style suggestion's stills, style-proposals.ts) added to a style as inspirations, as
 * they are: copied in and recorded at once, with no computer asked. Null: no such style. A string: it holds too many.
 */
export async function addFitted(username: string, styleId: string, files: string[], workspaceId?: string): Promise<AnimationStyle | string | null> {
  if (!USER.test(username) || !ID.test(styleId)) return null;
  const ws = workspaceId ?? workspaceScope.getStore()?.id;
  const targetWs = animWorkspaceFor(username, styleId, ws);
  if (!targetWs && !inFile(read(username), styleId)) return null;
  const dir = targetWs ? wsDirOf(targetWs, styleId) : dirOf(username, styleId);
  await mkdir(dir, { recursive: true });
  const pics: StylePicture[] = [];
  for (const f of files) {
    const pic: StylePicture = { id: randomUUID(), kind: "inspiration", at: Date.now() };
    await copyFile(f, path.join(dir, `${pic.id}.jpg`));
    pics.push(pic);
  }
  const mutate = (f: WorkspaceAnimSaved) => {
    const s = inFile(f, styleId);
    if (!s) return null;
    if (s.pictures.filter((p) => p.kind === "inspiration").length + pics.length > MAX_INSPIRATIONS) return FULL;
    s.pictures = [...s.pictures, ...pics];
    s.updatedAt = Date.now();
    return s;
  };
  const saved = targetWs ? changeWorkspaceAnim(targetWs, mutate) : change(username, mutate);
  if (!saved || typeof saved === "string") for (const p of pics) await rm(path.join(dir, `${p.id}.jpg`), { force: true });
  return saved;
}

/** Takes a picture out of a style. Null: no such style or picture. */
export async function removePicture(username: string, styleId: string, pictureId: string, workspaceId?: string): Promise<AnimationStyle | null> {
  const ws = workspaceId ?? workspaceScope.getStore()?.id;
  const file = pictureFile(username, styleId, pictureId, ws);
  if (!file) return null;
  const targetWs = animWorkspaceFor(username, styleId, ws);
  const mutate = (f: WorkspaceAnimSaved) => {
    const s = inFile(f, styleId);
    if (!s) return null;
    s.pictures = s.pictures.filter((p) => p.id !== pictureId);
    s.updatedAt = Date.now();
    return s;
  };
  const saved = targetWs ? changeWorkspaceAnim(targetWs, mutate) : change(username, mutate);
  await rm(file, { force: true });
  return saved;
}

interface ResolvedPreview {
  file: string;
  type: string;
  kind: StylePreview["kind"];
  alpha?: boolean;
  rev: number;
  rank: number;
}

const CARD_ID = /^[a-zA-Z0-9_-]{1,32}$/;
/** Cap auto-saved style previews so 4K/long renders do not bloat the styles grid. */
const PREVIEW_MAX_BYTES = 8 * 1024 * 1024;
const PREVIEW_CACHE_TTL_MS = 30_000;
const PREVIEW_CACHE_MAX = 200;
const CLIP_FORMATS = [
  ["webm", "video/webm", true],
  ["mp4", "video/mp4", false],
] as const;

const fallbackCache = new Map<string, { at: number; byStyle: Map<string, ResolvedPreview> }>();

export function clearPreviewCache(owner?: string): void {
  if (!owner) {
    fallbackCache.clear();
    return;
  }
  const needle = `\0${owner}\0`;
  for (const k of fallbackCache.keys()) {
    if (k.includes(needle)) fallbackCache.delete(k);
  }
}

const statFile = (p: string): { size: number; rev: number } | null => {
  try {
    const st = statSync(p);
    return st.isFile() && st.size > 0 ? { size: st.size, rev: Math.floor(st.mtimeMs) } : null;
  } catch {
    return null;
  }
};
const statMtime = (p: string): number | null => statFile(p)?.rev ?? null;
const readJsonSync = <T>(p: string): T | null => {
  try {
    return JSON.parse(readFileSync(p, "utf8")) as T;
  } catch {
    return null;
  }
};

function probeClip(dir: string, stem: string, rank: number): ResolvedPreview | null {
  for (const [ext, type, alpha] of CLIP_FORMATS) {
    const file = path.join(dir, `${stem}.${ext}`);
    const rev = statMtime(file);
    if (rev) return { file, type, kind: "clip", ...(alpha ? { alpha: true } : {}), rev, rank };
  }
  return null;
}

function savedPreviewDir(username: string, styleId: string, ws?: string, write = false): string | null {
  if (!USER.test(username) || !ID.test(styleId)) return null;
  const targetWs = animWorkspaceFor(username, styleId, ws);
  if (targetWs) return wsDirOf(targetWs, styleId);
  const owner = isSafeWs(ws) ? (workspaceOwnerFor(username, ws) ?? username) : username;
  // A non-owner member in a shared workspace may read the owner's legacy style preview, never overwrite it globally.
  if (inFile(read(owner), styleId)) return !write || username === owner ? dirOf(owner, styleId) : null;
  if (owner !== username && inFile(read(username), styleId)) return dirOf(username, styleId);
  return null;
}

/**
 * Best-effort copies a rendered sample clip into the style's own folder so its looping preview survives
 * card redraws, edit re-runs, and trashing. Preserves an existing saved preview unless `overwrite` is true,
 * skips oversized raw renders, and never throws.
 */
export async function saveStylePreview(
  username: string,
  styleId: string,
  clipPath: string,
  alpha: boolean,
  workspaceId?: string,
  overwrite = false,
): Promise<void> {
  let tmp: string | null = null;
  try {
    const ws = workspaceId ?? workspaceScope.getStore()?.id;
    const dir = savedPreviewDir(username, styleId, ws, true);
    const info = statFile(clipPath);
    if (!dir || !info || info.size > PREVIEW_MAX_BYTES) return;
    if (!overwrite && probeClip(dir, "preview", 1)) return;
    await mkdir(dir, { recursive: true });
    const ext = alpha ? "webm" : "mp4";
    const stale = alpha ? "mp4" : "webm";
    const dest = path.join(dir, `preview.${ext}`);
    tmp = `${dest}.${randomUUID()}.tmp`;
    await copyFile(clipPath, tmp);
    await rename(tmp, dest);
    tmp = null;
    await rm(path.join(dir, `preview.${stale}`), { force: true });
    clearPreviewCache();
  } catch {
    if (tmp) await rm(tmp, { force: true }).catch(() => {});
  }
}

function consider(best: Map<string, ResolvedPreview>, styleId: string, cand: ResolvedPreview): void {
  const cur = best.get(styleId);
  if (!cur || cand.rank < cur.rank || (cand.rank === cur.rank && cand.rev > cur.rev)) {
    best.set(styleId, cand);
  }
}

/**
 * Scans standalone Animator items, Editor drawn cards, and animated filed Review videos for `owner`.
 * When `restrictWs` is set (non-owner viewing a shared workspace), only items explicitly belonging to `restrictWs` qualify.
 */
function scanFallbackPreviews(owner: string, restrictWs: string | null): Map<string, ResolvedPreview> {
  const key = `${env.dataDir}\0${owner}\0${restrictWs ?? ""}`;
  const now = Date.now();
  const cached = fallbackCache.get(key);
  if (cached && now - cached.at < PREVIEW_CACHE_TTL_MS) return cached.byStyle;

  const best = new Map<string, ResolvedPreview>();

  // Standalone Animator items for owner
  const animRoot = path.join(env.dataDir, "animator", owner);
  let animIds: string[] = [];
  try {
    animIds = readdirSync(animRoot);
  } catch {
    animIds = [];
  }
  for (const itemId of animIds) {
    if (!ID.test(itemId)) continue;
    const itemDir = path.join(animRoot, itemId);
    const meta = readJsonSync<{ styleId?: string; projectId?: string }>(path.join(itemDir, "meta.json"));
    if (!meta?.styleId || !ID.test(meta.styleId)) continue;
    if (restrictWs && meta.projectId !== restrictWs) continue;
    const clip = probeClip(itemDir, "clip", 2);
    if (clip) {
      consider(best, meta.styleId, clip);
      continue;
    }
    for (const [name, type] of [
      ["middle.png", "image/png"],
      ["preview.jpg", "image/jpeg"],
    ] as const) {
      const file = path.join(itemDir, name);
      const rev = statMtime(file);
      if (rev) {
        consider(best, meta.styleId, { file, type, kind: "image", rev, rank: 5 });
        break;
      }
    }
  }

  // Editor drawn cards and animated filed Review videos owned by owner
  const editorRoot = path.join(env.dataDir, "editor");
  let editIds: string[] = [];
  try {
    editIds = readdirSync(editorRoot);
  } catch {
    editIds = [];
  }
  for (const editId of editIds) {
    if (!ID.test(editId)) continue;
    const editDir = path.join(editorRoot, editId);
    const edit = readJsonSync<{
      createdBy?: string;
      workspaceId?: string;
      projectId?: string;
      animation?: string;
      style?: { animation?: string };
      trashedAt?: number;
    }>(path.join(editDir, "edit.json"));
    if (!edit?.createdBy || ownerOf({ createdBy: edit.createdBy, workspaceId: edit.workspaceId }) !== owner) continue;
    if (restrictWs && edit.projectId !== restrictWs) continue;

    const cardsRoot = path.join(editDir, "cards");
    let cardEntries: string[] = [];
    try {
      cardEntries = readdirSync(cardsRoot);
    } catch {
      cardEntries = [];
    }
    const cardRank = edit.trashedAt ? 3.5 : 3;
    for (const entry of cardEntries) {
      if (!entry.endsWith(".json")) continue;
      const variant = entry.slice(0, -5);
      if (!SAFE_WS.test(variant) || variant.includes("..")) continue;
      const st = readJsonSync<{ style?: string; drawn?: unknown }>(path.join(cardsRoot, entry));
      if (!st?.style || !ID.test(st.style) || !Array.isArray(st.drawn) || !st.drawn.length) continue;
      const vdir = path.join(cardsRoot, variant);
      for (const cid of st.drawn) {
        if (typeof cid !== "string" || !CARD_ID.test(cid)) continue;
        const clip = probeClip(vdir, cid, cardRank);
        if (clip) {
          consider(best, st.style, clip);
          break;
        }
        const still = path.join(vdir, `${cid}.middle.png`);
        const rev = statMtime(still);
        if (rev) consider(best, st.style, { file: still, type: "image/png", kind: "image", rev, rank: 5 });
      }
    }

    const editAnim = edit.animation || edit.style?.animation;
    if (editAnim && ID.test(editAnim)) {
      const revMap = readJsonSync<Record<string, { assetId?: string; n?: number }>>(path.join(editDir, "review.json"));
      if (revMap && typeof revMap === "object") {
        const revRank = edit.trashedAt ? 4.5 : 4;
        for (const entry of Object.values(revMap)) {
          if (!entry || typeof entry.assetId !== "string" || !ID.test(entry.assetId)) continue;
          if (typeof entry.n !== "number" || !Number.isInteger(entry.n) || entry.n < 1) continue;
          const filed = readJsonSync<{ timeline?: { sources?: Record<string, unknown> }; sources?: Record<string, unknown> }>(
            path.join(editDir, "filed", `${entry.assetId}.${entry.n}.json`),
          );
          const filedSources = filed?.timeline?.sources ?? filed?.sources;
          if (!filedSources || !Object.keys(filedSources).some((k) => k.startsWith("card-"))) continue;
          const vdir = path.join(env.dataDir, "review", entry.assetId, `v${entry.n}`);
          const proxy = path.join(vdir, "proxy.mp4");
          const source = path.join(vdir, "source");
          const proxyRev = statMtime(proxy);
          const sourceRev = proxyRev ? null : statMtime(source);
          if (proxyRev || sourceRev) {
            consider(best, editAnim, {
              file: proxyRev ? proxy : source,
              type: "video/mp4",
              kind: "clip",
              rev: (proxyRev ?? sourceRev)!,
              rank: revRank,
            });
          } else {
            const thumb = path.join(vdir, "thumb.jpg");
            const rev = statMtime(thumb);
            if (rev) consider(best, editAnim, { file: thumb, type: "image/jpeg", kind: "image", rev, rank: 5 });
          }
        }
      }
    }
  }

  if (fallbackCache.size >= PREVIEW_CACHE_MAX) fallbackCache.clear();
  fallbackCache.set(key, { at: now, byStyle: best });
  return best;
}

/**
 * Resolves the best visual preview for each animation style id:
 * 1. Saved style preview clip (`preview.webm` / `preview.mp4`)
 * 2–5. Cached fallback scan of Animator renders, drawn Editor cards, animated Review videos, and stills.
 */
function resolveStylePreviews(username: string, styleIds: string[], ws?: string): Map<string, ResolvedPreview> {
  const best = new Map<string, ResolvedPreview>();
  if (!USER.test(username) || !styleIds.length) return best;
  const missing: string[] = [];

  for (const id of styleIds) {
    if (!ID.test(id)) continue;
    const dir = savedPreviewDir(username, id, ws);
    const saved = dir ? probeClip(dir, "preview", 1) : null;
    if (saved) best.set(id, saved);
    else missing.push(id);
  }
  if (!missing.length) return best;

  const owner = (isSafeWs(ws) ? workspaceOwnerFor(username, ws) : null) ?? username;
  const restrictWs = isSafeWs(ws) && username !== owner ? ws : null;
  const fallbacks = scanFallbackPreviews(owner, restrictWs);
  for (const id of missing) {
    const hit = fallbacks.get(id);
    if (hit) best.set(id, hit);
  }
  return best;
}

function resolveStylePreview(username: string, styleId: string, ws?: string): ResolvedPreview | null {
  return resolveStylePreviews(username, [styleId], ws).get(styleId) ?? null;
}

function attachPreviews(username: string, styles: AnimationStyle[], kind: StyleKind, ws?: string): AnimationStyle[] {
  if (kind !== "animation" || !styles.length) return styles;
  const previews = resolveStylePreviews(username, styles.map((s) => s.id), ws);
  if (!previews.size) return styles;
  return styles.map((s) => {
    const p = previews.get(s.id);
    return p ? { ...s, preview: { kind: p.kind, ...(p.alpha ? { alpha: true } : {}), rev: p.rev } } : s;
  });
}

const notFound = { error: "Not found", code: "not_found" };
const json = async (req: { json: () => Promise<unknown> }): Promise<Record<string, unknown>> => {
  const b = await req.json().catch(() => null);
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
};

/** One list's routes: animation styles inside /api/editor at /animation-styles (routes.ts), carousel styles inside /api/designs at /styles (designs.ts), each before /:id. */
function stylesApp(kind: StyleKind) {
  const app = new Hono<{ Variables: AuthVars }>();
  const tool = kind === "carousel" ? "design" : "editor";
  const ofKind = (username: string, id: string, ws?: string) => stylesOf(username, kind, ws).find((s) => s.id === id) ?? null;
  const unsaid = briefNotTyped(kind);
  const forbidden = { error: "Viewers and reviewers cannot edit styles in this workspace", code: "forbidden" };

  const canWrite = (user: AuthVars["user"], ws: string | undefined): boolean => {
    const wsPerms = ws ? workspacePermissionsOf(user.username, ws) : undefined;
    return mayChange(user, tool, wsPerms);
  };

  app.get("/", async (c) => {
    const user = c.get("user");
    const ws = await currentWorkspaceId(user);
    if (ws) return c.json({ styles: attachPreviews(user.username, stylesOf(user.username, kind, ws), kind, ws) } satisfies AnimationStylesView);
    const keep = kind === "carousel" ? await inCurrentWorkspace(user) : null;
    const list = stylesOf(user.username, kind).filter((s) => !keep || keep(s.projectId));
    return c.json({ styles: attachPreviews(user.username, list, kind) } satisfies AnimationStylesView);
  });

  // the brief is the person's own words, also when the assistant saves it (own-words.ts)
  app.post("/", async (c) => {
    const user = c.get("user");
    const ws = await currentWorkspaceId(user);
    if (!canWrite(user, ws)) return c.json(forbidden, 403);
    const b = await json(c.req);
    if (notTyped(c, b, ["brief"])) return c.json({ error: unsaid, code: "not_typed" }, 409);
    const made = createAnimation(user.username, b, kind, ws, ws);
    return typeof made === "string" ? c.json({ error: made, code: "invalid" }, 400) : c.json(made);
  });

  // `addBrief` adds a line under the brief the style has (one it already holds is not added twice): what the person
  // wrote before stays, as with an editing style's notes
  app.put("/:id", async (c) => {
    const user = c.get("user");
    const ws = await currentWorkspaceId(user);
    if (!canWrite(user, ws)) return c.json(forbidden, 403);
    const b = await json(c.req);
    if (notTyped(c, b, ["brief", "addBrief"])) return c.json({ error: unsaid, code: "not_typed" }, 409);
    if (typeof b.addBrief === "string" && b.addBrief.trim()) {
      const had = ofKind(user.username, c.req.param("id"), ws)?.brief ?? "";
      const add = b.addBrief.trim();
      b.brief = had.toLowerCase().includes(add.toLowerCase()) ? had : [had, add].filter(Boolean).join("\n");
    }
    const changed = updateAnimation(user.username, c.req.param("id"), b, kind, ws);
    if (!changed) return c.json(notFound, 404);
    return typeof changed === "string" ? c.json({ error: changed, code: "invalid" }, 400) : c.json(changed);
  });

  app.delete("/:id", async (c) => {
    const user = c.get("user");
    const ws = await currentWorkspaceId(user);
    if (!canWrite(user, ws)) return c.json(forbidden, 403);
    return (await deleteAnimation(user.username, c.req.param("id"), kind, ws)) ? c.json({ ok: true }) : c.json(notFound, 404);
  });

  /**
   * Pictures the person adds: each `file` of the form becomes an inspiration. A carousel style also takes `made`: the
   * Designer's frame the person liked, drawn as they see it, goes into its Made & liked (an animation style's come only
   * from 👍 on a card, cards/routes.ts). Whatever else the form says is not read.
   */
  app.post("/:id/pictures", async (c) => {
    const u = c.get("user");
    const user = u.username;
    const ws = await currentWorkspaceId(u);
    if (!canWrite(u, ws)) return c.json(forbidden, 403);
    const id = c.req.param("id");
    if (!ofKind(user, id, ws) || !ID.test(id)) return c.json(notFound, 404);
    const form = await c.req.parseBody({ all: true }).catch(() => ({}) as Record<string, unknown>);
    const as = kind === "carousel" && form.made === "1" ? "made" : "inspiration";
    const files = [form.file].flat().filter((f): f is File => f instanceof File);
    if (!files.length) return c.json({ error: "Send the picture as file", code: "invalid" }, 400);
    const inWs = isSafeWs(ws) && !!inFile(readWorkspaceAnim(ws), id);
    let style: AnimationStyle | null = null;
    for (const f of files) {
      if (f.size > UPLOAD_MAX) return c.json({ error: "A picture is at most 20 MB", code: "invalid" }, 400);
      const dir = inWs ? wsDirOf(ws!, id) : dirOf(user, id);
      const tmp = path.join(dir, `${randomUUID()}.upload`);
      await mkdir(dir, { recursive: true });
      await writeFile(tmp, Buffer.from(await f.arrayBuffer()));
      const added = await addPicture(user, id, tmp, as, undefined, undefined, ws).finally(() => rm(tmp, { force: true }));
      if (!added) return c.json(notFound, 404);
      if (typeof added === "string") return c.json({ error: added, code: "invalid" }, 400);
      style = added;
    }
    return c.json(style);
  });

  /**
   * The newest `newest` pictures the person sent in the chat a reply is being written in become inspirations. The
   * assistant's own call only: the pictures are found by that reply's token, never by an id or a path the caller names.
   * One the style already has from that chat is passed over, so asking twice adds nothing twice; a picture the app can't
   * read is passed over too. `added` is how many went in, `full` that the style holds all it keeps.
   */
  app.post("/:id/pictures/chat", async (c) => {
    const u = c.get("user");
    const user = u.username;
    const ws = await currentWorkspaceId(u);
    if (!canWrite(u, ws)) return c.json(forbidden, 403);
    const id = c.req.param("id");
    if (!ofKind(user, id, ws) || !ID.test(id)) return c.json(notFound, 404);
    const auth = c.req.header("authorization");
    const sent = /^Bearer ctj_/.test(auth ?? "") ? picturesInChat(user, jobTurn(auth) ?? "") : null;
    if (!sent) return c.json({ error: `Pictures come from the app's own chat. Outside it the user adds them on the style's sheet (${KIND[kind].place}).`, code: "invalid" }, 400);
    const n = Number((await json(c.req)).newest);
    if (!Number.isInteger(n) || n < 1) return c.json({ error: "Give newest: how many of the newest pictures the user sent in this chat to add", code: "invalid" }, 400);
    let added = 0;
    let full = false;
    for (const p of sent.slice(-n)) {
      const had = ofKind(user, id, ws)?.pictures.length ?? 0;
      const now = await addPicture(user, id, p.file, "inspiration", p.id, undefined, ws);
      if (!now) return c.json(notFound, 404);
      if (now === FULL) {
        full = true;
        break;
      }
      if (typeof now !== "string" && now.pictures.length > had) added++;
    }
    return c.json({ style: ofKind(user, id, ws), added, ...(sent.length ? {} : { none: true }), ...(full ? { full: true } : {}) });
  });

  /**
   * A reference video as inspirations: `count` stills (VIDEO_STILLS when absent) spread over a library video the person
   * may read, each taken once (a still the style has from that moment is passed over). Blur Faces is kept as the
   * Designer keeps it (designs.ts videoFrame). Stills a computer makes are not here yet: 202 with `waiting`, and the
   * same request later adds them.
   */
  app.post("/:id/pictures/video", async (c) => {
    const u = c.get("user");
    const user = u.username;
    const ws = await currentWorkspaceId(u);
    if (!canWrite(u, ws)) return c.json(forbidden, 403);
    const id = c.req.param("id");
    if (!ofKind(user, id, ws) || !ID.test(id)) return c.json(notFound, 404);
    const b = await json(c.req);
    if (typeof b.clip !== "string" || !b.clip) return c.json({ error: "Give clip: the library video's version id", code: "invalid" }, 400);
    const clipLib = libraryDb()
      .prepare("SELECT a.library_id FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL")
      .get(b.clip) as { library_id: string } | undefined;
    if (!sourcesWorkspace(user, [b.clip]) && !(clipLib && canReferenceLibraryFromWorkspace(user, clipLib.library_id, ws))) {
      return c.json(notFound, 404);
    }
    const row = libraryDb().prepare("SELECT probe FROM asset_versions WHERE id = ?").get(b.clip) as { probe: string | null } | undefined;
    const dur = row?.probe ? Number((JSON.parse(row.probe) as { duration?: number }).duration) || 0 : 0;
    if (!dur) return c.json({ error: "That video is not ready yet", code: "conflict" }, 409);
    const count = Math.max(1, Math.min(MAX_INSPIRATIONS, Math.round(Number(b.count) || VIDEO_STILLS)));
    const { videoFrame, DesignError } = await import("../designs");
    const inWs = isSafeWs(ws) && !!inFile(readWorkspaceAnim(ws), id);
    let added = 0;
    for (let k = 0; k < count; k++) {
      const ms = Math.round(((k + 0.5) / count) * dur * 1000);
      const had = ofKind(user, id, ws)?.pictures.length ?? 0;
      let frame: Buffer;
      try {
        frame = (await videoFrame(user, b.clip, ms / 1000)).frame;
      } catch (e) {
        if (!(e instanceof DesignError)) throw e;
        if (e.more?.code === "waiting") return c.json({ style: ofKind(user, id, ws), added, waiting: e.message }, 202);
        return c.json({ error: e.message, code: e.status === 404 ? "not_found" : "invalid" }, e.status === 404 ? 404 : e.status === 409 ? 409 : 400);
      }
      const dir = inWs ? wsDirOf(ws!, id) : dirOf(user, id);
      const tmp = path.join(dir, `${randomUUID()}.upload`);
      await mkdir(dir, { recursive: true });
      await writeFile(tmp, frame);
      const now = await addPicture(user, id, tmp, "inspiration", undefined, `${b.clip}@${ms}`, ws).finally(() => rm(tmp, { force: true }));
      if (!now) return c.json(notFound, 404);
      if (now === FULL) return c.json({ style: ofKind(user, id, ws), added, full: true });
      if (typeof now === "string") return c.json({ error: now, code: "invalid" }, 400);
      if (now.pictures.length > had) added++;
    }
    return c.json({ style: ofKind(user, id, ws), added });
  });

  app.post("/:id/restore", async (c) => {
    const user = c.get("user");
    const ws = await currentWorkspaceId(user);
    if (!canWrite(user, ws)) return c.json(forbidden, 403);
    const at = Number((await json(c.req)).at);
    const s = Number.isFinite(at) ? restoreBrief(user.username, c.req.param("id"), at, kind, ws) : null;
    return s ? c.json(s) : c.json(notFound, 404);
  });

  app.get("/:id/preview", async (c) => {
    if (kind !== "animation") return c.json(notFound, 404);
    const user = c.get("user");
    const ws = await currentWorkspaceId(user);
    const id = c.req.param("id");
    if (!ofKind(user.username, id, ws)) return c.json(notFound, 404);
    const found = resolveStylePreview(user.username, id, ws);
    if (!found) return c.json(notFound, 404);
    return sendFile(c, found.file, found.type, undefined, "private, max-age=3600");
  });

  app.get("/:id/pictures/:pid", async (c) => {
    const user = c.get("user");
    const ws = await currentWorkspaceId(user);
    const file = ofKind(user.username, c.req.param("id"), ws) && pictureFile(user.username, c.req.param("id"), c.req.param("pid"), ws);
    const bytes = file && (await readFile(file).catch(() => null));
    if (!bytes) return c.json(notFound, 404);
    // a picture never changes under its id
    return new Response(bytes, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=31536000, immutable" } });
  });

  app.delete("/:id/pictures/:pid", async (c) => {
    const user = c.get("user");
    const ws = await currentWorkspaceId(user);
    if (!canWrite(user, ws)) return c.json(forbidden, 403);
    const style = ofKind(user.username, c.req.param("id"), ws) && (await removePicture(user.username, c.req.param("id"), c.req.param("pid"), ws));
    return style ? c.json(style) : c.json(notFound, 404);
  });

  return app;
}

export const animationApp = stylesApp("animation");
export const carouselApp = stylesApp("carousel");
