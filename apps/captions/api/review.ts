import { Hono, type Context } from "hono";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { jobTurn, type AuthVars } from "./auth";
import type { Expired } from "./retention";
import { sendFile, servedType } from "./lib/send-file";
import { copyIsFresh, playCopy, pushPlayCopy, sweepPlayCopies, wantCopies } from "./lib/play-copies";
import { uploadRelayView } from "./lib/storage";
import { pluginUploadRelays, type UploadRelay } from "./lib/plugin";

import { ffmpegCommand } from "./ffmpeg-runtime";
import {
  assembleParts,
  MAX_UPLOAD_BYTES,
  PART_SIZE,
  freeBytes,
  readUploadState,
  shortOfReserve,
  receivedParts,
  receivePart,
  sha256File,
  startUpload,
  writeBody,
  type UploadState,
} from "./lib/uploads";
import { env } from "./lib/env";
import { clipReadyToEdit, createProjectFromFile, linkOrCopy } from "./projects";
import { findUser, mayUse, USERNAME_RE, type SessionUser } from "./users";
import { currentWorkspaceId, inCurrentWorkspace } from "./lib/workspace-scope";
import { inProjectOf } from "./lib/project-of";
import { canMove, type Moves } from "./lib/transition";
import { addToFinals, belowHd, finalsItemName, libraryOf as libraryFor } from "./library/finals";
import { addRole, ensureLibrary, homeOf, servedByPlugin } from "./library/access";
import { blursFaces } from "./library/db";
import { mayLeave, workspaceLibrary } from "./library/upload-gate";
import { blobs, libraryDb, serverBucket, serverStore } from "./library/db";
import { enqueueJob } from "./library/jobs";
import { ebmlDocType, probe as probeSummary } from "./library/media/probe";
import { indexAsset } from "./library/query";
import { deleteAssets } from "./library/trash";
import { emitEvent } from "./lib/events";
import { announceSoon } from "./lib/announce-soon";
import { announce } from "./lib/sync";
import type { Started } from "./work/tasks";
import type { FrameInput, REVIEW_FRAME, Stroke } from "./work/tasks/review";
import { importTimeline, MAX_TIMELINE_BYTES, TimelineError, timelineSources, type TimelineView } from "../contracts/timeline-import";
import { payloadError } from "../contracts/review-payload";
import type { Critique } from "../contracts/edit-plan";
import { writeJsonAtomic as writeJson } from "./lib/write-json";

export { sendFile };

/**
 * Review — Frame.io-style video review. Upload a video (and new versions
 * of it), share one link, and reviewers leave comments on a timecode or a
 * range, with drawings on the frame, replies and an approval.
 *
 * Owner routes live under /assets/:id (login). The same read/comment
 * routes are mounted again under /s/:token for a video's share link and
 * under /p/:token/a/:id for a project's share link (any video filed in it).
 *
 * $DATA_DIR/review/
 *   <id>/meta.json       asset, versions, share + approval
 *   <id>/comments.json   every comment on every version
 *   <id>/v<n>/source     the upload as-is
 *   <id>/v<n>/proxy.mp4  H.264 copy when browsers can't play the source
 *   <id>/v<n>/thumb.jpg
 *   <id>/v<n>/refs/<ref>  a reference attached to a comment, with <ref>.json
 *                         and <ref>.jpg (what an AI reads of it)
 *   uploads/<uploadId>/  chunked upload parts (resumable; swept after UPLOAD_DAYS)
 *   links/<token>        share token -> asset id, or "project:<id>" for a project link
 *   projects.json        every user's projects (folders); a video points at one with projectId
 *   trash/<id>/          a deleted video, as it was, for TRASH_DAYS
 *   notifications/<user>.json  that user's inbox, newest first
 */

export const reviewApp = new Hono<{ Variables: AuthVars }>();

const ROOT = path.join(env.dataDir, "review");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const assetDir = (id: string) => path.join(ROOT, id);
const metaPath = (id: string) => path.join(assetDir(id), "meta.json");
const commentsPath = (id: string) => path.join(assetDir(id), "comments.json");
const versionDir = (id: string, n: number) => path.join(assetDir(id), `v${n}`);
export const sourcePath = (id: string, n: number) => path.join(versionDir(id, n), "source");
const proxyPath = (id: string, n: number) => path.join(versionDir(id, n), "proxy.mp4");
const thumbPath = (id: string, n: number) => path.join(versionDir(id, n), "thumb.jpg");
const refsDir = (id: string, n: number) => path.join(versionDir(id, n), "refs");
/** A screen recording's pointer log from the Mac app (apps/mac Recorder.swift) and the look picked in Review's
 *  Zoom & pointer editor (src/lib/screen-recording.ts): `screen-events.json`, `screen-look.json`. */
const screenPath = (id: string, n: number, part: "events" | "look") => path.join(versionDir(id, n), `screen-${part}.json`);
const MAX_SCREEN_BYTES = { events: 32 * 1024 * 1024, look: 256 * 1024 };
export const uploadDir = (uid: string) => path.join(ROOT, "uploads", uid);
const linkPath = (token: string) => path.join(ROOT, "links", token);
const projectsPath = path.join(ROOT, "projects.json");
const trashDir = (id: string) => path.join(ROOT, "trash", id);
const inboxPath = (user: string) => path.join(ROOT, "notifications", `${user}.json`);
const PROJECT_LINK = "project:";
const TRASH_DAYS = 30;
const UPLOAD_DAYS = 7;

export const APPROVALS = ["none", "in_progress", "needs_review", "changes", "rejected", "approved"] as const;
type Approval = (typeof APPROVALS)[number];
/** The approval moves: filing → needs_review, a new round → in_progress, a failed or cancelled job → needs_review again. */
export const APPROVAL_MOVES: Moves<Approval> = {
  none: ["needs_review", "changes", "rejected", "approved"],
  in_progress: ["needs_review", "changes", "rejected", "approved", "none"],
  needs_review: ["in_progress", "changes", "rejected", "approved", "none"],
  changes: ["needs_review", "rejected", "approved", "none"],
  rejected: ["needs_review", "in_progress", "changes", "approved", "none"],
  approved: ["needs_review", "changes", "rejected", "none"],
};
/** What a reviewer on the share link may set. */
const REVIEWER_APPROVALS: Approval[] = ["changes", "approved"];

interface Version {
  n: number;
  /** Its Media Library version (toLibrary): stable while `n` changes with order, stack and unstack. */
  versionId?: string;
  name: string;
  mime: string;
  bytes: number;
  duration: number;
  fps: number;
  width: number;
  height: number;
  status: "processing" | "ready" | "error";
  progress: number;
  error?: string;
  /** A relay upload whose file is not in yet: the relay and its video, so a restart copies the file again. */
  relay?: { id: string; vid: string; bytes: number };
  proxy?: boolean;
  captions?: CaptionsLink;
  /** Captions are burned into this file (it skipped Caption Studio). */
  captioned?: boolean;
  /** The version in this stack it was made from: the same cut without captions. */
  madeFrom?: number;
  /** A screen recording with its pointer log (screen-events.json): Review's Zoom & pointer editor opens on it. */
  screen?: boolean;
  /** The timeline file from the editing app, kept as sent (v<n>/timeline); shows under the player. */
  timelineFile?: string;
  /** The AI Editor draft it previews, filed by a plug-in: managers see it; the draft's files come from the editor. `fails`: as `draft`'s. */
  edit?: { project: string; draft: string; fails?: Critique["fails"] };
  /** The app's own AI Editor draft it was rendered from (api/editor): its timeline's hand edits can be cut into the next version. `fails`: the shots the look before Review found still don't hold up. */
  draft?: { edit: string; name: string; by?: string; fails?: Critique["fails"] };
  /** A link back to whatever made this version (a plug-in sets it: its edit, say). Managers see it, as a link. */
  source?: VersionSource;
  /** The same file on the computer that made it (an absolute path there, set by whoever files it): managers only, never
   *  on a link. The Mac app shows it in Finder when it is on that Mac (apps/mac Reveal.swift), else Review downloads. */
  local?: string;
  /** Its sound in parts (v<n>/stems/, see attachStems): the player's voice controls. */
  stems?: StemSet;
  /** Its cut plays footage nobody has blurred yet, faces as filmed (whoever files it sets it: an editor, a plug-in). Only its
   *  owner may approve it, as filmed; in a workspace a plug-in serves, no share link or download is turned on for it. */
  notBlurred?: boolean;
  /** Its filer blurred every face in it (an editor that blurs): under Blur faces only such a version is shared or shown. */
  blurred?: true;
  /** Nothing in it is left to blur, and some of it plays as filmed (a file kept as filmed), as the server worked out (an
   *  AI Editor cut, editor/preview.ts editLeaves; a plug-in's editor that checked the same): under Blur faces a signed-in
   *  teammate who may see the edit sees it (viewer); a share link, a download link or a public page never (only `blurred`). */
  asFilmed?: true;
  /** Its owner approved it with the faces as filmed. */
  approvedAsFilmed?: { by: string; at: number };
  /** What approving it starts, in a word ("B-roll", "cards"): an edit in passes sets it on each pass's cut but the last. */
  next?: string;
  /** When its video files were deleted to save space (a later version went on
   *  to Caption Studio); its comments and thumbnail stay. */
  removed?: number;
  createdAt: number;
}

type Share = { token: string; enabled: boolean; download: boolean };

/** The newest version (the one an approval is about) shows faces nobody has blurred, and its owner has not approved them as filmed. */
const waitsOnBlur = (m: Meta) => {
  const top = m.versions.at(-1);
  return !!top?.notBlurred && !top.approvedAsFilmed;
};
/** A version with its files plays faces nobody has blurred: a share link shows every version. */
/** Under Blur faces: a version with its files was not filed as blurred (one from before the switch, or not declared). */
const showsUnblurred = (m: Meta) => m.versions.some((v) => !v.blurred && !v.removed);
/**
 * No share link or download goes on for this video: under Blur faces, a version not filed as blurred; where a plug-in
 * serves the workspace (its own footage store, before Blur faces is on there), a version filed as not blurred.
 */
const keepsLinksOff = async (m: Meta, owner: string, workspace?: string) =>
  (showsUnblurred(m) && (await blurFacesIn(owner, workspace))) || (m.versions.some((v) => v.notBlurred && !v.removed) && (await servedByPlugin(owner, workspace)));
const NOT_BLURRED_SHARE = "Blur the faces first: this cut uses clips that aren't blurred yet";
/** Blur faces is on for the workspace a cut is filed in (contracts LibrarySettings.blurFaces). */
const blurFacesIn = async (owner: string, workspace?: string) => {
  const lib = await workspaceLibrary(owner, workspace);
  return !!lib && blursFaces(lib);
};
/** Under Blur faces Review keeps only a cut its filer blurred (an editor that blurs its render): upload-gate.ts mayLeave. */
const takesCut = async (owner: string, workspace: string | undefined, blurred: boolean, asFilmed = false) => mayLeave(await workspaceLibrary(owner, workspace), { blurred, asFilmed });
const AS_FILMED_ASK = "The faces in this cut aren't blurred. Approve it as filmed?";
const AS_FILMED_OWNER = "Only the owner can approve a cut whose faces aren't blurred";
const NOT_NEWEST = "A newer version is in Review: open it there";

/** A version's link back to what made it: a plug-in's own page (href), shown to managers. */
export type VersionSource = { kind: string; id: string; label: string; href: string };

/** An AI Editor preview's sound in parts (its voice groups, the enhancers they were made with, the voice picked). */
/** A stem's file name: the cut's other sound, or one voice group (8 hex) as recorded or through an enhancer. */
export const STEM_FILE = /^(rest|[0-9a-f]{8}\.[a-z][a-z0-9]{1,20})\.m4a$/;
export type StemSet = { groups: { key: string; label: string; mix: number }[]; fx: string[]; voice: string; duration: number };

interface Meta {
  id: string;
  name: string;
  owner: string;
  /** The project (folder) it's filed in; absent = top level. */
  projectId?: string;
  /** The workspace it was made in (absent: from before workspaces); a filed video is in its folder's (inWorkspace). */
  workspace?: string;
  versions: Version[];
  share?: Share;
  /** `of`: the createdAt of the version it was given on (the newest then); older approvals go by `at` */
  approval: { status: Approval; by?: string; at?: number; of?: number };
  /** In the trash since. */
  deletedAt?: number;
  /** Marked Finished or In progress by hand (Review's tabs), until a newer version comes in. */
  done?: { finished: boolean; at: number };
  /** Owner last looked; later comments from others count as new. */
  seenAt?: number;
  /** The newest ready version the owner has opened: a Needs review video they have looked at no longer waits on them. */
  looked?: number;
  createdAt: number;
  updatedAt: number;
}


interface Comment {
  id: string;
  version: number;
  parentId?: string;
  /** Seconds. Absent = a general comment (and on every reply). */
  t?: number;
  tEnd?: number;
  text: string;
  author: string;
  /** Logged-in author. */
  user?: string;
  /** Guest author's browser secret; never sent back out. */
  guestKey?: string;
  drawing?: Stroke[];
  /** Images and videos attached to show what's meant. */
  refs?: Ref[];
  /** Plug-in data (plug-in id → JSON), see contracts/review-payload.ts. */
  plugins?: Record<string, unknown>;
  /** A timeline item it is about (a version with a timeline: an AI Editor draft's shot, say). */
  anchor?: Anchor;
  /** Every clip it is about when it is about several (the first is `anchor`). */
  anchors?: Anchor[];
  resolved?: boolean;
  createdAt: number;
  editedAt?: number;
}


/** A reference on a comment: the file as uploaded, `kind` video for anything
 *  that moves (a GIF too). Lives in its version's folder, so it moves with it. */
type Ref = { id: string; name: string; mime: string; bytes: number; kind: "image" | "video" };
const REFS_PER_VERSION = 100;

/** `direct`: the upload's object in the server's bucket (the upload relay's "direct" kind), finished by complete. */
export type UploadInit = UploadState & { assetId?: string; projectId?: string; workspace?: string; direct?: { key: string; uploadId: string }; relay?: { id: string; vid: string } };

interface Project {
  id: string;
  name: string;
  owner: string;
  /** The workspace it was made in (absent: from before workspaces). */
  workspace?: string;
  share?: Share;
  createdAt: number;
}
/** The Caption Studio clip that works on this version's file. */
type CaptionsLink = { projectId: string; clipId: string };

// ---------- storage ----------

const locks = new Map<string, Promise<unknown>>();

/** Serialize every read-modify-write of one asset. */
function withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const next = (locks.get(id) ?? Promise.resolve()).then(fn, fn);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  locks.set(id, settled);
  void settled.then(() => {
    if (locks.get(id) === settled) locks.delete(id);
  });
  return next;
}


export async function readMeta(id: string): Promise<Meta | null> {
  if (!UUID.test(id)) return null;
  try {
    return JSON.parse(await readFile(metaPath(id), "utf-8")) as Meta;
  } catch {
    return null;
  }
}

export async function readComments(id: string): Promise<Comment[]> {
  try {
    return JSON.parse(await readFile(commentsPath(id), "utf-8")) as Comment[];
  } catch {
    return [];
  }
}

/** Mutate meta under the lock; `null` when the asset is gone. */
function updateMeta(id: string, fn: (m: Meta) => void): Promise<Meta | null> {
  return withLock(id, async () => {
    const meta = await readMeta(id);
    if (!meta) return null;
    fn(meta);
    meta.updatedAt = Date.now();
    await writeJson(metaPath(id), meta);
    return meta;
  });
}

function updateComments<T>(id: string, fn: (list: Comment[]) => T): Promise<T> {
  return withLock(id, async () => {
    const list = await readComments(id);
    const out = fn(list);
    if (existsSync(assetDir(id))) await writeJson(commentsPath(id), list);
    return out;
  });
}

/** The Review video (and its project) whose version a Caption Studio project captions. */
export async function reviewOrigin(captionsProjectId: string) {
  for (const m of await allMetas()) {
    const version = m.versions.find((x) => x.captions?.projectId === captionsProjectId);
    if (version) {
      const project = m.projectId ? (await readProjects()).find((p) => p.id === m.projectId) : undefined;
      return { meta: m, version, project: project && { id: project.id, name: project.name } };
    }
  }
  return null;
}

/** Where a Caption Studio project came from (its owner or an admin): the Review version it captions. */
reviewApp.get("/origin/:projectId", async (c) => {
  const user = c.get("user");
  const o = await reviewOrigin(c.req.param("projectId"));
  if (!o || (o.meta.owner !== user.username && user.role !== "admin")) return c.json({});
  return c.json({ review: { asset: o.meta.id, n: o.version.n, name: o.meta.name } });
});

async function allMetas(): Promise<Meta[]> {
  const ids = (await readdir(ROOT).catch(() => [] as string[])).filter((d) => UUID.test(d));
  return (await Promise.all(ids.map(readMeta))).filter((m): m is Meta => !!m);
}

async function readProjects(): Promise<Project[]> {
  try {
    return JSON.parse(await readFile(projectsPath, "utf-8")) as Project[];
  } catch {
    return [];
  }
}

function updateProjects<T>(fn: (list: Project[]) => T): Promise<T> {
  return withLock("projects", async () => {
    const list = await readProjects();
    const out = fn(list);
    await writeJson(projectsPath, list);
    return out;
  });
}

const ownsProject = async (owner: string, pid: unknown) =>
  typeof pid === "string" && (await readProjects()).some((p) => p.id === pid && p.owner === owner);

/** The workspace a video is in, read now (videoWorkspace). */
const workspaceOfVideo = async (m: Meta) => videoWorkspace(m, new Map((await readProjects()).map((p) => [p.id, p.workspace])));
/** A video filed in a folder is in the folder's workspace, and stays in it when taken out again. */
const folderWorkspace = async (pid: string | undefined) => (pid ? (await readProjects()).find((p) => p.id === pid)?.workspace : undefined);
const setWorkspace = (m: Meta, ws: string | undefined) => (ws ? (m.workspace = ws) : delete m.workspace);
/** The workspace a video is in: its folder's when it is filed in one (`folders`: each folder's workspace by id). */
const videoWorkspace = (m: Pick<Meta, "projectId" | "workspace">, folders: Map<string, string | undefined>) =>
  m.projectId && folders.has(m.projectId) ? folders.get(m.projectId) : m.workspace;

/**
 * Which of the person's videos and folders are in the workspace this request works in: a video filed in a folder is in
 * the folder's, so a folder never shows without its videos. A view filter: a video opened by its id still opens.
 */
async function inWorkspace(username: string) {
  const keep = await inCurrentWorkspace({ username } as SessionUser);
  const folders = new Map((await readProjects()).map((p) => [p.id, p.workspace]));
  return {
    video: (m: Meta) => !keep || keep(videoWorkspace(m, folders)),
    folder: (p: Project) => !keep || keep(p.workspace),
  };
}

// ---------- media processing ----------

interface Probe {
  duration: number;
  fps: number;
  width: number;
  height: number;
  format: string;
  vcodec: string;
  pixFmt: string;
  acodec: string;
}

async function probe(file: string): Promise<Probe | null> {
  const parsed = await new Promise<Probe | null>((resolve) => {
    const p = spawn("ffprobe", [
      "-v", "error",
      "-show_entries",
      "format=duration,format_name:stream=codec_type,codec_name,pix_fmt,width,height,avg_frame_rate,r_frame_rate",
      "-of", "json",
      file,
    ]);
    let out = "";
    const kill = setTimeout(() => p.kill("SIGKILL"), 30_000);
    p.stdout.on("data", (d) => (out += d.toString()));
    p.on("error", () => {
      clearTimeout(kill);
      resolve(null);
    });
    p.on("close", () => {
      clearTimeout(kill);
      try {
        resolve(parseProbe(JSON.parse(out)));
      } catch {
        resolve(null);
      }
    });
  });
  if (parsed?.format === "matroska,webm") {
    const doc = await ebmlDocType(file);
    if (doc) parsed.format = doc;
  }
  return parsed;
}

const rate = (r: unknown) => {
  const [a, b] = String(r ?? "").split("/").map(Number);
  const fps = b ? a / b : a;
  return Number.isFinite(fps) && fps >= 1 && fps <= 240 ? Math.round(fps * 1000) / 1000 : 0;
};

export function parseProbe(json: {
  format?: { duration?: string; format_name?: string };
  streams?: Record<string, unknown>[];
}): Probe {
  const v = json.streams?.find((s) => s.codec_type === "video");
  const a = json.streams?.find((s) => s.codec_type === "audio");
  return {
    duration: Number(json.format?.duration) || 0,
    fps: v ? rate(v.avg_frame_rate) || rate(v.r_frame_rate) : 0,
    width: Number(v?.width) || 0,
    height: Number(v?.height) || 0,
    format: json.format?.format_name ?? "",
    vcodec: String(v?.codec_name ?? ""),
    pixFmt: String(v?.pix_fmt ?? ""),
    acodec: String(a?.codec_name ?? ""),
  };
}

/** Plays in every current browser without a proxy. */
export function browserPlayable(p: Probe): boolean {
  const audioOk = !p.acodec || ["aac", "mp3", "opus", "vorbis"].includes(p.acodec);
  const pixOk = !p.vcodec || ["yuv420p", "yuvj420p"].includes(p.pixFmt);
  // never AV1: Safari and the Mac and iPhone apps play it only on a chip that decodes it (M3, A17 Pro and later), so
  // on any other the clip stood as Media Offline with no proxy ever made
  const mp4 = p.format.includes("mp4") && ["h264", ""].includes(p.vcodec);
  // WebM holds Opus or Vorbis alone: with any other sound it is a Matroska file (ffprobe names both "matroska,webm"),
  // which Safari and the Mac and iPhone apps don't play
  const webm = p.format.includes("webm") && ["vp8", "vp9"].includes(p.vcodec) && ["", "opus", "vorbis"].includes(p.acodec);
  return audioOk && pixOk && (mp4 || webm);
}

const children = new Map<string, ChildProcess>();

function ffmpeg(key: string, args: string[], duration = 0, onProgress?: (f: number) => void) {
  return new Promise<void>((resolve, reject) => {
    const p = spawn(ffmpegCommand(), ["-hide_banner", "-loglevel", "error", "-y", ...args]);
    children.set(key, p);
    let err = "";
    p.stderr.on("data", (d) => (err = (err + d.toString()).slice(-4000)));
    p.stdout.on("data", (d) => {
      const m = /out_time_us=(\d+)/.exec(d.toString());
      if (m && duration && onProgress) onProgress(Math.min(1, Number(m[1]) / 1e6 / duration));
    });
    p.on("error", (e) => {
      children.delete(key);
      reject(e);
    });
    p.on("close", (code) => {
      children.delete(key);
      if (code === 0) resolve();
      else reject(new Error(err.trim() || `ffmpeg exited ${code}`));
    });
  });
}

function setVersion(id: string, n: number, patch: Partial<Version>) {
  return updateMeta(id, (m) => {
    const v = m.versions.find((x) => x.n === n);
    if (v) Object.assign(v, patch);
  });
}

/** A processing job's save: its owner's open Review screens follow it (live, at most about once a second). */
async function jobVersion(id: string, n: number, patch: Partial<Version>) {
  const m = await setVersion(id, n, patch);
  announceSoon(m?.owner, "review");
  return m;
}

/** Serving (local-first decision 5): an uploaded review file is read, given its thumbnail and made playable in a browser
 *  here, on the server that plays it, whatever Settings → Server's video work says. Its frames are computer tasks. */
async function processVersion(id: string, n: number): Promise<void> {
  const key = `${id}/${n}`;
  const src = sourcePath(id, n);
  // a Stop saved the version as stopped: this run writes nothing more of it
  const halt = () => {
    if (stopped.has(key)) throw new Error(STOPPED);
  };
  try {
    halt();
    const info = await probe(src);
    halt();
    if (!info || (!info.vcodec && !info.acodec)) throw new Error("Could not read this file as a video");
    await jobVersion(id, n, {
      duration: info.duration,
      fps: info.fps,
      width: info.width,
      height: info.height,
      progress: 0.1,
    });
    // a thumbnail given with the file (an AI Editor preview rendered on a computer) is kept
    if (info.vcodec && !existsSync(thumbPath(id, n))) {
      await ffmpeg(key, [
        "-ss", String(Math.min(1, info.duration / 2)),
        "-i", src,
        "-frames:v", "1",
        "-vf", "scale='min(640,iw)':-2",
        "-q:v", "4",
        thumbPath(id, n),
      ]).catch(() => {});
    }
    halt();
    if (!browserPlayable(info)) {
      let last = 0;
      // ponytail: one transcode at a time on the web server; move to a worker if uploads queue up
      await ffmpeg(
        key,
        [
          "-i", src,
          "-map", "0:v:0?", "-map", "0:a:0?",
          "-c:v", "libx264", "-preset", "veryfast", "-crf", "21",
          "-vf", "scale='if(gt(iw,ih),min(1920,iw),-2)':'if(gt(iw,ih),-2,min(1920,ih))',format=yuv420p",
          "-c:a", "aac", "-b:a", "192k",
          "-movflags", "+faststart",
          "-progress", "pipe:1", "-nostats",
          proxyPath(id, n),
        ],
        info.duration,
        (f) => {
          if (Date.now() - last < 1500 || stopped.has(key)) return;
          last = Date.now();
          // a progress save that fails says nothing: the job's end reports
          void jobVersion(id, n, { progress: 0.1 + f * 0.9 }).catch(() => {});
        },
      );
    }
    halt();
    await jobVersion(id, n, {
      status: "ready",
      progress: 1,
      proxy: existsSync(proxyPath(id, n)),
      error: undefined,
    });
    void pushCopy(id, n).catch((e) => console.error(`[review] playback copy ${id}/${n}:`, e));
  } catch (e) {
    await rm(proxyPath(id, n), { force: true }).catch(() => {});
    if (!stopped.has(key)) {
      await jobVersion(id, n, {
        status: "error",
        error: e instanceof Error ? e.message.slice(0, 400) : String(e),
      });
    }
  }
  stopped.delete(key);
  await syncLibrary(id);
}

/** What a stopped version says (POST /:id/stop): its processing ended by the person; the uploaded file stays. */
const STOPPED = "Stopped";
/** Versions stopped while queued or running (`id/n`): their run ends without writing. */
const stopped = new Set<string>();

/** Stops the video's versions being processed: a queued one is skipped, a running one's ffmpeg killed. */
async function stopProcessing(id: string): Promise<void> {
  const meta = await readMeta(id);
  for (const v of meta?.versions ?? []) {
    const key = `${id}/${v.n}`;
    if (v.status !== "processing") continue;
    // also one still being copied in, not queued yet: its run starts when the copy lands and ends at once
    stopped.add(key);
    children.get(key)?.kill("SIGKILL");
    await jobVersion(id, v.n, { status: "error", error: STOPPED });
  }
}

/**
 * Retry (POST /:id/retry): the video's versions that ended in an error, their uploaded file here, are prepared again.
 * False while a stopped one's run has not ended yet (it would write its end over the new run's).
 */
async function retryProcessing(id: string): Promise<boolean> {
  const versions = (await readMeta(id))?.versions.filter((v) => v.status === "error" && existsSync(sourcePath(id, v.n))) ?? [];
  if (versions.some((v) => queued.has(`${id}/${v.n}`) || stopped.has(`${id}/${v.n}`))) return false;
  for (const v of versions) {
    await jobVersion(id, v.n, { status: "processing", progress: 0, error: undefined });
    enqueue(id, v.n);
  }
  return true;
}

const queued = new Set<string>();
let chain = Promise.resolve();

/** This account's videos being prepared, for Home (api/activity.ts). */
export async function reviewWork(username: string) {
  const metas = await Promise.all([...queued].map(async (key) => [key, await readMeta(key.split("/")[0]!)] as const));
  const here = await inWorkspace(username);
  return metas.flatMap(([key, m]) => {
    const v = m?.owner === username && here.video(m) ? m.versions.find((x) => `${m.id}/${x.n}` === key && x.status === "processing") : undefined;
    return v ? [{ id: key, assetId: m!.id, name: m!.name, progress: v.progress }] : [];
  });
}

function enqueue(id: string, n: number): void {
  const key = `${id}/${n}`;
  if (queued.has(key)) return;
  queued.add(key);
  chain = chain
    .then(() => processVersion(id, n))
    // A job that cannot save its end (its video's folder went or cannot be written while it ran) ends here: left to
    // reject, it took the whole queue with it, so no later upload was ever processed, and nothing handled it.
    .catch((e) => console.error(`[review] processing ${key}:`, e))
    .finally(() => queued.delete(key));
}

/** Every processing job queued so far has ended. For what must not pull the data folder from under a job (tests). */
export const reviewJobsDone = (): Promise<void> => chain;

/** A relay's file is placed in the background: processing starts when it is in; a failure marks the version. */
function placeInBackground(id: string, n: number, placed: Promise<void>, onPlaced?: () => void): void {
  placed
    .then(
      () => {
        enqueue(id, n);
        onPlaced?.();
      },
      (e) => {
        console.error(`[review] relay ${id}/${n}:`, e);
        stopped.delete(`${id}/${n}`); // no run follows to clear a Stop
        return jobVersion(id, n, { status: "error", error: "Could not get the uploaded file. Upload it again." });
      },
    )
    .catch((e) => console.error(`[review] relay ${id}/${n}:`, e));
}

/** A restart while a relay's file was being copied: copy it again, unless the copy had already landed. */
async function resumeRelay(id: string, n: number, relay: NonNullable<Version["relay"]>): Promise<void> {
  if (await stat(sourcePath(id, n)).then((s) => s.size === relay.bytes, () => false)) {
    enqueue(id, n);
    return;
  }
  const plugged = pluginRelay(relay.id);
  placeInBackground(
    id,
    n,
    plugged ? plugged.place(relay.vid, sourcePath(id, n), relay.bytes) : Promise.reject(new Error("The upload service is not set up")),
  );
}

/** A restart mid-transcode leaves versions "processing": pick them up again. */
async function resumePending(): Promise<void> {
  const ids = await readdir(ROOT).catch(() => [] as string[]);
  for (const id of ids) {
    const meta = await readMeta(id);
    for (const v of meta?.versions ?? []) {
      if (v.status === "processing") {
        if (v.relay) void resumeRelay(id, v.n, v.relay);
        else enqueue(id, v.n);
      }
    }
  }
}
// ---------- the Media Library (tasks/media-library-plan.md, section 10) ----------

/**
 * Every Review video is also a Media Library asset with the same id, and each of its versions a library version
 * (`versionId` in the meta). Review stays the source of truth: toLibrary(id) makes the library's rows match the meta
 * and the files on disk, whatever just changed. The library's files are hard links to Review's, so Review's renames
 * (order, stack, unstack, trash) never break them. Comments, drawings, approvals and share links stay in Review,
 * keyed by version. No AI runs on the way in: transcribe and describe
 * wait until someone asks for them in the library (they spend that person's key).
 */

/**
 * The video as Review has it, live or in the trash, read under one lock (a restore in between would read as gone).
 * A live version's id is given once and kept in the meta; a video in the trash gets its ids when restored.
 */
async function withVersionIds(id: string): Promise<{ m: Meta | null; live: boolean }> {
  return withLock(id, async () => {
    const m = await readMeta(id);
    if (!m) return { m: await readTrashed(id), live: false };
    if (m.versions.every((x) => x.versionId)) return { m, live: true };
    for (const x of m.versions) x.versionId ??= randomUUID();
    await writeJson(metaPath(id), m); // updatedAt stays: an id is not a change retention should see
    return { m, live: true };
  });
}

/** A hard link to one of Review's files, stored in the library under `key`. */
async function linkInto(key: string, file: string): Promise<void> {
  const staged = path.join(env.dataDir, "library", "staging", `review-${randomUUID()}`);
  await linkOrCopy(file, staged);
  await blobs.put(key, staged);
}

/** Removes the library's links to a version's video files (Review deleted them, to save space). */
async function unlinkFromLibrary(versionId: string): Promise<void> {
  const d = libraryDb();
  const keys = [
    ...(d.prepare("SELECT source_key AS k FROM asset_versions WHERE id = ?").all(versionId) as { k: string }[]),
    ...(d.prepare("SELECT storage_key AS k FROM derivatives WHERE version_id = ? AND kind = 'proxy' AND storage_key IS NOT NULL").all(versionId) as { k: string }[]),
  ];
  for (const { k } of keys) await blobs.delete(k);
  d.prepare("DELETE FROM derivatives WHERE version_id = ? AND kind = 'proxy'").run(versionId);
}

/** The toLibrary run of each video id now: the next one waits for it (two at once both found a version missing, then both added it). */
const mirroring = new Map<string, Promise<void>>();

/** Makes the library match Review for one video id: added, changed, in the trash, or gone. One run at a time per id. */
export function toLibrary(id: string): Promise<void> {
  const run = (mirroring.get(id) ?? Promise.resolve()).catch(() => {}).then(() => mirror(id));
  mirroring.set(id, run);
  void run.catch(() => {}).finally(() => mirroring.get(id) === run && mirroring.delete(id));
  return run;
}

async function mirror(id: string): Promise<void> {
  const { m, live } = await withVersionIds(id);
  const d = libraryDb();
  const row = d.prepare("SELECT library_id FROM assets WHERE id = ?").get(id) as { library_id: string } | undefined;
  if (!m) {
    if (row) await deleteAssets([id]);
    return;
  }
  if (m.versions.some((x) => !x.versionId)) return;
  // the library of the video's own workspace ("": from before workspaces, the account's first library)
  const libraryId = row?.library_id ?? (await ensureLibrary(m.owner, m.workspace ?? "")) ?? libraryFor(m.owner);
  // the team owner's, in a workspace given to the uploader: kept up only while they may add there (Read only: Review alone)
  const home = (d.prepare("SELECT workspace_id AS w FROM libraries WHERE id = ?").get(libraryId) as { w: string } | undefined)?.w;
  if (home !== homeOf(m.owner) && (await addRole(m.owner, libraryId)) !== "member") return;
  const dir = live ? assetDir(id) : trashDir(id);
  const file = (n: number, name: string) => path.join(dir, `v${n}`, name);
  const shown = m.versions.filter((x) => x.status !== "processing");
  if (!shown.length && !row) return; // nothing to show yet: it comes in when its first version is processed

  // the files first (async); then every row in one transaction
  const added: { x: Version; key: string; sha256: string; probe: string | null }[] = [];
  const derived: { versionId: string; kind: "thumb" | "proxy" | "wave"; key: string; bytes: number }[] = [];
  for (const x of shown) {
    const vid = x.versionId!;
    const base = `libraries/${libraryId}/v/${vid}`;
    if (x.removed) await unlinkFromLibrary(vid);
    if (!d.prepare("SELECT 1 FROM asset_versions WHERE id = ?").get(vid)) {
      const src = file(x.n, "source");
      const there = !x.removed && existsSync(src);
      if (there) await linkInto(`${base}/source`, src);
      const p = there ? await probeSummary(src).catch(() => null) : null;
      added.push({ x, key: `${base}/source`, sha256: there ? await sha256File(src) : "", probe: p && JSON.stringify(p) });
    }
    // wave.json: a waveform given with the file (addVersion's place), so no wave job decodes it again
    for (const [kind, name] of [["thumb", "thumb.jpg"], ["proxy", "proxy.mp4"], ["wave", "wave.json"]] as const) {
      const f = file(x.n, name);
      if (!existsSync(f) || d.prepare("SELECT 1 FROM derivatives WHERE version_id = ? AND kind = ?").get(vid, kind)) continue;
      const key = `${base}/${name}`;
      await linkInto(key, f);
      derived.push({ versionId: vid, kind, key, bytes: (await stat(f)).size });
    }
  }
  const state = (x: Version) => (x.removed ? "missing" : x.status === "ready" ? "ready" : "failed");
  const liveShown = shown.filter((x) => !x.removed);
  // under Blur faces Review only takes cuts already blurred or kept as filmed (takesCut); leaving blur NULL makes BLUR_SQL
  // treat them as unblurred raw footage, blocking /light and /original with 404. Pre-blur cuts with neither mark stay NULL
  const blur = liveShown.length > 0 && liveShown.every((x) => x.blurred || x.asFilmed) ? "no" : null;
  d.exec("BEGIN");
  try {
    d.prepare(
      // a Review video is finished work (query.ts FINISHED): not footage, so the library's own pages leave it out
      `INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, trashed_at, filed_roll, blur)
       VALUES (?, ?, 'video', ?, NULL, ?, ?, ?, 'none', ?)
       ON CONFLICT (id) DO UPDATE SET title = excluded.title, trashed_at = excluded.trashed_at, filed_roll = 'none', roll = NULL, blur = excluded.blur`,
    ).run(id, libraryId, m.name, m.owner, m.createdAt, live ? null : (m.deletedAt ?? Date.now()), blur);
    // out of the way first: a version's number changes with order, stack and unstack, and (asset, n) is unique
    d.prepare("UPDATE asset_versions SET n = -rowid WHERE asset_id = ?").run(id);
    for (const a of added) {
      d.prepare(
        `INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, mime, probe, state, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(a.x.versionId!, id, a.x.n, a.key, a.x.bytes, a.sha256, a.x.mime, a.probe, state(a.x), m.owner, a.x.createdAt);
      // the local, keyless extras: a waveform and the fingerprint the duplicate check reads
      if (state(a.x) === "ready" && a.probe) {
        if (!derived.some((r) => r.versionId === a.x.versionId && r.kind === "wave")) enqueueJob(d, libraryId, a.x.versionId!, "wave", m.owner);
        if (a.x.width) enqueueJob(d, libraryId, a.x.versionId!, "fingerprint", m.owner);
      }
    }
    for (const x of shown) d.prepare("UPDATE asset_versions SET asset_id = ?, n = ?, state = ? WHERE id = ?").run(id, x.n, state(x), x.versionId!);
    for (const r of derived) {
      d.prepare("INSERT OR REPLACE INTO derivatives (version_id, kind, storage_key, bytes) VALUES (?, ?, ?, ?)").run(r.versionId, r.kind, r.key, r.bytes);
    }
    d.prepare("UPDATE assets SET current_version_id = ? WHERE id = ?").run(shown.at(-1)?.versionId ?? null, id);
    indexAsset(d, id);
    d.exec("COMMIT");
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
}

/** toLibrary for each id in turn; a library error is logged, never Review's answer. */
async function syncLibrary(...ids: string[]): Promise<void> {
  for (const id of ids) await toLibrary(id).catch((e) => console.error(`[review] library ${id}:`, e));
  // every change that removes a video or a version for good ends here: their playback copies go with them
  void sweepPlayCopies(ids.map((id) => `review/${id}/`)).catch((e) => console.error("[review] playback copies:", e));
}

/** The file a version's /play sends: its proxy when browsers can't play the source. */
const playFile = (id: string, v: Version): [string, string] => (v.proxy ? [proxyPath(id, v.n), "video/mp4"] : [sourcePath(id, v.n), v.mime]);
/** A version's playback copy's name: by its createdAt, which stays while `n` changes with order, stack and unstack. */
const copyName = (id: string, v: Version) => `review/${id}/${v.createdAt}`;

/** The version an approval is about: the newest one when it was given (the route refuses an approval of an older one). */
const approvedVersion = (m: Meta): Version | undefined => {
  const a = m.approval;
  if (a?.status !== "approved") return undefined;
  return a.of !== undefined ? m.versions.find((x) => x.createdAt === a.of) : m.versions.filter((x) => x.createdAt <= (a.at ?? Infinity)).at(-1);
};

// A Review version's playback copy (lib/play-copies.ts) goes at once when the version is removed, its video trashed,
// deleted or Rejected; an approved version's stays, every other one for COPY_DAYS from its push (a Final keeps its own
// copy under Finals, so one in Finals is not kept twice). A trashed video restored, or an old version played again,
// streams and is pushed again.
wantCopies("review", async ([id, createdAt], pushedAt) => {
  const m = await readMeta(id ?? "");
  const v = m?.versions.find((x) => String(x.createdAt) === createdAt);
  if (!m || !v || v.removed || m.approval?.status === "rejected") return false;
  return approvedVersion(m) === v || copyIsFresh(pushedAt);
});

/** Pushes a ready version's file to the playback copies (nothing without a plug-in's store). */
async function pushCopy(id: string, n: number): Promise<void> {
  const v = (await readMeta(id))?.versions.find((x) => x.n === n);
  if (v?.status === "ready" && !v.removed) await pushPlayCopy(copyName(id, v), ...playFile(id, v));
}

/** At start: every Review video, the trash too, into the library. Unchanged ones cost a read of their meta. */
export async function reviewToLibrary(): Promise<void> {
  const trashed = await readdir(path.join(ROOT, "trash")).catch(() => [] as string[]);
  await syncLibrary(...(await allMetas()).map((m) => m.id), ...trashed.filter((t) => UUID.test(t)));
}

void mkdir(path.join(ROOT, "links"), { recursive: true })
  .then(resumePending)
  .then(reviewToLibrary)
  .catch(() => {});

// ---------- validation ----------

const COLOR = /^#[0-9a-f]{6}$/i;
const round4 = (x: number) => Math.round(Math.min(1, Math.max(0, x)) * 1e4) / 1e4;

export function cleanDrawing(raw: unknown): Stroke[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  let budget = 4000;
  const out: Stroke[] = [];
  for (const s of raw.slice(0, 50)) {
    const color = typeof s?.color === "string" && COLOR.test(s.color) ? s.color : "#ff3b30";
    const points: [number, number][] = [];
    for (const p of Array.isArray(s?.points) ? s.points : []) {
      if (budget-- <= 0) break;
      if (Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])) {
        points.push([round4(p[0]), round4(p[1])]);
      }
    }
    if (points.length) out.push({ color, points });
  }
  return out.length ? out : undefined;
}

// frames decode on request and share links are public: a few at a time
let framesBusy = 0;
const FRAMES_AT_ONCE = 3;

/** A comment's frame or a reference's look (work/tasks/review.ts), made where mayRunHere says: one already queued or
 *  running is waited for, not started again. Its task goes to the video owner's computers. */
const FRAME: typeof REVIEW_FRAME = "review-frame";
// work/tasks reaches the AI Editor's engine, which loads routes that load this file: imported when first used
const tasks = () => import("./work/tasks");
async function startFrame(ref: string, m: Meta, input: FrameInput): Promise<Started<null>> {
  const { startTask, taskFor, taskWaitLine } = await tasks();
  const had = taskFor(FRAME, ref);
  if (had?.state === "queued" || had?.state === "running") return { state: "queued", id: had.id, line: taskWaitLine(had) };
  return startTask<FrameInput, null>(FRAME, ref, m.owner, (await workspaceOfVideo(m)) ?? null, input);
}

/**
 * The frame of `file` at `t` seconds, `width` wide, `strokes` painted on, as JPEG bytes, made by the review-frame task
 * (on a computer of `actor`'s unless the server's video work is on); throws the wait line when none made it within a
 * minute. Kept for the studio plug-in, which imports it by this name; pass `actor` so its computers can take it.
 */
export async function frameJpeg(file: string, t: number, width: number, strokes?: FrameInput["strokes"], actor = ""): Promise<Buffer> {
  const { awaitTask, dropTask, startTask } = await tasks();
  const ref = `frame:${randomUUID()}`;
  const dir = path.join(env.dataDir, "review", "frames-asked", ref.slice(6));
  try {
    const r = await startTask<FrameInput, null>(FRAME, ref, actor, null, { at: t, width, strokes, src: file, out: path.join(dir, "frame.jpg") });
    if (r.state === "queued" && (r.line || (await awaitTask(r.id, 60_000)) !== "done")) throw new Error(r.line ?? "No computer made the frame in time");
    return await readFile(path.join(dir, "frame.jpg"));
  } finally {
    dropTask(FRAME, ref);
    await rm(dir, { recursive: true, force: true });
  }
}

/** The references a new comment names: ones uploaded to this version. */
async function cleanRefs(assetId: string, n: number, raw: unknown): Promise<Ref[]> {
  const ids = Array.isArray(raw) ? [...new Set(raw.filter((x): x is string => typeof x === "string" && UUID.test(x)))] : [];
  const refs = await Promise.all(
    ids.slice(0, 10).map((rid) =>
      readFile(path.join(refsDir(assetId, n), `${rid}.json`), "utf-8").then((s) => [JSON.parse(s) as Ref], () => []),
    ),
  );
  return refs.flat();
}

const cleanText = (raw: unknown, max: number) =>
  typeof raw === "string" ? raw.replace(/\r\n/g, "\n").trim().slice(0, max) : "";

/** A timeline item a comment points at (track V1..A3, record frame, length in frames). */
type Anchor = { track: string; rec: number; len: number; label: string };

function cleanAnchor(v: unknown): Anchor | undefined {
  const a = v as Record<string, unknown> | null;
  if (!a || typeof a.track !== "string" || !/^[VA][1-9]$/.test(a.track)) return undefined;
  const rec = Number(a.rec);
  const len = Number(a.len);
  if (!Number.isInteger(rec) || rec < 0 || !Number.isInteger(len) || len <= 0) return undefined;
  return { track: a.track, rec, len, label: cleanText(a.label, 120) || a.track };
}

const cleanTime = (raw: unknown, duration: number) => {
  const t = Number(raw);
  if (raw == null || raw === "" || !Number.isFinite(t) || t < 0) return undefined;
  return Math.round(Math.min(t, duration || t) * 1000) / 1000;
};

// ---------- access ----------

interface Viewer {
  meta: Meta;
  /** Owner (or admin) on /assets: rename, share, delete anything. */
  manage: boolean;
  /** May download originals: the owner, or a link that allows it. */
  download: boolean;
  user?: string;
  guestKey?: string;
}

const realUser = (u: SessionUser | undefined) =>
  u && u.role !== "visitor" ? u.username : undefined;

/** Who may see a Review version on an owner, share or public-page route (null = not theirs). For a plug-in's routes too. */
/** Version `n` of Review video `id` may go out on a link (an AI card's): it was filed as blurred, or Blur faces is off. */
export async function reviewVersionLeaves(id: string, n: number): Promise<boolean> {
  const m = await readMeta(id);
  const v = m?.versions.find((x) => x.n === n);
  return !!m && !!v && (!!v.blurred || !(await blurFacesIn(m.owner, m.workspace)));
}

/**
 * Who may watch the video the request names, as viewerOf answers. Under Blur faces nobody but its owner (and the server's
 * admin) watches a video with a version not filed as blurred: a link or a teammate gets nothing of it. Its files stay.
 */
export async function viewer(c: Context<{ Variables: AuthVars }>): Promise<Viewer | null> {
  const v = await viewerOf(c);
  if (!v || v.manage) return v;
  // under Blur faces a share link sees only blurred versions; a signed-in teammate who may see the edit sees an as-filmed
  // cut too (ruling 5: faces need not be hidden from the team), never one with nothing to say for it
  const shared = c.req.param("token") !== undefined;
  const hides = shared ? showsUnblurred(v.meta) : v.meta.versions.some((x) => !x.blurred && !x.asFilmed && !x.removed);
  return hides && (await blurFacesIn(v.meta.owner, v.meta.workspace)) ? null : v;
}

async function viewerOf(c: Context<{ Variables: AuthVars }>): Promise<Viewer | null> {
  const user = c.get("user");
  const token = c.req.param("token");
  const guestKey = c.req.header("x-review-key")?.slice(0, 80) || undefined;
  if (token !== undefined) {
    const reviewer = { manage: false, user: realUser(user), guestKey };
    const id = c.req.param("id");
    if (id !== undefined) {
      const project = await sharedProject(token);
      const meta = project && (await readMeta(id));
      if (!meta || meta.projectId !== project.id || meta.owner !== project.owner) return null;
      return { meta, ...reviewer, download: project.share!.download };
    }
    const meta = await readMeta(await linkTarget(token));
    if (!meta?.share?.enabled || !sameToken(meta.share.token, token)) return null;
    return { meta, ...reviewer, download: meta.share.download };
  }
  const meta = await readMeta(c.req.param("id") ?? "");
  if (!meta) return null;
  // in a plain browser (view-only) nobody manages a cut: its owner reviews it there, as anyone else does
  if (meta.owner === user.username || user.role === "admin") return { meta, manage: !user.viewOnly, download: true, user: user.username, guestKey };
  // the preview of an AI Editor edit shared with this person (a teammate's, api/editor/store.ts editRole): to watch on the edit page
  const edit = meta.versions.find((v) => v.draft)?.draft?.edit;
  if (edit && realUser(user)) {
    // and only when they may see every clip it is made from (seesEdit: a library policy may refuse them one), else not shared
    const { editRole, readEdit, seesEdit } = await import("./editor/store");
    const e = readEdit(edit);
    if (e && (await editRole(user.username, e)) && (await seesEdit(user.username, e))) return { meta, manage: false, download: true, user: user.username, guestKey };
  }
  return null;
}

/** A share token compared in constant time (as library/shares.ts): a guess is never checked a character at a time. */
const sameToken = (want: string, got: string): boolean => {
  const a = Buffer.from(want), b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
};

const linkTarget = async (token: string) =>
  UUID.test(token) ? (await readFile(linkPath(token), "utf-8").catch(() => "")).trim() : "";

/** The project behind a project share link, while that link is on. */
async function sharedProject(token: string): Promise<Project | null> {
  const target = await linkTarget(token);
  if (!target.startsWith(PROJECT_LINK)) return null;
  const p = (await readProjects()).find((x) => x.id === target.slice(PROJECT_LINK.length));
  return p?.share?.enabled && sameToken(p.share.token, token) ? p : null;
}

/** Turn a share on/off, allow downloads, or reset its token (the old one stops working). */
function patchShare(cur: Share | undefined, patch: { enabled?: unknown; download?: unknown; reset?: unknown }) {
  const share = cur ?? { token: randomUUID(), enabled: false, download: false };
  let oldToken: string | undefined;
  if (patch.reset === true) {
    oldToken = share.token;
    share.token = randomUUID();
  }
  if (typeof patch.enabled === "boolean") share.enabled = patch.enabled;
  if (typeof patch.download === "boolean") share.download = patch.download;
  return { share, oldToken };
}


const isAuthor = (v: Viewer, cm: Comment) =>
  (!!v.user && cm.user === v.user) || (!!v.guestKey && cm.guestKey === v.guestKey);

function publicAsset(m: Meta, manage: boolean, download = manage || !!m.share?.download) {
  return {
    id: m.id,
    name: m.name,
    approval: m.approval,
    versions: m.versions.map((v) => ({
      n: v.n,
      name: v.name,
      duration: v.duration,
      fps: v.fps,
      width: v.width,
      height: v.height,
      status: v.status,
      progress: v.progress,
      error: v.error,
      captioned: !!v.captioned,
      madeFrom: v.madeFrom,
      timeline: !!v.timelineFile,
      ...(manage && v.timelineFile ? { timelineFile: v.timelineFile } : {}),
      ...(manage && v.edit ? { edit: v.edit } : {}),
      ...(manage && v.draft ? { draft: v.draft } : {}),
      ...(manage && v.source ? { source: v.source } : {}),
      // a later version made at the same path (a voice change renders the same draft again) holds that file now, not this one
      ...(manage && v.local && !v.removed && !m.versions.some((x) => x.n > v.n && x.local === v.local) ? { local: v.local } : {}),
      ...(v.stems && !v.removed ? { stems: v.stems } : {}),
      ...(v.notBlurred ? { notBlurred: true } : {}),
      ...(v.blurred ? { blurred: true } : {}),
      ...(v.asFilmed ? { asFilmed: true } : {}),
      ...(v.approvedAsFilmed ? { approvedAsFilmed: v.approvedAsFilmed } : {}),
      ...(v.next ? { next: v.next } : {}),
      ...(manage && v.screen && !v.removed ? { screen: true } : {}),
      bytes: v.bytes,
      removed: !!v.removed,
      createdAt: v.createdAt,
    })),
    download,
    ...(manage
      ? { owner: m.owner, share: m.share ?? null, projectId: m.projectId ?? null, done: m.done ?? null, looked: m.looked ?? 0 }
      : {}),
    createdAt: m.createdAt,
  };
}

// guestKey: undefined drops the secret from the JSON
// plug-in data (edit timelines, labels, placeholder text) is for the managers who make edits: other viewers never get it
const publicComment = (v: Viewer, cm: Comment) => {
  const { plugins, ...rest } = cm;
  return { ...rest, guestKey: undefined, mine: isAuthor(v, cm), ...(v.manage && plugins ? { plugins } : {}) };
};

const safeName = (s: string) => s.replace(/[^\w.\- ]+/g, "").trim() || "video";
/** A new video is named after its file. */
const assetName = (file: string) => file.replace(/\.[a-z0-9]{2,4}$/i, "") || "Untitled";

// ---------- owner routes ----------

reviewApp.get("/", async (c) => {
  const user = c.get("user");
  const here = await inWorkspace(user.username);
  const metas = (await allMetas()).filter((m) => m.owner === user.username && here.video(m));
  metas.sort((a, b) => b.updatedAt - a.updatedAt);
  const out = await Promise.all(
    metas.map(async (m) => {
      const comments = await readComments(m.id);
      const latest = m.versions.at(-1);
      return {
        ...publicAsset(m, true),
        comments: comments.filter((x) => x.version === latest?.n).length,
        newComments: comments.filter(
          (x) => x.user !== m.owner && x.createdAt > (m.seenAt ?? 0),
        ).length,
        updatedAt: m.updatedAt,
      };
    }),
  );
  return c.json(out);
});

/** What an upload will be and where it goes, checked for both ways in
  *  (/uploads through this server). */
export async function uploadInit(c: Context<{ Variables: AuthVars }>): Promise<Response | UploadInit> {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const size = Number(body?.size);
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_UPLOAD_BYTES) {
    return c.json({ error: "Invalid size" }, 400);
  }
  // shortcut: uploads started together each see the same free space; the reserve is a floor, not a lock
  if (shortOfReserve(await freeBytes(env.dataDir), size)) return c.json({ error: "Not enough free disk space for this upload", code: "disk_reserve" }, 507);
  const user = c.get("user");
  const assetId = typeof body?.assetId === "string" ? body.assetId : undefined;
  if (assetId) {
    const meta = await readMeta(assetId);
    if (!meta || (meta.owner !== user.username && user.role !== "admin")) {
      return c.json({ error: "Not found" }, 404);
    }
  }
  const projectId = !assetId && body?.projectId ? body.projectId : undefined;
  if (projectId && !(await ownsProject(user.username, projectId))) {
    return c.json({ error: "Project not found" }, 404);
  }
  // Blur faces: a person's own file is not known to be blurred, so it is refused before a byte is sent
  const was = assetId ? await readMeta(assetId) : null;
  const left = await takesCut(was?.owner ?? user.username, was ? was.workspace : await currentWorkspaceId(user), false);
  if (!left.ok) return c.json(left.body, left.status);
  return {
    total: size,
    partSize: PART_SIZE,
    name: cleanText(body?.name, 160) || "Untitled",
    // what the browser said: kept only as a footage or picture type, since a bucket serves it under this type too
    mime: servedType(cleanText(body?.mime, 80) || "video/mp4"),
    owner: user.username,
    assetId,
    projectId: projectId as string | undefined,
    // a new video is the window's workspace's (said now: a relay's complete may come without it); a version is its video's
    ...(assetId ? {} : { workspace: await currentWorkspaceId(user) }),
  };
}

// The Mac app before the one-codebase build asks for a relay here: no relay on this server, so it sends parts (501 = go chunked).
reviewApp.post("/relay", (c) => c.json({ error: "No upload relay here: send the file in parts" }, 501));

reviewApp.post("/uploads", async (c) => {
  const init = await uploadInit(c);
  if (init instanceof Response) return init;
  const uid = randomUUID();
  await startUpload<UploadInit>(uploadDir(uid), init);
  return c.json({ id: uid, partSize: PART_SIZE });
});

/** What a browser resuming this upload can skip. */
reviewApp.get("/uploads/:uid/parts", async (c) => {
  const uid = c.req.param("uid");
  const user = c.get("user");
  const state = UUID.test(uid) ? await readUploadState<UploadInit>(uploadDir(uid)) : null;
  if (!state || (state.owner !== user.username && user.role !== "admin")) {
    return c.json({ error: "Not found" }, 404);
  }
  return c.json({ partSize: state.partSize, parts: await receivedParts(uploadDir(uid), state) });
});

reviewApp.post("/uploads/:uid/parts/:partNumber", (c) => {
  const uid = c.req.param("uid");
  if (!UUID.test(uid)) return c.json({ error: "Invalid part" }, 400);
  return receivePart(c, uploadDir(uid), c.get("user"));
});

/**
 * Add a version (a new video when `assetId` is absent) and fill its source
 * with `place` (an upload assembles its parts into it).
 */
/** File a loose video in a project (one filed by hand stays where it is); it is in the project's workspace then. */
export async function fileVideo(id: string, projectId: string): Promise<Meta | null> {
  const ws = await folderWorkspace(projectId);
  return updateMeta(id, (m) => {
    if (m.projectId) return;
    m.projectId = projectId;
    setWorkspace(m, ws);
  });
}

export async function addVersion(
  assetId: string | undefined,
  v: { owner: string; name: string; mime: string; bytes: number; projectId?: string; workspace?: string; edit?: { project: string; draft: string; fails?: Critique["fails"] }; draft?: { edit: string; name: string; by?: string; fails?: Critique["fails"] }; source?: VersionSource; local?: string; notBlurred?: boolean; blurred?: boolean; asFilmed?: boolean; next?: string },
  place: (dest: string) => Promise<void>,
  options: { relay?: { id: string; vid: string } } = {},
): Promise<{ meta: Meta; n: number } | null> {
  const id = assetId ?? randomUUID();
  const now = Date.now();
  const workspace = v.workspace ?? (await folderWorkspace(v.projectId));
  // Blur faces: a cut whose filer did not blur every face in it is never kept (`blurred`: an editor that blurred it)
  const left = await takesCut(v.owner, (assetId && (await readMeta(assetId))?.workspace) || workspace, !!v.blurred && !v.notBlurred, !!v.asFilmed && !v.notBlurred);
  if (!left.ok) throw new Error(left.body.message);
  if (!assetId) {
    await mkdir(assetDir(id), { recursive: true });
    await writeJson(metaPath(id), {
      id,
      name: assetName(v.name),
      owner: v.owner,
      ...(v.projectId ? { projectId: v.projectId } : {}),
      ...(workspace ? { workspace } : {}),
      versions: [],
      approval: { status: "none" },
      createdAt: now,
      updatedAt: now,
    } satisfies Meta);
  }
  // Reserve the version number under the lock, then fill it.
  let n = 0;
  const reserved = await updateMeta(id, (m) => {
    n = Math.max(0, ...m.versions.map((x) => x.n)) + 1;
    // the video is named after its newest file, unless it was renamed by hand
    const top = m.versions.at(-1);
    if (top && m.name === assetName(top.name)) m.name = assetName(v.name);
    m.versions.push({
      n,
      name: v.name,
      mime: v.mime,
      bytes: v.bytes,
      duration: 0,
      fps: 0,
      width: 0,
      height: 0,
      status: "processing",
      progress: 0.02,
      ...(options.relay ? { relay: { ...options.relay, bytes: v.bytes } } : {}),
      ...(v.edit ? { edit: v.edit } : {}),
      ...(v.draft ? { draft: v.draft } : {}),
      ...(v.source ? { source: v.source } : {}),
      ...(v.local && path.isAbsolute(v.local) ? { local: v.local } : {}),
      ...(v.notBlurred ? { notBlurred: true } : {}),
      ...(v.blurred && !v.notBlurred ? { blurred: true as const } : {}),
      ...(v.next ? { next: v.next } : {}),
      ...(v.asFilmed && !v.blurred && !v.notBlurred ? { asFilmed: true as const } : {}),
      createdAt: now,
    });
  });
  if (!reserved) return null;
  const emitAdded = () => emitEvent("review.version.added", { asset: id, n, owner: v.owner });
  try {
    await mkdir(versionDir(id, n), { recursive: true });
    // A relay's file arrives later: it is placed in the background, and processing and the added event follow it in.
    if (options.relay) placeInBackground(id, n, place(sourcePath(id, n)), emitAdded);
    else await place(sourcePath(id, n));
  } catch (e) {
    stopped.delete(`${id}/${n}`); // no run follows to clear a Stop
    await setVersion(id, n, { status: "error", error: "Upload incomplete. Upload it again." });
    throw e;
  }
  if (!options.relay) {
    enqueue(id, n);
    emitAdded();
  }
  const meta = await readMeta(id);
  return meta ? { meta, n } : null;
}

reviewApp.post("/uploads/:uid/complete", async (c) => {
  const uid = c.req.param("uid");
  const state = UUID.test(uid) ? await readUploadState<UploadInit>(uploadDir(uid)) : null;
  if (!state) return c.json({ error: "No upload in progress" }, 409);
  return finishUpload(c, state, (dest) => assembleParts(uploadDir(uid), dest, state));
});

/** The upload is in: a new video, or the next version of one (with a notice). */
export async function finishUpload(
  c: Context<{ Variables: AuthVars }>,
  state: UploadInit,
  place: (dest: string) => Promise<void>,
  options: { relay?: { id: string; vid: string } } = {},
) {
  const user = c.get("user");
  if (state.owner !== user.username && user.role !== "admin") {
    return c.json({ error: "Not found" }, 404);
  }
  try {
    const added = await addVersion(
      state.assetId,
      {
        owner: state.owner,
        name: state.name,
        mime: state.mime,
        bytes: state.total,
        projectId: state.projectId,
        workspace: state.workspace,
      },
      place,
      options,
    );
    if (!added) return c.json({ error: "Not found" }, 404);
    if (state.assetId) {
      await notify(added.meta, { name: user.username, user: user.username }, {
        kind: "version",
        text: `V${added.n}`,
        query: `?v=${added.n}`,
      });
    }
    return c.json(publicAsset(added.meta, true));
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
  }
}

/**
 * The upload relay (api/uploads/relay, mounted in boot.ts): the same three calls as /api/review/uploads, on the route
 * the server's relay setting names (uploadRelayView). "chunked" is parts through this server. "direct": start hands
 * the browser presigned part URLs for the server's bucket, and complete copies the finished object in as the source.
 * The bucket is only a hop, so the file is local for processing as it is for every video.
 */
export const uploadRelayApp = new Hono<{ Variables: AuthVars }>();
const relayView = () => uploadRelayView(process.env.CT_UPLOAD_RELAY, !!serverBucket(), pluginUploadRelays().map((r) => ({ id: r.id, label: r.label, available: r.available() })));
const pluginRelay = (id: string): UploadRelay | undefined => pluginUploadRelays().find((r) => r.id === id);

uploadRelayApp.get("/", (c) => c.json(relayView()));

uploadRelayApp.post("/", async (c) => {
  const init = await uploadInit(c);
  if (init instanceof Response) return init;
  const uid = randomUUID();
  const view = relayView();
  // A plug-in relay only for a client that speaks its protocol (?relay=tus); any other client gets chunked parts.
  const plugged = c.req.query("relay") === "tus" ? pluginRelay(view.active) : undefined;
  if (plugged) {
    const started = await plugged.start({ name: init.name, mime: init.mime, total: init.total }).catch(() => null);
    if (!started) return c.json({ error: "Could not reach the upload service" }, 502);
    await startUpload<UploadInit>(uploadDir(uid), { ...init, relay: { id: plugged.id, vid: started.vid } });
    return c.json({ id: uid, relay: plugged.id, partSize: started.tus.partSize, tus: started.tus });
  }
  const store = view.active === "direct" ? serverStore() : null;
  if (store?.direct) {
    const key = `review-uploads/${uid}/source`;
    // ponytail: a browser that never completes leaves the bucket's multipart upload open; the bucket's lifecycle rule must clear it
    const started = await store.direct.start(key, init.total, { contentType: init.mime });
    await startUpload<UploadInit>(uploadDir(uid), { ...init, partSize: started.partSize, direct: { key, uploadId: started.uploadId } });
    return c.json({ id: uid, relay: "direct", partSize: started.partSize, urls: started.urls });
  }
  await startUpload<UploadInit>(uploadDir(uid), init);
  return c.json({ id: uid, relay: "chunked", partSize: PART_SIZE });
});

uploadRelayApp.get("/:uid/parts", async (c) => {
  const uid = c.req.param("uid");
  const user = c.get("user");
  const state = UUID.test(uid) ? await readUploadState<UploadInit>(uploadDir(uid)) : null;
  if (!state || state.direct || state.relay || (state.owner !== user.username && user.role !== "admin")) {
    return c.json({ error: "Not found" }, 404);
  }
  return c.json({ partSize: state.partSize, parts: await receivedParts(uploadDir(uid), state) });
});

uploadRelayApp.post("/:uid/parts/:partNumber", async (c) => {
  const uid = c.req.param("uid");
  if (!UUID.test(uid)) return c.json({ error: "Invalid part" }, 400);
  const state = await readUploadState<UploadInit>(uploadDir(uid));
  if (state?.direct) return c.json({ error: "This upload goes straight to the bucket: send its parts there" }, 409);
  if (state?.relay) return c.json({ error: "This upload goes to its relay: send its parts there" }, 409);
  return receivePart(c, uploadDir(uid), c.get("user"));
});

uploadRelayApp.post("/:uid/complete", async (c) => {
  const uid = c.req.param("uid");
  const state = UUID.test(uid) ? await readUploadState<UploadInit>(uploadDir(uid)) : null;
  if (!state) return c.json({ error: "No upload in progress" }, 409);
  const direct = state.direct;
  if (!direct) {
    if (state.relay) {
      const { id: relayId, vid } = state.relay;
      const plugged = pluginRelay(relayId);
      if (!plugged) return c.json({ error: "The upload service is not set up" }, 409);
      const res = await finishUpload(c, state, (dest) => plugged.place(vid, dest, state.total), { relay: { id: relayId, vid } });
      if (res.status === 200) await rm(uploadDir(uid), { recursive: true, force: true }).catch(() => {});
      return res;
    }
    return finishUpload(c, state, (dest) => assembleParts(uploadDir(uid), dest, state));
  }
  const user = c.get("user");
  if (state.owner !== user.username && user.role !== "admin") return c.json({ error: "Not found" }, 404);
  const body = (await c.req.json().catch(() => null)) as { parts?: unknown } | null;
  const parts = (Array.isArray(body?.parts) ? body.parts : []).map((p: { number?: unknown; etag?: unknown }) => ({
    number: Number(p?.number),
    etag: typeof p?.etag === "string" ? p.etag : "",
  }));
  if (!parts.length || parts.some((p) => !Number.isSafeInteger(p.number) || p.number < 1 || !p.etag || p.etag.length > 200)) {
    return c.json({ error: "Invalid parts" }, 400);
  }
  const store = serverStore();
  if (!store?.direct) return c.json({ error: "The server's storage is not set up" }, 409);
  try {
    await store.direct.complete(direct.key, direct.uploadId, parts);
  } catch (e) {
    return c.json({ error: `The bucket did not finish the upload: ${e instanceof Error ? e.message : String(e)}` }, 400);
  }
  return finishUpload(c, state, async (dest) => {
    // ponytail: the object is copied from the bucket cache, so a large video takes its size twice on this disk for a moment
    await copyFile(await store.localCopy(direct.key), dest);
    await store.delete(direct.key);
    await rm(uploadDir(uid), { recursive: true, force: true });
  });
});

/** The library a Review video's copy is in (toLibrary: its workspace's), where its Finals piece goes; else the account's first. */
const ownLibrary = (assetId: string, owner: string): string =>
  (libraryDb().prepare("SELECT library_id FROM assets WHERE id = ?").get(assetId) as { library_id: string } | undefined)?.library_id ?? libraryFor(owner);

/** Send a version to Finals: the library's version is linked, never copied. A ready version of 1080p or more. The piece is
 *  named after the Review project, its item after the version. Review's own route, and an owner's or admin's Approve. */
async function versionToFinals(meta: Meta, ver: Version): Promise<{ pieceId: string } | { error: string; code: number }> {
  if (ver.status !== "ready" || !ver.width) return { error: "Wait until this version is ready", code: 409 };
  const small = belowHd(ver.width, ver.height);
  if (small) return { error: small, code: 409 };
  if (!ver.versionId) return { error: "This version is not in the Media Library yet", code: 409 };
  const project = meta.projectId ? (await readProjects()).find((p) => p.id === meta.projectId) : undefined;
  const out = await addToFinals(
    {
      owner: meta.owner,
      libraryId: ownLibrary(meta.id, meta.owner),
      label: project?.name || meta.name,
      item: ver.name ? (ver.edit || ver.draft ? finalsItemName(ver.name) : ver.name) : null, // only AI Editor cuts carry a draft mark
      kind: "review",
      width: ver.width,
      height: ver.height,
    },
    { versionId: ver.versionId },
  );
  if (!out.ok) return { error: out.error, code: out.code === "no_access" || out.code === "not_found" ? 404 : 409 };
  return { pieceId: out.pieceId };
}

/** Send a version to Finals (Review's own button). Owners and admins. */
reviewApp.post("/assets/:id/v/:n/finals", async (c) => {
  const v = await viewer(c);
  const ver = v?.manage ? v.meta.versions.find((x) => x.n === Number(c.req.param("n"))) : undefined;
  if (!v || !ver) return c.json({ error: "Not found" }, 404);
  const out = await versionToFinals(v.meta, ver);
  if ("error" in out) return c.json({ error: out.error }, out.code as 404 | 409);
  emitEvent("review.finished", { asset: v.meta.id, owner: v.meta.owner, by: v.user ?? "", key: !!c.req.header("authorization") });
  return c.json(out);
});

/** Save to Content, an older path kept for older clients. A captioned version and the version it
 *  was made from go to Finals as one piece named after the project, each as its own item, as two Send to Finals calls. Never
 *  below 1080p; the library holds each file once. */
reviewApp.post("/assets/:id/v/:n/content", async (c) => {
  const v = await viewer(c);
  const ver = v?.manage ? v.meta.versions.find((x) => x.n === Number(c.req.param("n"))) : undefined;
  if (!v || !ver) return c.json({ error: "Not found" }, 404);
  if (c.get("user").role !== "admin") return c.json({ error: "Only admins can save to Content" }, 403);
  const master = ver.captioned && ver.madeFrom ? v.meta.versions.find((x) => x.n === ver.madeFrom) : undefined;
  if (!master) return c.json({ error: "Mark it captioned and pick its version without captions first" }, 409);
  for (const x of [ver, master]) {
    if (x.status !== "ready" || !x.width) return c.json({ error: "Wait until both are ready" }, 409);
    if (!x.versionId) return c.json({ error: "This version is not in the Media Library yet" }, 409);
    const small = belowHd(x.width, x.height);
    if (small) return c.json({ error: small }, 409);
  }
  const project = v.meta.projectId ? (await readProjects()).find((p) => p.id === v.meta.projectId) : undefined;
  let pieceId: string | undefined;
  for (const x of [ver, master]) {
    const out = await addToFinals(
      { owner: v.meta.owner, libraryId: ownLibrary(v.meta.id, v.meta.owner), label: project?.name || v.meta.name, item: x.name || null, kind: "review", width: x.width!, height: x.height! },
      { versionId: x.versionId! },
    );
    if (!out.ok) return c.json({ error: out.error }, out.code === "no_access" || out.code === "not_found" ? 404 : 409);
    pieceId = out.pieceId;
  }
  emitEvent("review.finished", { asset: v.meta.id, owner: v.meta.owner, by: v.user ?? "", key: !!c.req.header("authorization") });
  return c.json({ pieceId }, 201);
});

const timelinePath = (id: string, n: number) => path.join(versionDir(id, n), "timeline");

/** A timeline a plug-in built itself (its view, see fileTimelineView): kept as a view, not parsed again. */
const VIEW_FILE = /\.view\.json$/;

async function fileTimeline(id: string, version: Version): Promise<TimelineView | null> {
  try {
    const text = await readFile(timelinePath(id, version.n), "utf-8");
    if (VIEW_FILE.test(version.timelineFile!)) return JSON.parse(text) as TimelineView;
    return importTimeline(version.timelineFile!, text, version.fps || undefined);
  } catch {
    return null;
  }
}

/** Links a version's stems in: `place` fills the folder, then the manifest (stems.json) marks the set as there. */
export async function attachStems(id: string, n: number, set: StemSet, place: (dir: string) => Promise<void>): Promise<void> {
  const dir = path.join(versionDir(id, n), "stems");
  await mkdir(dir, { recursive: true });
  await place(dir);
  await writeFile(path.join(dir, "stems.json"), JSON.stringify(set));
  await setVersion(id, n, { stems: set });
}

/** A plug-in files its own timeline view for a version (the AI Editor's draft): path-free, served as it is. */
export async function fileTimelineView(id: string, n: number, name: string, view: TimelineView): Promise<void> {
  const tmp = `${timelinePath(id, n)}.tmp-${randomUUID()}`;
  await writeFile(tmp, JSON.stringify(view));
  await rename(tmp, timelinePath(id, n));
  await setVersion(id, n, { timelineFile: name });
}

/** A version's timeline from the editing app (OTIO, FCP 7 XML, FCPXML or EDL), owners only.
 *  The file is kept as sent and read on each GET: an EDL needs the video's frame rate. */
reviewApp.put("/assets/:id/v/:n/timeline", async (c) => {
  const v = await viewer(c);
  const n = Number(c.req.param("n"));
  const version = v?.manage ? v.meta.versions.find((x) => x.n === n) : undefined;
  if (!v || !version) return c.json({ error: "Not found" }, 404);
  if (version.edit || version.draft) return c.json({ error: "A version from the Editor has its own timeline" }, 409);
  const name = cleanText(c.req.query("name"), 160) || "timeline";
  // refuse on the declared length before any of the body is read
  if (Number(c.req.header("content-length") ?? 0) > MAX_TIMELINE_BYTES) {
    return c.json({ error: "Timeline file over 30 MB" }, 413);
  }
  const text = await c.req.text();
  if (Buffer.byteLength(text) > MAX_TIMELINE_BYTES) return c.json({ error: "Timeline file over 30 MB" }, 413);
  try {
    importTimeline(name, text, version.fps || undefined);
  } catch (e) {
    return c.json({ error: e instanceof TimelineError ? e.message : `Couldn't read ${name}` }, 400);
  }
  const tmp = `${timelinePath(v.meta.id, n)}.tmp-${randomUUID()}`;
  await writeFile(tmp, text);
  await rename(tmp, timelinePath(v.meta.id, n));
  const meta = await setVersion(v.meta.id, n, { timelineFile: name });
  return meta ? c.json(publicAsset(meta, true)) : c.json({ error: "Not found" }, 404);
});

/** Where an imported timeline's files are on the editor's computer ({ [src]: path }): managers only, never on a link
 *  (the paths are private). Review plays the edits from them in the Mac app. 404 without an imported timeline. */
reviewApp.get("/assets/:id/v/:n/timeline/sources", async (c) => {
  const v = await viewer(c);
  const version = v?.manage ? v.meta.versions.find((x) => x.n === Number(c.req.param("n"))) : undefined;
  if (!v || !version?.timelineFile || version.edit || VIEW_FILE.test(version.timelineFile)) return c.json({ error: "Not found" }, 404);
  try {
    const text = await readFile(timelinePath(v.meta.id, version.n), "utf-8");
    return c.json(timelineSources(version.timelineFile, text, version.fps || undefined), 200, { "Cache-Control": "no-store" });
  } catch {
    return c.json({ error: "Not found" }, 404);
  }
});

/** A screen recording's pointer log (`events`, once, from the Mac app) or the look picked for it (`look`, on every change). */
reviewApp.put("/assets/:id/v/:n/screen/:part{events|look}", async (c) => {
  const v = await viewer(c);
  const n = Number(c.req.param("n"));
  const version = v?.manage ? v.meta.versions.find((x) => x.n === n) : undefined;
  if (!v || !version) return c.json({ error: "Not found" }, 404);
  const part = c.req.param("part") as "events" | "look";
  const text = await c.req.text();
  if (text.length > MAX_SCREEN_BYTES[part]) return c.json({ error: "Too big" }, 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return c.json({ error: "Not JSON" }, 400);
  }
  const ok = part === "look"
    ? !!body && typeof body === "object" && !Array.isArray(body)
    : isScreenEvents(body);
  if (!ok) return c.json({ error: `Not a screen recording's ${part}` }, 400);
  const dest = screenPath(v.meta.id, n, part);
  const tmp = `${dest}.tmp-${randomUUID()}`;
  await writeFile(tmp, text);
  await rename(tmp, dest);
  if (part === "look") return c.json({ ok: true });
  const meta = await setVersion(v.meta.id, n, { screen: true });
  return meta ? c.json(publicAsset(meta, true)) : c.json({ error: "Not found" }, 404);
});

/** Both parts of a screen recording for the editor; `look` is null until one is saved. */
reviewApp.get("/assets/:id/v/:n/screen", async (c) => {
  const v = await viewer(c);
  const n = Number(c.req.param("n"));
  const version = v?.manage ? v.meta.versions.find((x) => x.n === n) : undefined;
  if (!v || !version?.screen) return c.json({ error: "Not found" }, 404);
  const read = (part: "events" | "look") => readFile(screenPath(v.meta.id, n, part), "utf-8").then(JSON.parse, () => null);
  const [events, look] = await Promise.all([read("events"), read("look")]);
  return events ? c.json({ events, look }, 200, { "Cache-Control": "no-store" }) : c.json({ error: "Not found" }, 404);
});

/** The Mac app's pointer log: sizes and [t, x, y] rows of numbers. */
export function isScreenEvents(x: unknown): boolean {
  const e = x as { width?: unknown; height?: unknown; moves?: unknown; clicks?: unknown };
  const rows = (r: unknown) => Array.isArray(r) && r.every((p) => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite));
  return !!e && typeof e === "object" && Number.isFinite(e.width) && Number.isFinite(e.height) && rows(e.moves) && rows(e.clicks);
}

// ---------- Caption Studio ----------

const opening = new Map<string, Promise<string>>();

/** Open a version in Caption Studio: its linked project, or a new one on the
 *  same file. Waits for the editing proxy, so the editor opens ready. */
reviewApp.post("/assets/:id/v/:n/captions", async (c) => {
  const v = await viewer(c);
  const n = Number(c.req.param("n"));
  const version = v?.meta.versions.find((x) => x.n === n);
  if (!v?.manage || !version) return c.json({ error: "Not found" }, 404);
  const user = c.get("user");
  const id = v.meta.id;
  if (version.removed) return c.json(REMOVED, 410);
  if (!existsSync(sourcePath(id, n))) return c.json({ error: "This version is still uploading" }, 409);
  const key = `${id}/${n}/${user.username}`;
  let job = opening.get(key);
  if (!job) {
    job = (async () => {
      const link = version.captions;
      if (link && (await clipReadyToEdit(link.projectId, link.clipId, user))) return link.projectId;
      const created = await createProjectFromFile({
        owner: user.username,
        // the file's own name (the video's may be an older version's)
        name: assetName(version.name),
        clipName: version.name,
        file: sourcePath(id, n),
        duration: version.duration,
        // the video's workspace (a filed one is in its folder's), not the window's
        workspace: (await folderWorkspace(v.meta.projectId)) ?? v.meta.workspace,
      });
      await setVersion(id, n, { captions: created });
      return created.projectId;
    })().finally(() => opening.delete(key));
    opening.set(key, job);
  }
  try {
    return c.json({ projectId: await job });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});

reviewApp.patch("/assets/:id", async (c) => {
  const v = await viewer(c);
  if (!v?.manage) return c.json({ error: "Not found" }, 404);
  const body = (await c.req.json().catch(() => null)) as {
    name?: unknown;
    projectId?: unknown;
    share?: { enabled?: unknown; download?: unknown; reset?: unknown };
    finished?: unknown;
  } | null;
  const name = cleanText(body?.name, 160);
  const share = body?.share;
  const projectId = body?.projectId;
  if (projectId != null && !(await ownsProject(v.meta.owner, projectId))) {
    return c.json({ error: "Project not found" }, 404);
  }
  // an existing link stays on (Review warns on it); only turning a link or its download on is refused
  if ((share?.enabled === true || share?.download === true) && (await keepsLinksOff(v.meta, v.meta.owner, v.meta.workspace))) {
    return c.json({ error: NOT_BLURRED_SHARE }, 409);
  }
  let oldToken: string | undefined;
  const ws = typeof projectId === "string" ? await folderWorkspace(projectId) : undefined;
  const meta = await updateMeta(v.meta.id, (m) => {
    if (name) m.name = name;
    if (projectId === null) delete m.projectId;
    else if (typeof projectId === "string") {
      m.projectId = projectId;
      setWorkspace(m, ws);
    }
    if (share) ({ share: m.share, oldToken } = patchShare(m.share, share));
    if (typeof body?.finished === "boolean") m.done = { finished: body.finished, at: Date.now() };
  });
  if (!meta) return c.json({ error: "Not found" }, 404);
  if (oldToken) await rm(linkPath(oldToken), { force: true });
  if (meta.share) await writeFile(linkPath(meta.share.token), meta.id);
  if (name) await syncLibrary(meta.id);
  return c.json(publicAsset(meta, true));
});

// POST /api/review/:id/stop → { ok }: the video's versions being processed end now as Stopped; the uploaded files stay
reviewApp.post("/:id/stop", async (c) => {
  const v = await viewer(c);
  if (!v?.manage) return c.json({ error: "Not found" }, 404);
  await stopProcessing(v.meta.id);
  return c.json({ ok: true });
});

reviewApp.post("/:id/retry", async (c) => {
  const v = await viewer(c);
  if (!v?.manage) return c.json({ error: "Not found" }, 404);
  if (!(await retryProcessing(v.meta.id))) return c.json({ error: "Still stopping, try again in a moment", code: "conflict" }, 409);
  return c.json({ ok: true });
});

reviewApp.delete("/assets/:id", async (c) => {
  const v = await viewer(c);
  if (!v?.manage) return c.json({ error: "Not found" }, 404);
  await trashAsset(v.meta.id);
  return c.json({ ok: true });
});

/** Into the trash as it is; its share link stops working until it's restored. */
async function trashAsset(id: string): Promise<void> {
  for (const [key, child] of children) if (key.startsWith(`${id}/`)) child.kill("SIGKILL");
  await withLock(id, async () => {
    const meta = await readMeta(id);
    if (!meta) return;
    if (meta.share) await rm(linkPath(meta.share.token), { force: true });
    await mkdir(path.join(ROOT, "trash"), { recursive: true });
    await rename(assetDir(id), trashDir(id));
    await writeJson(path.join(trashDir(id), "meta.json"), { ...meta, deletedAt: Date.now() });
  });
  await syncLibrary(id);
}

// ---------- trash ----------

async function readTrashed(id: string): Promise<Meta | null> {
  if (!UUID.test(id)) return null;
  try {
    return JSON.parse(await readFile(path.join(trashDir(id), "meta.json"), "utf-8")) as Meta;
  } catch {
    return null;
  }
}

async function trashedFor(c: Context<{ Variables: AuthVars }>): Promise<Meta | null> {
  const m = await readTrashed(c.req.param("id") ?? "");
  const user = c.get("user");
  return m && (m.owner === user.username || user.role === "admin") ? m : null;
}

reviewApp.get("/trash", async (c) => {
  const user = c.get("user");
  const ids = await readdir(path.join(ROOT, "trash")).catch(() => [] as string[]);
  const here = await inWorkspace(user.username);
  const metas = (await Promise.all(ids.map(readTrashed))).filter(
    (m): m is Meta => !!m && m.owner === user.username && here.video(m),
  );
  metas.sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0));
  return c.json(metas.map((m) => ({ ...publicAsset(m, true), deletedAt: m.deletedAt })));
});

reviewApp.get("/trash/:id/thumb", async (c) => {
  const m = await trashedFor(c);
  const v = m?.versions.at(-1);
  if (!m || !v) return c.json({ error: "Not found" }, 404);
  return sendFile(c, path.join(trashDir(m.id), `v${v.n}`, "thumb.jpg"), "image/jpeg");
});

reviewApp.post("/trash/:id/restore", async (c) => {
  const m = await trashedFor(c);
  if (!m) return c.json({ error: "Not found" }, 404);
  const restored = await withLock(m.id, async () => {
    if (existsSync(assetDir(m.id))) return false;
    await rename(trashDir(m.id), assetDir(m.id));
    delete m.deletedAt;
    m.updatedAt = Date.now();
    await writeJson(metaPath(m.id), m);
    if (m.share) await writeFile(linkPath(m.share.token), m.id);
    for (const x of m.versions) if (x.status === "processing") enqueue(m.id, x.n);
    return true;
  });
  if (!restored) return c.json({ error: "Already restored" }, 409);
  await syncLibrary(m.id);
  return c.json(publicAsset(m, true));
});

reviewApp.delete("/trash/:id", async (c) => {
  const m = await trashedFor(c);
  if (!m) return c.json({ error: "Not found" }, 404);
  await withLock(m.id, () => rm(trashDir(m.id), { recursive: true, force: true }));
  await syncLibrary(m.id);
  return c.json({ ok: true });
});

/** How long a deleted video stays in the trash (Settings → Storage says it). */
export const REVIEW_TRASH_DAYS = TRASH_DAYS;
/** Empty on Settings → Storage: the deleted videos in `ids` go for good now, the way the trash's own delete does it. */
export async function emptyReviewTrash(ids: string[]): Promise<void> {
  for (const id of ids) {
    if (!(await readTrashed(id))) continue;
    await withLock(id, () => rm(trashDir(id), { recursive: true, force: true }));
    await syncLibrary(id);
  }
}

/** The trash empties itself after TRASH_DAYS; an upload nobody resumed goes after UPLOAD_DAYS. */
async function purgeTrash(): Promise<void> {
  const cutoff = Date.now() - TRASH_DAYS * 86_400_000;
  for (const id of await readdir(path.join(ROOT, "trash")).catch(() => [] as string[])) {
    const m = await readTrashed(id);
    if (m && (m.deletedAt ?? 0) < cutoff) {
      await withLock(id, () => rm(trashDir(id), { recursive: true, force: true }));
      await syncLibrary(id);
    }
  }
  const stale = Date.now() - UPLOAD_DAYS * 86_400_000;
  for (const uid of await readdir(path.join(ROOT, "uploads")).catch(() => [] as string[])) {
    const st = await stat(uploadDir(uid)).catch(() => null);
    if (UUID.test(uid) && st && st.mtimeMs < stale) {
      const relay = (await readUploadState<UploadInit>(uploadDir(uid)))?.relay;
      if (relay) await pluginRelay(relay.id)?.abandon(relay.vid).catch(() => {});
      await rm(uploadDir(uid), { recursive: true, force: true });
    }
  }
}
void purgeTrash().catch(() => {});
setInterval(() => void purgeTrash().catch(() => {}), 6 * 3600_000).unref();

/** Retention (api/retention.ts): delete the videos it picks (a comment counts as a change), trash included, then
 *  their owners' folders left empty. The library drops each one (syncLibrary). */
export async function purgeExpiredReview(expired: Expired): Promise<void> {
  for (const m of await allMetas()) {
    const commented = (await stat(commentsPath(m.id)).catch(() => null))?.mtimeMs ?? 0;
    if (expired(m.owner, Math.max(m.updatedAt, commented))) await purgeVideo(m);
  }
  for (const id of await readdir(path.join(ROOT, "trash")).catch(() => [] as string[])) {
    const m = await readTrashed(id);
    if (m && expired(m.owner, m.deletedAt ?? m.updatedAt)) {
      await withLock(id, () => rm(trashDir(id), { recursive: true, force: true }));
      await syncLibrary(id);
    }
  }
  const filed = new Set((await allMetas()).map((m) => m.projectId));
  const gone = (p: Project) => !filed.has(p.id) && expired(p.owner, p.createdAt);
  if (!(await readProjects()).some(gone)) return;
  const removed = await updateProjects((list) => {
    const out = list.filter(gone);
    list.splice(0, list.length, ...list.filter((p) => !gone(p)));
    return out;
  });
  for (const p of removed) if (p.share) await rm(linkPath(p.share.token), { force: true });
}

/** A video out of the trash, deleted for good: its work stops, its share link and files go, and the library drops it. */
async function purgeVideo(m: Meta): Promise<void> {
  for (const [key, child] of children) if (key.startsWith(`${m.id}/`)) child.kill("SIGKILL");
  await withLock(m.id, async () => {
    if (m.share) await rm(linkPath(m.share.token), { force: true });
    await rm(assetDir(m.id), { recursive: true, force: true });
  });
  await syncLibrary(m.id);
}

/**
 * The owner's Review videos in a workspace being deleted (lib/workspace-delete.ts), the trash too: a filed video is in its
 * folder's workspace. `drop` deletes them for good, with every inbox's notes about them and the owner's notes of that
 * workspace (a Workshop reply, an AI Editor edit), so no other workspace's bell shows them.
 */
export async function workspaceVideos(owner: string, has: (ws?: string) => boolean): Promise<{ n: number; drop: () => Promise<void> }> {
  const folders = new Map((await readProjects()).map((p) => [p.id, p.workspace]));
  const trashed = await Promise.all((await readdir(path.join(ROOT, "trash")).catch(() => [] as string[])).map(readTrashed));
  const live = (await allMetas()).filter((m) => m.owner === owner && has(videoWorkspace(m, folders)));
  const binned = trashed.filter((m): m is Meta => !!m && m.owner === owner && has(videoWorkspace(m, folders)));
  return {
    n: live.length + binned.length,
    drop: async () => {
      for (const m of live) await purgeVideo(m);
      await emptyReviewTrash(binned.map((m) => m.id));
      const ids = new Set([...live, ...binned].map((m) => m.id));
      for (const f of await readdir(path.join(ROOT, "notifications")).catch(() => [] as string[])) {
        const user = f.slice(0, -5);
        const gone = (x: Note) => ids.has(x.assetId) || (user === owner && !!x.workspace && has(x.workspace));
        if (f.endsWith(".json")) await updateInbox(user, (list) => void list.splice(0, list.length, ...list.filter((x) => !gone(x))));
      }
    },
  };
}

/** The owner's Review folders in a workspace being deleted, with their share links (their videos are workspaceVideos'). */
export async function workspaceFolders(owner: string, has: (ws?: string) => boolean): Promise<{ n: number; drop: () => Promise<void> }> {
  const ids = new Set((await readProjects()).filter((p) => p.owner === owner && has(p.workspace)).map((p) => p.id));
  return {
    n: ids.size,
    drop: async () => {
      const gone = await updateProjects((list) => {
        const out = list.filter((p) => ids.has(p.id));
        list.splice(0, list.length, ...list.filter((p) => !ids.has(p.id)));
        return out;
      });
      for (const p of gone) if (p.share) await rm(linkPath(p.share.token), { force: true });
    },
  };
}

// ---------- stacks: drop a video on another, or break one apart ----------

/** Files are moving or being read: no stacking until it's done. */
const processing = (m: Meta) =>
  m.versions.some((x) => x.status === "processing");

/** Two assets' locks, always in id order so crossing moves can't deadlock. Plug-ins use it to move versions between two videos.
 *  Not re-entrant: inside `fn`, never call what takes one of these locks again (updateMeta, addVersion, trashAsset…). */
export function withReviewLocks<T>(a: string, b: string, fn: () => Promise<T>): Promise<T> {
  const [x, y] = [a, b].sort();
  return withLock(x, () => withLock(y, fn));
}

/** Rename folders in order; on failure the ones already moved go back. */
async function moveDirs(moves: [string, string][]): Promise<void> {
  const done: [string, string][] = [];
  try {
    for (const [a, b] of moves) {
      await rename(a, b);
      done.push([a, b]);
    }
  } catch (e) {
    for (const [a, b] of done.reverse()) await rename(b, a).catch(() => {});
    throw e;
  }
}

/** `from`'s versions go on top of this stack, comments and Caption Studio
 *  links with them, and the stack takes its name (the top one leads, like
 *  Frame.io); `from` (and its share link) is gone after. */
reviewApp.post("/assets/:id/stack", async (c) => {
  const v = await viewer(c);
  const body = (await c.req.json().catch(() => null)) as { from?: unknown } | null;
  const fromId = typeof body?.from === "string" ? body.from : "";
  if (!v?.manage || !UUID.test(fromId) || fromId === v.meta.id) return c.json({ error: "Not found" }, 404);
  const toId = v.meta.id;
  // Both locks are held: read and write the files directly, never updateMeta.
  const result = await withReviewLocks(toId, fromId, async () => {
    const [to, from] = await Promise.all([readMeta(toId), readMeta(fromId)]);
    if (!to || !from || from.owner !== to.owner) return 404 as const;
    if (processing(to) || processing(from)) return 409 as const;
    let top = Math.max(0, ...to.versions.map((x) => x.n));
    const renumber = new Map(from.versions.map((x) => [x.n, ++top]));
    await moveDirs(from.versions.map((x) => [versionDir(fromId, x.n), versionDir(toId, renumber.get(x.n)!)]));
    const moved = (await readComments(fromId)).flatMap((cm) =>
      renumber.has(cm.version) ? [{ ...cm, version: renumber.get(cm.version)! }] : [],
    );
    await writeJson(commentsPath(toId), [...(await readComments(toId)), ...moved]);
    to.versions.push(
      ...from.versions.map((x) => ({
        ...x,
        n: renumber.get(x.n)!,
        madeFrom: x.madeFrom && renumber.get(x.madeFrom),
      })),
    );
    to.name = from.name;
    to.updatedAt = Date.now();
    await writeJson(metaPath(toId), to);
    if (from.share) await rm(linkPath(from.share.token), { force: true });
    await rm(assetDir(fromId), { recursive: true, force: true });
    return to;
  });
  if (result === 404) return c.json({ error: "Not found" }, 404);
  if (result === 409) return c.json({ error: "Wait until both videos are ready" }, 409);
  await syncLibrary(toId, fromId); // the versions move over first, then the emptied video goes
  return c.json(publicAsset(result, true));
});

/** Folder moves that put `order` (version numbers, V1 first) at V1..Vk,
 *  through temporary names so a swap can't land on a folder still in use. */
function renumberMoves(id: string, order: number[]): [string, string][] {
  const moving = order.flatMap((n, i) => (n === i + 1 ? [] : [[n, i + 1]]));
  return [
    ...moving.map(([n]): [string, string] => [versionDir(id, n), `${versionDir(id, n)}.moving`]),
    ...moving.map(([n, to]): [string, string] => [`${versionDir(id, n)}.moving`, versionDir(id, to)]),
  ];
}

/** Write a stack back as `order` (version numbers, V1 first), its folders
 *  already moved by renumberMoves. Comments on versions that left are
 *  dropped here. The top one leads: when it changes, so does the name. */
async function saveOrder(meta: Meta, comments: Comment[], order: number[]): Promise<Meta> {
  const to = new Map(order.map((n, i) => [n, i + 1]));
  const top = meta.versions.find((x) => x.n === order.at(-1))!;
  if (top !== meta.versions.at(-1)) meta.name = assetName(top.name);
  meta.versions = order.map((n) => {
    const x = meta.versions.find((y) => y.n === n)!;
    return { ...x, n: to.get(n)!, madeFrom: x.madeFrom && to.get(x.madeFrom) };
  });
  meta.updatedAt = Date.now();
  const kept = comments.flatMap((cm) => (to.has(cm.version) ? [{ ...cm, version: to.get(cm.version)! }] : []));
  await writeJson(commentsPath(meta.id), kept);
  await writeJson(metaPath(meta.id), meta);
  return meta;
}

/** Reorder a stack: `order` is every version number, V1 first. */
reviewApp.post("/assets/:id/order", async (c) => {
  const v = await viewer(c);
  const body = (await c.req.json().catch(() => null)) as { order?: unknown } | null;
  if (!v?.manage) return c.json({ error: "Not found" }, 404);
  const order = Array.isArray(body?.order) ? body.order.map(Number) : [];
  const id = v.meta.id;
  const result = await withLock(id, async () => {
    const meta = await readMeta(id);
    if (!meta) return 404 as const;
    const have = new Set(meta.versions.map((x) => x.n));
    if (order.length !== have.size || new Set(order).size !== order.length || !order.every((n) => have.has(n))) {
      return 400 as const;
    }
    if (processing(meta)) return 409 as const;
    await moveDirs(renumberMoves(id, order));
    return saveOrder(meta, await readComments(id), order);
  });
  if (result === 404) return c.json({ error: "Not found" }, 404);
  if (result === 400) return c.json({ error: "Send every version once" }, 400);
  if (result === 409) return c.json({ error: "Wait until every version is ready" }, 409);
  await syncLibrary(id);
  return c.json(publicAsset(result, true));
});

/** Take version `n` out of the stack as its own video, or without `n` break
 *  the whole stack apart. The stack keeps its status and share link; each
 *  video that leaves is named after its file, comments and all. */
reviewApp.post("/assets/:id/unstack", async (c) => {
  const v = await viewer(c);
  const body = (await c.req.json().catch(() => null)) as { n?: unknown } | null;
  if (!v?.manage) return c.json({ error: "Not found" }, 404);
  const id = v.meta.id;
  let made: string[] = [];
  const result = await withLock(id, async () => {
    const meta = await readMeta(id);
    if (!meta) return 404 as const;
    if (processing(meta)) return 409 as const;
    const out = body?.n == null ? meta.versions.slice(1) : meta.versions.filter((x) => x.n === Number(body.n));
    const order = meta.versions.filter((x) => !out.includes(x)).map((x) => x.n);
    if (!out.length || !order.length) return meta;
    const split = out.map((x) => ({ version: x, id: randomUUID() }));
    made = split.map((s) => s.id);
    try {
      for (const s of split) await mkdir(assetDir(s.id));
      await moveDirs([
        ...split.map((s): [string, string] => [versionDir(id, s.version.n), versionDir(s.id, 1)]),
        ...renumberMoves(id, order),
      ]);
    } catch (e) {
      for (const s of split) await rm(assetDir(s.id), { recursive: true, force: true });
      throw e;
    }
    const comments = await readComments(id);
    const now = Date.now();
    for (const s of split) {
      await writeJson(
        commentsPath(s.id),
        comments.filter((cm) => cm.version === s.version.n).map((cm) => ({ ...cm, version: 1 })),
      );
      await writeJson(metaPath(s.id), {
        id: s.id,
        name: assetName(s.version.name),
        owner: meta.owner,
        ...(meta.projectId ? { projectId: meta.projectId } : {}),
        ...(meta.workspace ? { workspace: meta.workspace } : {}),
        versions: [{ ...s.version, n: 1, madeFrom: undefined }],
        approval: { status: "none" },
        createdAt: now,
        updatedAt: now,
      } satisfies Meta);
    }
    return saveOrder(meta, comments, order);
  });
  if (result === 404) return c.json({ error: "Not found" }, 404);
  if (result === 409) return c.json({ error: "Wait until every version is ready" }, 409);
  await syncLibrary(...made, id);
  return c.json(publicAsset(result, true));
});

// ---------- captioned versions ----------

/** Mark a version as captioned (burned in) and link the version without captions it was made from. */
reviewApp.patch("/assets/:id/v/:n", async (c) => {
  const v = await viewer(c);
  if (!v?.manage) return c.json({ error: "Not found" }, 404);
  const n = Number(c.req.param("n"));
  const body = (await c.req.json().catch(() => null)) as { captioned?: unknown; madeFrom?: unknown } | null;
  let error = "";
  const meta = await updateMeta(v.meta.id, (m) => {
    const ver = m.versions.find((x) => x.n === n);
    if (!ver) return void (error = "Not found");
    const from = body?.madeFrom == null ? undefined : m.versions.find((x) => x.n === Number(body.madeFrom));
    if (body?.madeFrom != null && (!from || from.n === n || from.captioned)) {
      return void (error = "Pick a version without captions");
    }
    if (typeof body?.captioned === "boolean") ver.captioned = body.captioned || undefined;
    ver.madeFrom = ver.captioned ? from?.n : undefined;
    // a captioned version can't be another's version without captions
    if (ver.captioned) for (const x of m.versions) if (x.madeFrom === n) x.madeFrom = undefined;
  });
  if (error || !meta) return c.json({ error: error || "Not found" }, error === "Not found" || !meta ? 404 : 400);
  return c.json(publicAsset(meta, true));
});

export const REMOVED = { error: "This version's video was deleted to save space" } as const;

/** Versions before n whose files can go once n is the one being captioned:
 *  not the version without captions a kept version was made from, not still
 *  processing, not already cleared. */
export function clearableBefore(versions: Version[], n: number): Version[] {
  const kept = new Set(versions.filter((x) => x.n >= n).map((x) => x.madeFrom));
  return versions.filter((x) => x.n < n && !x.removed && x.status !== "processing" && !kept.has(x.n));
}

/** Delete the video files of the versions before n (their thumbnails and
 *  comments stay): after a round of review, the earlier renders aren't needed. */
reviewApp.post("/assets/:id/v/:n/clear-earlier", async (c) => {
  const v = await viewer(c);
  const n = Number(c.req.param("n"));
  if (!v?.manage || !v.meta.versions.some((x) => x.n === n)) return c.json({ error: "Not found" }, 404);
  let freed = 0;
  const meta = await withLock(v.meta.id, async () => {
    const m = await readMeta(v.meta.id);
    if (!m) return null;
    for (const x of clearableBefore(m.versions, n)) {
      // the library's links go first, or the files would stay on disk through them
      if (x.versionId) await unlinkFromLibrary(x.versionId).catch((e) => console.error(`[review] library ${m.id}:`, e));
      for (const f of [sourcePath(m.id, x.n), proxyPath(m.id, x.n)]) {
        const st = await stat(f).catch(() => null);
        // a file hard-linked into Caption Studio stays there, so it frees nothing
        if (st?.nlink === 1) freed += st.size;
        await rm(f, { force: true });
      }
      await rm(path.join(versionDir(m.id, x.n), "stems"), { recursive: true, force: true });
      x.removed = Date.now();
    }
    m.updatedAt = Date.now();
    await writeJson(metaPath(m.id), m);
    return m;
  });
  if (!meta) return c.json({ error: "Not found" }, 404);
  await syncLibrary(meta.id);
  return c.json({ asset: publicAsset(meta, true), freed });
});

// ---------- projects (folders) ----------

reviewApp.get("/projects", async (c) => {
  const user = c.get("user");
  const here = await inWorkspace(user.username);
  return c.json((await readProjects()).filter((p) => p.owner === user.username && here.folder(p)));
});

reviewApp.post("/projects", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { name?: unknown } | null;
  const name = cleanText(body?.name, 160);
  if (!name) return c.json({ error: "Name the project first" }, 400);
  const user = c.get("user");
  const workspace = await currentWorkspaceId(user);
  const project: Project = { id: randomUUID(), name, owner: user.username, ...(workspace ? { workspace } : {}), createdAt: Date.now() };
  await updateProjects((list) => list.push(project));
  return c.json(project);
});

reviewApp.patch("/projects/:pid", async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    name?: unknown;
    share?: { enabled?: unknown; download?: unknown; reset?: unknown };
  } | null;
  const name = cleanText(body?.name, 160);
  const user = c.get("user");
  const pid = c.req.param("pid");
  if (body?.share?.enabled === true || body?.share?.download === true) {
    const p = (await readProjects()).find((x) => x.id === pid && x.owner === user.username);
    for (const m of p ? (await allMetas()).filter((m) => m.projectId === pid && m.owner === user.username) : [])
      if (await keepsLinksOff(m, user.username, p!.workspace)) return c.json({ error: NOT_BLURRED_SHARE }, 409);
  }
  let oldToken: string | undefined;
  const project = await updateProjects((list) => {
    const p = list.find((x) => x.id === c.req.param("pid") && x.owner === user.username);
    if (p && name) p.name = name;
    if (p && body?.share) ({ share: p.share, oldToken } = patchShare(p.share, body.share));
    return p;
  });
  if (!project) return c.json({ error: "Not found" }, 404);
  if (oldToken) await rm(linkPath(oldToken), { force: true });
  if (project.share) await writeFile(linkPath(project.share.token), PROJECT_LINK + project.id);
  return c.json(project);
});

/** Deleting a project takes its videos to the trash with it. */
reviewApp.delete("/projects/:pid", async (c) => {
  const pid = c.req.param("pid");
  const user = c.get("user");
  const gone = await updateProjects((list) => {
    const i = list.findIndex((x) => x.id === pid && x.owner === user.username);
    return i >= 0 ? list.splice(i, 1)[0] : null;
  });
  if (!gone) return c.json({ error: "Not found" }, 404);
  if (gone.share) await rm(linkPath(gone.share.token), { force: true });
  for (const m of await allMetas()) {
    if (m.projectId === pid && m.owner === user.username) await trashAsset(m.id);
  }
  return c.json({ ok: true });
});

// ---------- notifications ----------

interface Note {
  id: string;
  /** producing / delivered: a freelancer on a Workshop share link; workshop: a Content Workshop reply finished; waiting: an
   * AI Editor edit still waits for the Media Library (editor/index.ts) */
  kind: "comment" | "reply" | "approved" | "changes" | "version" | "producing" | "delivered" | "workshop" | "failed" | "ready" | "waiting";
  /** Who did it, as shown. */
  by: string;
  assetId: string;
  name: string;
  text?: string;
  /** Where this user opens it: their library, else a share link. */
  href: string;
  at: number;
  read?: boolean;
  /** The workspace of what it is about (the bell shows the current workspace's); none on a note from before. */
  workspace?: string;
  /** What it is about, the same for the same thing told again (a version filed, a job's failure): it is told once. */
  key?: string;
}

const INBOX_CAP = 100;

async function readInbox(user: string): Promise<Note[]> {
  try {
    return JSON.parse(await readFile(inboxPath(user), "utf-8")) as Note[];
  } catch {
    return [];
  }
}

function updateInbox(user: string, fn: (list: Note[]) => void): Promise<void> {
  return withLock(`inbox:${user}`, async () => {
    const list = await readInbox(user);
    fn(list);
    await mkdir(path.dirname(inboxPath(user)), { recursive: true });
    await writeJson(inboxPath(user), list.slice(0, INBOX_CAP));
  });
}

/** How long the same failure or wait, unread, is not told again: a restart, a sweep or a retry tells it once a day at most. */
const SAME_NOTE_MS = 24 * 3600_000;

/**
 * Adds a note unless the same thing (`key`) is in the inbox already: a cut filed again, a restart or a sweep telling the
 * same failure. A filed cut is told once; anything else again once the last one was read or a day old. Whether it was added.
 */
async function addNote(user: string, note: Omit<Note, "id" | "at">): Promise<boolean> {
  let added = false;
  await updateInbox(user, (list) => {
    if (note.key && list.some((x) => x.key === note.key && (note.kind === "ready" || (!x.read && Date.now() - x.at < SAME_NOTE_MS)))) return;
    list.unshift({ id: randomUUID(), ...note, at: Date.now() });
    added = true;
  });
  return added;
}

async function openPath(user: string, m: Meta): Promise<string | null> {
  if (user === m.owner || findUser(user)?.role === "admin") return `/review/${m.id}`;
  if (m.share?.enabled) return `/r/${m.share.token}`;
  const p = m.projectId ? (await readProjects()).find((x) => x.id === m.projectId) : undefined;
  return p?.share?.enabled ? `/rp/${p.share.token}/${m.id}` : null;
}

/** A new version of a video, told to the people who commented on it: the page's upload says it, and so does a file added as the next version from the assistant's chat. */
export const notifyNewVersion = (m: Meta, by: string, n: number): Promise<void> => notify(m, { name: by, user: by }, { kind: "version", text: `V${n}`, query: `?v=${n}` });

/** Tell the owner and every signed-in person who commented on this video,
 *  except whoever did it. Never fails the request that triggered it. */
async function notify(
  m: Meta,
  actor: { name: string; user?: string },
  note: { kind: Note["kind"]; text?: string; query?: string },
): Promise<void> {
  try {
    const people = new Set([m.owner, ...(await readComments(m.id)).flatMap((x) => (x.user ? [x.user] : []))]);
    if (actor.user) people.delete(actor.user);
    const workspace = await workspaceOfVideo(m);
    for (const user of people) {
      const href = USERNAME_RE.test(user) ? await openPath(user, m) : null;
      if (!href) continue;
      await updateInbox(user, (list) => {
        list.unshift({
          id: randomUUID(),
          kind: note.kind,
          by: actor.name,
          assetId: m.id,
          name: m.name,
          ...(note.text ? { text: note.text.slice(0, 140) } : {}),
          href: href + (note.query ?? ""),
          at: Date.now(),
          ...(workspace ? { workspace } : {}),
        });
      });
    }
  } catch {
    /* a missed notification is not worth a failed comment */
  }
}

/** A freelancer on a Content Workshop share link started or delivered, a Workshop reply finished, or a job failed: tell the owner. */
export async function notifyWorkshopOwner(owner: string, note: { kind: "producing" | "delivered" | "workshop" | "failed" | "waiting"; by: string; name: string; text?: string; href: string; ref: string; workspace?: string }): Promise<void> {
  if (!USERNAME_RE.test(owner)) return;
  const text = note.text?.slice(0, 140);
  const added = await addNote(owner, { kind: note.kind, by: note.by, assetId: note.ref, name: note.name, ...(text ? { text } : {}), href: note.href,
    ...(note.workspace ? { workspace: note.workspace } : {}),
    // a failure or a wait a sweep or a restart can tell again; a reply or a delivery is new each time
    ...(note.kind === "failed" || note.kind === "waiting" ? { key: `${note.kind}:${note.ref}:${text ?? ""}` } : {}) }).catch(() => true); // no inbox: the phone still hears it
  // the notes that wait on the owner (a job failed, an edit waits, a final came in) reach their phones too; once, as the note
  const kind = note.kind === "failed" ? "failed" : note.kind === "waiting" ? "go" : note.kind === "delivered" ? "final" : null;
  if (kind && added) emitEvent("waiting", { owner, kind, title: note.name, headline: note.text || (kind === "final" ? `${note.by} delivered` : "Failed"), path: note.href, ...(note.workspace ? { workspace: note.workspace } : {}) });
}

/** Sets a video's approval. With `only`, the move happens only when the video is in that status now. */
export function setApproval(id: string, status: Approval, by: string, only?: Approval): Promise<Meta | null> {
  return updateMeta(id, (m) => {
    if (only && m.approval.status !== only) return;
    if (!canMove(APPROVAL_MOVES, m.approval.status, status)) return;
    m.approval = { status, by, at: Date.now(), of: m.versions.at(-1)?.createdAt };
  });
}

/**
 * The user's project with this name, made when missing. Spaces, case and punctuation don't count. With a workspace,
 * one in that workspace; without, any (a heartbeat's call has no window), and one made is the request's workspace's.
 */
export async function projectNamed(owner: string, name: string, workspace?: string): Promise<string> {
  const key = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const ws = workspace ?? (await currentWorkspaceId({ username: owner } as SessionUser));
  const keep = workspace ? await inProjectOf({ username: owner } as SessionUser, workspace) : null;
  return updateProjects((list) => {
    const found = list.find((p) => p.owner === owner && key(p.name) === key(name) && (!keep || keep(p.workspace)));
    if (found) return found.id;
    const project: Project = { id: randomUUID(), name, owner, ...(ws ? { workspace: ws } : {}), createdAt: Date.now() };
    list.push(project);
    return project.id;
  });
}

/** Adds the reply and resolve marks to a version's comments. Returns how many were resolved. */
export function answerComments(
  assetId: string,
  version: number,
  author: string,
  answers: { id: string; reply: string; resolve: boolean }[],
): Promise<number> {
  return updateComments(assetId, (list) => {
    let done = 0;
    for (const a of answers) {
      const cm = list.find((x) => x.id === a.id && !x.parentId);
      if (!cm) continue;
      if (a.reply.trim()) {
        list.push({ id: randomUUID(), version, parentId: cm.id, text: a.reply.trim().slice(0, 4000), author, createdAt: Date.now() });
      }
      if (a.resolve && !cm.resolved) {
        cm.resolved = true;
        done++;
      }
    }
    return done;
  });
}

/** The reference looks a comment names: the ones uploaded to this version, as base64 JPEGs. */
export async function refLooks(assetId: string, n: number, refs: Ref[] = []) {
  const looks = await Promise.all(
    refs.map(async (r) => {
      const jpeg = await readFile(path.join(refsDir(assetId, n), `${r.id}.jpg`)).catch(() => null);
      return jpeg ? [{ name: r.name, kind: r.kind, image: jpeg.toString("base64") }] : [];
    }),
  );
  return looks.flat();
}

/** Tells the owner a version is ready for review (only the owner: nobody else has seen it yet), once per version:
 *  `about.key` names it (an edit's draft), else the newest version's number. `about.name`: what it is called where it
 *  is told (an edit's own name), in place of the video's file name. */
export async function notifyReady(id: string, by: string, text: string, about: { name?: string; key?: string } = {}): Promise<void> {
  const m = await readMeta(id);
  if (!m || !USERNAME_RE.test(m.owner)) return;
  const workspace = await workspaceOfVideo(m);
  await addNote(m.owner, { kind: "ready", by, assetId: m.id, name: about.name || m.name, text: text.slice(0, 140), href: `/review/${m.id}`,
    ...(workspace ? { workspace } : {}), key: `ready:${m.id}:${about.key ?? `v${m.versions.at(-1)?.n ?? 0}`}` }).catch(() => {});
}

/** The owner's videos marked Needs review: the home page's to-do list. */
export async function waitingFor(owner: string): Promise<{ asset: string; name: string; project?: string; at: number }[]> {
  const projects = new Map((await readProjects()).map((p) => [p.id, p.name]));
  const here = await inWorkspace(owner);
  return (await allMetas())
    .filter((m) => m.owner === owner && here.video(m) && !m.deletedAt && m.approval.status === "needs_review")
    .sort((a, b) => (b.approval.at ?? b.updatedAt) - (a.approval.at ?? a.updatedAt))
    .map((m) => ({ asset: m.id, name: m.name, ...(m.projectId && projects.get(m.projectId) ? { project: projects.get(m.projectId) } : {}),
      at: m.approval.at ?? m.updatedAt }));
}

/**
 * The inbox of the workspace the person is in (owner, 2026-11-16: "It should be the current workspace"): the app's header,
 * else the one they picked last (the Mac app's badge). A note from before notes named one goes by its video's.
 */
async function inboxHere(user: SessionUser): Promise<Note[]> {
  const list = await readInbox(user.username);
  const keep = await inCurrentWorkspace(user);
  if (!keep) return list;
  const folders = new Map((await readProjects()).map((p) => [p.id, p.workspace]));
  const old = new Map<string, string | undefined>();
  for (const x of list) {
    if (x.workspace || old.has(x.assetId)) continue;
    const m = (await readMeta(x.assetId)) ?? (await readTrashed(x.assetId));
    old.set(x.assetId, m ? videoWorkspace(m, folders) : undefined);
  }
  return list.filter((x) => keep(x.workspace ?? old.get(x.assetId)));
}

reviewApp.get("/notifications", async (c) => {
  const list = await inboxHere(c.get("user"));
  return c.json(
    { items: list.slice(0, 50), unread: list.filter((x) => !x.read).length },
    200,
    { "Cache-Control": "no-store" },
  );
});

/** Mark `ids` read, or every note of the workspace the person is in when no ids are given. */
reviewApp.post("/notifications/read", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { ids?: unknown } | null;
  const ids = Array.isArray(body?.ids) ? new Set(body.ids) : new Set((await inboxHere(c.get("user"))).map((x) => x.id));
  await updateInbox(c.get("user").username, (list) => {
    for (const x of list) if (ids.has(x.id)) x.read = true;
  });
  return c.json({ ok: true });
});

// ---------- a project's share link: every video filed in it ----------

reviewApp.get("/p/:token", async (c) => {
  const project = await sharedProject(c.req.param("token"));
  if (!project) return c.json({ error: "Not found" }, 404);
  const blur = await blurFacesIn(project.owner, project.workspace);
  const metas = (await allMetas()).filter((m) => m.projectId === project.id && m.owner === project.owner && (!blur || !showsUnblurred(m)));
  metas.sort((a, b) => b.updatedAt - a.updatedAt);
  return c.json(
    { name: project.name, assets: metas.map((m) => publicAsset(m, false, project.share!.download)) },
    200,
    { "Cache-Control": "no-store" },
  );
});

// ---------- shared routes: owner (/assets/:id), a video's link (/s/:token),
// a project's link (/p/:token/a/:id) ----------

for (const base of ["/assets/:id", "/s/:token", "/p/:token/a/:id"]) {
  // a reviewer's comment or approval on a link: the owner's open screens follow (the writer's own are told by the
  // /api middleware)
  if (base !== "/assets/:id") {
    reviewApp.use(`${base}/*`, async (c, next) => {
      await next();
      if (c.req.method === "GET" || c.res.status < 200 || c.res.status >= 300) return;
      const owner = (await viewer(c))?.meta.owner;
      if (owner && owner !== c.get("user")?.username) announce(owner, "review");
    });
  }
  reviewApp.get(base, async (c) => {
    const v = await viewer(c);
    if (!v) return c.json({ error: "Not found" }, 404);
    const comments = await readComments(v.meta.id);
    // an AI reading with the access key (Authorization), or a chat card asking where its cut's file is (?quiet), marks nothing seen
    const owner = v.manage && v.user === v.meta.owner && !c.req.header("authorization") && c.req.query("quiet") === undefined;
    const newest = Math.max(0, ...comments.map((x) => x.createdAt));
    if (owner && newest > (v.meta.seenAt ?? 0)) {
      await updateMeta(v.meta.id, (m) => {
        m.seenAt = newest;
      });
    }
    // the owner opened the newest version: it leaves Waiting on you on every device (a newer version brings it back)
    const ready = v.meta.versions.filter((x) => x.status === "ready" && !x.removed).at(-1)?.n ?? 0;
    if (owner && ready > (v.meta.looked ?? 0)) {
      const m = await updateMeta(v.meta.id, (m) => {
        m.looked = ready;
      });
      if (m) {
        v.meta.looked = ready;
        announce(m.owner, "review");
      }
    }
    return c.json(
      {
        asset: publicAsset(v.meta, v.manage, v.download),
        comments: comments.map((cm) => publicComment(v, cm)),
        manage: v.manage,
        user: v.user ?? null,
      },
      200,
      { "Cache-Control": "no-store" },
    );
  });

  // a version's timeline, for the strip under the player (the same visibility as its video)
  reviewApp.get(`${base}/v/:n/timeline`, async (c) => {
    const v = await viewer(c);
    const version = v?.meta.versions.find((x) => x.n === Number(c.req.param("n")));
    const view = version?.timelineFile && (await fileTimeline(v!.meta.id, version));
    return view ? c.json(view) : c.json({ error: "Not found" }, 404);
  });

  // a version's sound in parts (attachStems), for the player's voice controls: as its video is seen
  reviewApp.get(`${base}/v/:n/stems/:file`, async (c) => {
    const v = await viewer(c);
    const n = Number(c.req.param("n"));
    const version = v?.meta.versions.find((x) => x.n === n);
    const file = c.req.param("file");
    if (!v || !version?.stems || !STEM_FILE.test(file)) return c.json({ error: "Not found" }, 404);
    const seen = version.blurred || (c.req.param("token") === undefined && version.asFilmed);
    if (!v.manage && !seen && (await blurFacesIn(v.meta.owner, v.meta.workspace))) return c.json({ error: "Not found" }, 404);
    if (version.removed) return c.json(REMOVED, 410);
    return sendFile(c, path.join(versionDir(v.meta.id, n), "stems", file), "audio/mp4");
  });

  reviewApp.get(`${base}/v/:n/:file{play|thumb|download}`, async (c) => {
    const v = await viewer(c);
    const n = Number(c.req.param("n"));
    const version = v?.meta.versions.find((x) => x.n === n);
    if (!v || !version) return c.json({ error: "Not found" }, 404);
    // under Blur faces nothing of a version a viewer may not see goes, a removed one's still included: on a share link a
    // version not filed as blurred, for a teammate one neither blurred nor as filmed (viewer)
    const seen = version.blurred || (c.req.param("token") === undefined && version.asFilmed);
    if (!v.manage && !seen && (await blurFacesIn(v.meta.owner, v.meta.workspace))) return c.json({ error: "Not found" }, 404);
    const id = v.meta.id;
    const file = c.req.param("file");
    // a thumb is made once per version and its address carries the version's createdAt (src/lib/review.ts mediaUrl). Kept
    // for good only by its managers: a teammate's copy is asked for again, as Blur faces may hide it later (the Mac app's
    // ThumbCache.keeps reads this)
    if (file === "thumb") return sendFile(c, thumbPath(id, n), "image/jpeg", undefined, v.manage && c.req.query("c") ? "private, max-age=31536000, immutable" : undefined);
    if (version.removed) return c.json(REMOVED, 410);
    if (file === "download") {
      if (!v.download) return c.json({ error: "Downloads are off" }, 403);
      const ext = path.extname(version.name).slice(0, 6) || ".mp4";
      const base = safeName(path.basename(version.name, path.extname(version.name)));
      return sendFile(c, sourcePath(id, n), version.mime, `${base}${ext}`);
    }
    if (version.status !== "ready") return c.json({ error: "Not ready" }, 409);
    const [src, type] = playFile(id, version);
    // its playback copy once it is pushed (a plug-in's CDN), else this server streams it (lib/play-copies.ts)
    return (await playCopy(c, copyName(id, version), src, type)) ?? sendFile(c, src, type);
  });

  /** The frame a comment is on (?c=<comment>, its drawing painted in) or at ?t=
   *  seconds, as a JPEG ?w= wide: how an AI sees what the feedback points at. */
  reviewApp.get(`${base}/v/:n/frame`, async (c) => {
    const v = await viewer(c);
    const n = Number(c.req.param("n"));
    const version = v?.meta.versions.find((x) => x.n === n);
    if (!v || !version) return c.json({ error: "Not found" }, 404);
    if (version.removed) return c.json(REMOVED, 410);
    if (version.status !== "ready") return c.json({ error: "Not ready" }, 409);
    const cid = c.req.query("c");
    const cm = cid ? (await readComments(v.meta.id)).find((x) => x.id === cid && x.version === n) : undefined;
    if (cid && !cm) return c.json({ error: "No such comment on this version" }, 404);
    const t = cleanTime(cm ? cm.t : c.req.query("t"), version.duration);
    if (t === undefined) return c.json({ error: "Which moment? Give c= a timed comment, or t= seconds" }, 400);
    const w = Math.round(Math.min(1080, Math.max(160, Number(c.req.query("w")) || 540)) / 2) * 2;
    // a frame or so before the end: seeking past the last frame yields nothing
    const at = Math.max(0, Math.min(t, version.duration - 1 / (version.fps || 25)));
    const key = createHash("sha256").update(JSON.stringify([at, w, cm?.drawing ?? null])).digest("hex").slice(0, 20);
    const out = path.join(versionDir(v.meta.id, n), "frames", `${key}.jpg`);
    if (!existsSync(out)) {
      if (framesBusy >= FRAMES_AT_ONCE) return c.json({ error: "Busy, try again in a moment" }, 503);
      framesBusy++;
      try {
        const input: FrameInput = { src: sourcePath(v.meta.id, n), out, at, width: w, strokes: cm?.drawing, ...(version.local ? { paths: { src: version.local }, sizes: { src: version.bytes } } : {}) };
        const got = await startFrame(`${v.meta.id}/${n}/${key}`, v.meta, input);
        if (got.state === "queued") return c.json({ waiting: true, line: got.line ?? null }, 202);
      } catch (e) {
        return c.json({ error: `Couldn't read that frame: ${(e as Error).message.slice(0, 200)}` }, 500);
      } finally {
        framesBusy--;
      }
    }
    const jpeg = await readFile(out).catch(() => null);
    if (!jpeg) return c.json({ error: "Not ready" }, 409);
    return c.body(new Uint8Array(jpeg), 200, { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=60" });
  });

  /** A reference (an image or a video, ≤ 50 MB: boot.ts's body cap) for the
   *  comment being written, raw body, ?name= its file name; the comment
   *  names it when it's sent. */
  reviewApp.post(`${base}/v/:n/refs`, async (c) => {
    const v = await viewer(c);
    const n = Number(c.req.param("n"));
    if (!v || !v.meta.versions.some((x) => x.n === n)) return c.json({ error: "Not found" }, 404);
    const mime = (c.req.header("content-type") ?? "").split(";")[0].trim().toLowerCase();
    // never SVG: it would run scripts when opened from this origin
    const kind = mime.includes("svg") ? null : mime.startsWith("video/") || mime === "image/gif" ? "video" : mime.startsWith("image/") ? "image" : null;
    if (!kind) return c.json({ error: "Attach an image or a video" }, 415);
    const dir = refsDir(v.meta.id, n);
    await mkdir(dir, { recursive: true });
    if ((await readdir(dir)).filter((f) => f.endsWith(".json")).length >= REFS_PER_VERSION) {
      return c.json({ error: "This version has too many references" }, 400);
    }
    const ref: Ref = { id: randomUUID(), name: cleanText(c.req.query("name"), 120) || "reference", mime, bytes: 0, kind };
    const file = path.join(dir, ref.id);
    try {
      await writeBody(c, file);
      ref.bytes = (await stat(file)).size;
      await startFrame(`${v.meta.id}/${n}/refs/${ref.id}`, v.meta, { look: kind, src: file, out: `${file}.jpg` });
    } catch {
      await rm(file, { force: true });
      return c.json({ error: "Could not read that file as an image or a video" }, 400);
    }
    await writeJson(`${file}.json`, ref);
    return c.json(ref, 201);
  });

  /** A reference as uploaded (`file`) or as an AI reads it (`look`, a JPEG). */
  reviewApp.get(`${base}/v/:n/refs/:rid/:file{file|look}`, async (c) => {
    const v = await viewer(c);
    const n = Number(c.req.param("n"));
    const rid = c.req.param("rid");
    if (!v || !Number.isInteger(n) || !UUID.test(rid)) return c.json({ error: "Not found" }, 404);
    const file = path.join(refsDir(v.meta.id, n), rid);
    if (c.req.param("file") === "look") {
      const { taskFor, taskWaitLine } = await tasks();
      const t = existsSync(`${file}.jpg`) ? undefined : taskFor(FRAME, `${v.meta.id}/${n}/refs/${rid}`);
      if (t?.state === "queued" || t?.state === "running") return c.json({ waiting: true, line: taskWaitLine(t) ?? null }, 202);
      return sendFile(c, `${file}.jpg`, "image/jpeg");
    }
    const ref = await readFile(`${file}.json`, "utf-8").then((s) => JSON.parse(s) as Ref, () => null);
    return ref ? sendFile(c, file, ref.mime) : c.json({ error: "Not found" }, 404);
  });

  reviewApp.post(`${base}/comments`, async (c) => {
    const v = await viewer(c);
    if (!v) return c.json({ error: "Not found" }, 404);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const text = cleanText(body?.text, 4000);
    const drawing = cleanDrawing(body?.drawing);
    // data a plug-in attaches (e.g. timeline edits): kept as sent, for managers only
    const plugins = body?.plugins as Record<string, unknown> | undefined;
    const pluginsWhy = payloadError(plugins);
    if (pluginsWhy) return c.json({ error: pluginsWhy }, 400);
    if (plugins !== undefined && !v.manage) return c.json({ error: "Only a manager can send that" }, 403);
    const parentId = typeof body?.parentId === "string" ? body.parentId : undefined;
    const version = v.meta.versions.find((x) => x.n === Number(body?.version));
    if (!version) return c.json({ error: "Unknown version" }, 400);
    const refs = parentId ? [] : await cleanRefs(v.meta.id, version.n, body?.refs);
    // plug-in data rides only on a top-level comment (a reply keeps none of it), so it doesn't count as a reply's text
    if (!text && !drawing && !refs.length && !(plugins && !parentId)) return c.json({ error: "Write a comment first" }, 400);
    const author = v.user ?? cleanText(body?.author, 60);
    if (!author) return c.json({ error: "Add your name first" }, 400);
    if (!v.user && (!v.guestKey || v.guestKey.length < 16)) {
      return c.json({ error: "Missing reviewer key" }, 400);
    }
    const t = parentId ? undefined : cleanTime(body?.t, version.duration);
    // a timeline item: only on a top-level comment of a version that has a timeline
    const anchor = parentId || !(version.edit || version.timelineFile) ? undefined : cleanAnchor(body?.anchor);
    const anchors = anchor && Array.isArray(body?.anchors)
      ? (body.anchors as unknown[]).slice(0, 50).map(cleanAnchor).filter((a): a is Anchor => !!a) : [];
    const tEnd = t === undefined ? undefined : cleanTime(body?.tEnd, version.duration);
    const cm: Comment = {
      id: randomUUID(),
      version: version.n,
      ...(parentId ? { parentId } : {}),
      ...(t !== undefined ? { t } : {}),
      ...(tEnd !== undefined && tEnd > t! ? { tEnd } : {}),
      text,
      author,
      ...(v.user ? { user: v.user } : { guestKey: v.guestKey }),
      ...(drawing && !parentId ? { drawing } : {}),
      ...(refs.length ? { refs } : {}),
      ...(plugins && !parentId ? { plugins } : {}),
      ...(anchor ? { anchor } : {}),
      ...(anchors.length > 1 ? { anchors } : {}),
      createdAt: Date.now(),
    };
    const error = await updateComments(v.meta.id, (list) => {
      if (list.length >= 5000) return "This video has too many comments";
      if (parentId && !list.some((x) => x.id === parentId && !x.parentId)) {
        return "That comment is gone";
      }
      list.push(cm);
      return null;
    });
    if (error) return c.json({ error }, 400);
    await notify(v.meta, { name: author, user: v.user }, {
      kind: parentId ? "reply" : "comment",
      text: text || (drawing ? "Drew on the frame" : plugins ? "Sent changes to the edit" : "Added a reference"),
      query: `?v=${version.n}&c=${parentId ?? cm.id}`,
    });
    return c.json(publicComment(v, cm));
  });

  reviewApp.patch(`${base}/comments/:cid`, async (c) => {
    const v = await viewer(c);
    if (!v) return c.json({ error: "Not found" }, 404);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    // the AI access key (Authorization) may mark feedback done, never rewrite it
    if (c.req.header("authorization") && body?.text !== undefined) {
      return c.json({ error: "The AI access key can only resolve comments" }, 403);
    }
    const cid = c.req.param("cid");
    const result = await updateComments(v.meta.id, (list) => {
      const cm = list.find((x) => x.id === cid);
      if (!cm) return 404 as const;
      const mine = isAuthor(v, cm);
      if (typeof body?.resolved === "boolean") {
        if (!v.manage && !mine) return 403 as const;
        cm.resolved = body.resolved;
      }
      const text = cleanText(body?.text, 4000);
      if (text && text !== cm.text) {
        if (!mine) return 403 as const;
        cm.text = text;
        cm.editedAt = Date.now();
      }
      return cm;
    });
    if (result === 404) return c.json({ error: "Not found" }, 404);
    if (result === 403) return c.json({ error: "Only its author can change this comment" }, 403);
    return c.json(publicComment(v, result));
  });

  reviewApp.delete(`${base}/comments/:cid`, async (c) => {
    const v = await viewer(c);
    if (!v) return c.json({ error: "Not found" }, 404);
    const cid = c.req.param("cid");
    const gone: Comment[] = [];
    const status = await updateComments(v.meta.id, (list): 200 | 403 | 404 => {
      const cm = list.find((x) => x.id === cid);
      if (!cm) return 404;
      if (!v.manage && !isAuthor(v, cm)) return 403;
      // a thread goes with its first comment
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].id === cid || list[i].parentId === cid) gone.push(...list.splice(i, 1));
      }
      return 200;
    });
    if (status !== 200) {
      return c.json({ error: status === 403 ? "Only its author can change this comment" : "Not found" }, status);
    }
    // its references go with it
    for (const cm of gone) {
      for (const r of cm.refs ?? []) {
        for (const f of [r.id, `${r.id}.jpg`, `${r.id}.json`]) await rm(path.join(refsDir(v.meta.id, cm.version), f), { force: true });
      }
    }
    return c.json({ ok: true });
  });

  reviewApp.post(`${base}/approval`, async (c) => {
    const v = await viewer(c);
    if (!v) return c.json({ error: "Not found" }, 404);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const status = APPROVALS.find((a) => a === body?.status);
    const by = v.user ?? cleanText(body?.author, 60);
    if (!status || (!v.manage && !REVIEWER_APPROVALS.includes(status)) || !by) {
      return c.json({ error: "Invalid status" }, 400);
    }
    // a person's own choice, so any status from any other: APPROVAL_MOVES holds back only what the app sets by itself (setApproval);
    // a cut with unblurred faces is approved only by its owner, as filmed (asFilmed: the page asked AS_FILMED_ASK)
    let refused: [string, 403 | 409, string] | undefined;
    // `version`: the one the press was about (a chat's ready line); an approval is the newest version's, so an older one is refused
    const asked = typeof body?.version === "number" ? body.version : undefined;
    let n = 0;
    const meta = await updateMeta(v.meta.id, (m) => {
      n = m.versions.at(-1)?.n ?? 0;
      if (asked !== undefined && asked !== n) return void (refused = [NOT_NEWEST, 409, "not_newest"]);
      if (status === "approved" && waitsOnBlur(m)) {
        if (!v.user || v.user !== m.owner) return void (refused = [AS_FILMED_OWNER, 403, "owner_only"]);
        if (body?.asFilmed !== true) return void (refused = [AS_FILMED_ASK, 409, "not_blurred"]);
        m.versions.at(-1)!.approvedAsFilmed = { by: v.user, at: Date.now() };
      }
      m.approval = { status, by, at: Date.now(), of: m.versions.at(-1)?.createdAt };
    });
    if (refused) return c.json({ error: refused[0], code: refused[2] }, refused[1]);
    if (!meta) return c.json({ error: "Not found" }, 404);
    if (status === "approved") {
      const turn = jobTurn(c.req.header("authorization"));
      const words = typeof body?.words === "string" ? body.words : "";
      emitEvent("review.finished", { asset: meta.id, owner: meta.owner, by: v.user ?? "", key: !!c.req.header("authorization"), ...(turn && words ? { turn, words } : {}) });
      emitEvent("review.approved", { asset: meta.id, owner: meta.owner, by: v.user ?? "", n });
    }
    if (status === "changes") emitEvent("review.changes", { asset: meta.id, owner: meta.owner, by });
    // a Rejected video's playback copies go at once (the server's files stay)
    if (status === "rejected") void sweepPlayCopies([`review/${meta.id}/`]).catch((e) => console.error("[review] playback copies:", e));
    if (status === "approved" || status === "changes") {
      await notify(meta, { name: by, user: v.user }, { kind: status });
    }
    // an owner's or admin's Approve puts the newest version in Finals (owner, 2026-11-19); a reviewer's only says it is good,
    // and a pass cut's (`next`) starts the next pass: it is not finished. The approval stands whatever Finals answers: the
    // answer goes back with it. Undo leaves the piece in Finals.
    const newest = meta.versions.at(-1);   // the one an approval is about
    // an owner with the Media Library off has no Finals: the approval says nothing about them
    const owner = findUser(meta.owner);
    const finals = status === "approved" && v.manage && newest && !newest.next && (!owner || mayUse(owner, "media"))
      ? await versionToFinals(meta, newest).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }))
      : undefined;
    return c.json({ ...publicAsset(meta, v.manage, v.download), ...(finals ? { finals: "error" in finals ? { error: finals.error } : finals } : {}) });
  });
}
