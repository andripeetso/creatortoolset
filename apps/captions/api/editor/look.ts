import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { isLocalSource, isStillSource, trackIdsOf, type Item, type Timeline, type TimelineSource } from "../../contracts/editor";
import type { Device } from "../../contracts/providers";
import { ffmpegCommand } from "../ffmpeg-runtime";
import { offOf } from "../lib/balance";
import { isOnline, isThisMachine, listDevices } from "../lib/devices";
import { env } from "../lib/env";
import { homeOf } from "../library/access";
import { libraryDb, playOf } from "../library/db";
import { clock } from "../library/look";
import { ffmpegSlot } from "../library/media/run";
import { isStillFile, type FrameInput } from "../work/tasks/review";
import { shotFrames } from "./critique";
import { alphaDecoderArgs, localFiles } from "./preview";
import { fileFor, foldersOf, type FileRow } from "./reach";
import { ownerOf, readDraft, readEdit, type EditMeta } from "./store";

/**
 * What the viewer sees at chosen times of a draft's current timeline, as labelled contact sheets, without a full render:
 * each frame is cut straight from its source (the library's original or proxy, a paired computer's local file, or a card
 * in the edit's folder) by the review-frame task, so it runs where startTask places it (the server when its video work is
 * on for the edit's workspace, else one of the asker's computers). Picture rule: V2..V9 over V1, skipping disabled items,
 * hidden tracks, and audio-only sources; active transparent overlays (WebM VP9+alpha / RGBA stills) are extracted as RGBA
 * PNGs and composited onto the tiles. Sheets are built here from the small JPEGs + overlay PNGs.
 */

/** Frames per sheet and the most frames a call makes by default (a sheet of 4 across, 6 down). */
const COLS = 4;
const PER_SHEET = 24;
export const LOOK_MAX = PER_SHEET;
/** Maximum concurrent frame extractions per lookAt call. */
const LOOK_CONCURRENCY = 4;
/** A tile's picture, in pixels, fitted inside a square */
const TILE = 256;
/** The label bar above each tile, in pixels */
const BAR = 20;
/** Waiting for frames stops here, under an MCP tool call's ~55 s limit; what is made by then is returned */
export const LOOK_BUDGET_MS = 45_000;
const OVERLAY_FRAME_TIMEOUT_MS = 15_000;

export interface LookTile {
  t: number;
  /** the timeline item the viewer sees at t: its track and record frame (V1:45, V2:120), or `gap` where nothing plays */
  key: string;
  label: string;
}

export interface LookResult {
  /** contact sheets, JPEG as base64 */
  images: string[];
  tiles: LookTile[];
  note?: string;
  /** honest disclosures when active transforms, grades, or overlays are not composited in raw source stills */
  notes?: string[];
}

const hasPicture = (s: TimelineSource | undefined): boolean => !!s && s.mediaKind !== "audio" && s.w > 0 && s.h > 0;
const isAudioOnly = (s: TimelineSource | undefined): boolean => !!s && (s.mediaKind === "audio" || s.w === 0 || s.h === 0);

type ItemHit = { key: string; src: string; inS: number; item: Item };

function itemHit(tl: Timeline, track: string, item: Item, f: number): ItemHit {
  const src = tl.sources[item.src];
  const sfps = src?.fps || tl.fps;
  let inS: number;
  if (isStillSource(src)) {
    inS = 0;
  } else {
    const baseS = item.in / sfps;
    const speed = typeof item.speed === "number" && Number.isFinite(item.speed) && item.speed > 0 ? item.speed : 1;
    const elapsedS = item.freeze ? 0 : ((f - item.rec) / tl.fps) * speed;
    inS = Math.max(0, baseS + elapsedS);
    if (src && typeof src.dur === "number" && src.dur > 0) {
      const maxS = Math.max(0, (src.dur - 1) / sfps);
      inS = Math.min(inS, maxS);
    }
  }
  return { key: `${track}:${item.rec}`, src: item.src, inS, item };
}

function visibleItemAt(
  tl: Timeline,
  t: number,
): (ItemHit & { overlays?: string[]; overlayItems?: Item[]; overlayHits?: ItemHit[] }) | undefined {
  // the frame the time is in; the epsilon keeps a frame's own time (f / fps) from floating just under f
  const f = Math.floor(t * tl.fps + 1e-6);
  const videoTracks = trackIdsOf(tl.tracks, "V").reverse();
  const alphaHits: ItemHit[] = [];
  for (const track of videoTracks) {
    const tr = tl.tracks[track];
    if (!tr || tr.hidden) continue;
    const item = tr.items.find((i) => {
      if (i.enabled === false) return false;
      if (i.rec > f || f >= i.rec + i.len) return false;
      const src = tl.sources[i.src];
      if (track !== "V1" && !hasPicture(src)) return false;
      if (track === "V1" && isAudioOnly(src)) return false;
      return true;
    });
    if (!item) continue;
    const hit = itemHit(tl, track, item, f);
    if (tl.sources[item.src]?.alpha) {
      alphaHits.push(hit);
      continue;
    }
    if (!alphaHits.length) return hit;
    const ordered = [...alphaHits].reverse();
    return { ...hit, overlays: ordered.map((h) => h.key), overlayItems: ordered.map((h) => h.item), overlayHits: ordered };
  }
  if (!alphaHits.length) return undefined;
  const ordered = [...alphaHits].reverse();
  const base = ordered[0]!;
  const rest = ordered.slice(1);
  return rest.length
    ? { ...base, overlays: rest.map((h) => h.key), overlayItems: rest.map((h) => h.item), overlayHits: rest }
    : base;
}

/** The timeline item the viewer sees at `t` seconds: highest opaque V2..V9 over V1 (walking past alpha overlays, which are recorded in `overlays`), or an alpha overlay itself over a gap; undefined where nothing plays. */
export function visibleAt(tl: Timeline, t: number): { key: string; src: string; inS: number; overlays?: string[] } | undefined {
  const v = visibleItemAt(tl, t);
  return v ? { key: v.key, src: v.src, inS: v.inS, ...(v.overlays?.length ? { overlays: v.overlays } : {}) } : undefined;
}

/** Disclosures when sampled visible items or the cut carry transforms, grades, or overlays omitted by raw source stills. */
export function lookNotes(
  tl: Timeline,
  items: Item[],
  edit?: Pick<EditMeta, "bundle"> | null,
  opts?: { uncompositedOverlays?: boolean },
): string[] {
  const active: string[] = [];
  const hasTransform = items.some(
    (it) =>
      (typeof it.zoom === "number" && it.zoom !== 1) ||
      (typeof it.pan === "number" && it.pan !== 0) ||
      (typeof it.tilt === "number" && it.tilt !== 0) ||
      it.crop !== undefined ||
      (Array.isArray(it.path) && it.path.length > 0) ||
      it.focus !== undefined ||
      it.frame !== undefined ||
      (Array.isArray(it.split) && it.split.length > 0) ||
      (Array.isArray(it.fx) && it.fx.length > 0),
  );
  if (hasTransform) active.push("zoom/reframe/crop");
  const hasGrade =
    items.some((it) => Boolean((it as Item & { grade?: unknown }).grade)) ||
    Boolean(edit?.bundle?.grade && edit.bundle.grade !== "none");
  if (hasGrade) active.push("colour grade");
  if (tl.plan) active.push("plan text overlays");
  if (opts?.uncompositedOverlays !== false && items.some((it) => Boolean(tl.sources[it.src]?.alpha))) {
    active.push("transparent overlays");
  }
  if (!active.length) return [];
  return [`Raw source frames: active ${active.join(", ")} are not composited in quick look.`];
}

/** `n` of `xs` spread evenly across it, in order (all of them when there are no more than `n`). */
export function spreadTimes(xs: number[], n: number): number[] {
  if (xs.length <= n) return xs;
  const k = Math.max(1, n);
  return Array.from({ length: k }, (_, i) => xs[k === 1 ? 0 : Math.round((i * (xs.length - 1)) / (k - 1))]!);
}

/** The times a look checks by default: two frames of each shot the viewer sees (shotFrames), spread to at most `max`. */
export function lookTimes(tl: Timeline, max = LOOK_MAX): number[] {
  const edgeSet = new Set<number>();
  for (const tid of trackIdsOf(tl.tracks, "V")) {
    const tr = tl.tracks[tid];
    if (!tr || tr.hidden) continue;
    for (const i of tr.items) {
      if (i.enabled === false || i.len <= 0) continue;
      if (tid === "V1" ? isAudioOnly(tl.sources[i.src]) : !hasPicture(tl.sources[i.src])) continue;
      edgeSet.add(i.rec);
      edgeSet.add(i.rec + i.len);
    }
  }
  const edges = [...edgeSet].sort((a, b) => a - b);
  const shots: { start: number; end: number; sig: string; at: number; dur: number }[] = [];
  for (let k = 0; k + 1 < edges.length; k++) {
    const a = edges[k]!;
    const b = edges[k + 1]!;
    const v = visibleItemAt(tl, (a + 0.5) / tl.fps);
    if (!v) continue;
    const sig = `${v.key}|${v.overlays?.join(",") ?? ""}`;
    const prev = shots.at(-1);
    if (prev && prev.end === a && prev.sig === sig) {
      prev.end = b;
      prev.dur = (b - prev.start) / tl.fps;
      continue;
    }
    shots.push({ start: a, end: b, sig, at: a / tl.fps, dur: (b - a) / tl.fps });
  }
  // unrounded: a time rounded to ms can fall just before its frame (at 30 fps, 10 frames → 0.333 s → frame 9)
  const frames = shotFrames({ fps: tl.fps, shots });
  return spreadTimes(
    frames.map((f) => f / tl.fps),
    max,
  );
}

/** A tile's label: its time, the item it shows (track:record), the clip it is (name at its clock; a card is marked), and any active alpha overlays above it. */
export function tileLabel(tl: Timeline, t: number, v: ReturnType<typeof visibleAt>): string {
  const head = `${t.toFixed(2)} s`;
  if (!v) return `${head} · gap`;
  const s = tl.sources[v.src];
  const over = v.overlays?.length ? ` + overlay ${v.overlays.join(", ")}` : "";
  return `${head} · ${v.key} · ${s?.name ?? v.src} at ${clock(v.inS)}${s?.file ? " · card" : ""}${over}`;
}

/** Extracts one RGBA PNG frame from a local alpha overlay file (WebM VP9+alpha or RGBA image) scaled inside TILE × TILE. */
export function extractOverlayPng(
  file: string,
  inS: number,
  still: boolean,
  signal?: AbortSignal,
  deadline = Date.now() + OVERLAY_FRAME_TIMEOUT_MS,
): Promise<Buffer> {
  if (signal?.aborted) return Promise.reject(new Error("Aborted"));
  if (deadline - Date.now() <= 0) return Promise.reject(new Error("Timed out"));
  const isStill = isStillFile(file, still);
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    ...alphaDecoderArgs({ alpha: true }, file),
    ...(isStill ? [] : ["-ss", String(Math.max(0, inS))]),
    "-i",
    file,
    "-frames:v",
    "1",
    "-vf",
    `scale=${TILE}:${TILE}:force_original_aspect_ratio=decrease`,
    "-f",
    "image2pipe",
    "-vcodec",
    "png",
    "-pix_fmt",
    "rgba",
    "pipe:1",
  ];
  return ffmpegSlot(
    () =>
      new Promise<Buffer>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("Aborted"));
          return;
        }
        const remain = Math.min(OVERLAY_FRAME_TIMEOUT_MS, deadline - Date.now());
        if (remain <= 0) {
          reject(new Error("Timed out"));
          return;
        }
        const p = spawn(ffmpegCommand(), args);
        const out: Buffer[] = [];
        let err = "";
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          fn();
        };
        const kill = () => {
          try {
            p.kill("SIGKILL");
          } catch {
            /* already exited */
          }
        };
        const onAbort = () => {
          kill();
          finish(() => reject(new Error("Aborted")));
        };
        const timer = setTimeout(() => {
          kill();
          finish(() => reject(new Error(`ffmpeg overlay extract timed out after ${remain}ms`)));
        }, remain);
        timer.unref?.();
        signal?.addEventListener("abort", onAbort, { once: true });
        p.stdout.on("data", (d: Buffer) => out.push(d));
        p.stderr.on("data", (d) => (err = (err + d.toString()).slice(-2000)));
        p.on("error", (e) => finish(() => reject(e)));
        p.on("close", (code) =>
          finish(() => {
            const buf = Buffer.concat(out);
            if (code === 0 && buf.length > 0) resolve(buf);
            else reject(new Error(err || `ffmpeg ${code}`));
          }),
        );
      }),
    true,
  );
}

/** Draws labelled tiles in sheets of up to 24, as base64 JPEG; a tile without a picture is grey, a gap black. Any RGBA overlay PNGs are composited bottom-to-top onto the tile picture, preserving aspect ratio inside the timeline frame box when provided. */
export async function sheetsOf(
  cells: { label: string; jpg?: Buffer; overlays?: Buffer[]; gap?: boolean }[],
  frame?: { width: number; height: number },
): Promise<string[]> {
  // loaded here: a native package the server bundle leaves outside (package.json "build"); a missing one fails only this tool
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const out: string[] = [];
  const hasFrame = Boolean(frame && frame.width > 0 && frame.height > 0);
  const fk = hasFrame ? Math.min(TILE / frame!.width, TILE / frame!.height) : 1;
  const fw = hasFrame ? frame!.width * fk : TILE;
  const fh = hasFrame ? frame!.height * fk : TILE;
  for (let s = 0; s < cells.length; s += PER_SHEET) {
    const part = cells.slice(s, s + PER_SHEET);
    const rows = Math.ceil(part.length / COLS);
    const canvas = createCanvas(COLS * TILE, rows * (TILE + BAR));
    const g = canvas.getContext("2d");
    g.fillStyle = "#ffffff";
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.font = "13px sans-serif";
    const drawFitted = (img: Awaited<ReturnType<typeof loadImage>>, bx: number, by: number, bw: number, bh: number) => {
      const k = Math.min(bw / img.width, bh / img.height);
      const w = img.width * k;
      const h = img.height * k;
      g.drawImage(img, bx + (bw - w) / 2, by + (bh - h) / 2, w, h);
    };
    for (const [i, c] of part.entries()) {
      const x = (i % COLS) * TILE;
      const y = Math.floor(i / COLS) * (TILE + BAR);
      const hasPictureBuf = Boolean(c.jpg || c.overlays?.length);
      g.fillStyle = c.gap || hasPictureBuf ? "#000000" : "#444444";
      g.fillRect(x, y + BAR, TILE, TILE);
      const fx = x + (TILE - fw) / 2;
      const fy = y + BAR + (TILE - fh) / 2;
      if (c.jpg) drawFitted(await loadImage(c.jpg), fx, fy, fw, fh);
      if (c.overlays?.length) {
        for (const ovBuf of c.overlays) {
          drawFitted(await loadImage(ovBuf), fx, fy, fw, fh);
        }
      }
      g.save();
      g.beginPath();
      g.rect(x, y, TILE, BAR);
      g.clip();
      g.fillStyle = "#000000";
      g.fillRect(x, y, TILE, BAR);
      g.fillStyle = "#ffffff";
      g.fillText(c.label, x + 4, y + 14);
      g.restore();
    }
    out.push((await canvas.encode("jpeg", 82)).toString("base64"));
  }
  return out;
}

interface SourceTarget {
  src: string;
  still: boolean;
  clipId?: string;
  versionId?: string;
  device?: string;
  paths?: { src?: string };
}

/** Runs `fn` over `items` with at most `limit` in flight at once, preserving order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Waits for a queued computer task up to `ms`, ending early if `signal` aborts. */
async function waitForTask(
  awaitTask: (id: number, ms: number) => Promise<"done" | "failed" | "waiting">,
  id: number,
  ms: number,
  signal?: AbortSignal,
): Promise<"done" | "failed" | "waiting"> {
  if (signal?.aborted) return "waiting";
  if (!signal) return awaitTask(id, ms);
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      awaitTask(id, ms),
      new Promise<"waiting">((resolve) => {
        onAbort = () => resolve("waiting");
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** Resolves a Mac-local-only clip (not on this server) to its clip/version ref and computer path so a paired Mac can extract it. */
function resolveMacTarget(
  id: string,
  s: TimelineSource | undefined,
  actor: string,
  edit: EditMeta | null,
  taskKindName: string,
  authorizePath: (rawPath: string, owner: string) => string | undefined,
  canTake: (d: Pick<Device, "id" | "work">, kind: string) => boolean,
): SourceTarget | undefined {
  const still = isStillSource(s);
  if (s && isLocalSource(s)) {
    if (!edit || actor !== ownerOf(edit) || !s.localPath) return undefined;
    const safe = authorizePath(s.localPath, actor);
    return safe ? { src: "", still, clipId: id, versionId: s.versionId || id, paths: { src: safe } } : undefined;
  }
  if (!s || s.file) return undefined;
  const play = playOf(id);
  const owner = edit ? ownerOf(edit) : actor;
  const row = libraryDb()
    .prepare(
      `SELECT v.id, v.source_key, v.source_path, v.mac_path, v.mac_device, v.probe, a.library_id,
         (SELECT storage_key FROM derivatives WHERE version_id = v.id AND kind = 'proxy') AS proxy
       FROM asset_versions v
       JOIN assets a ON a.id = v.asset_id
       JOIN libraries l ON l.id = a.library_id
       WHERE v.id = ? AND l.workspace_id = ?`,
    )
    .get(play, homeOf(owner)) as FileRow | undefined;
  if (!row) return undefined;
  const folders = foldersOf(actor);
  const off = offOf(actor);
  const on = listDevices(
    (d) => d.owner === actor && isOnline(d.id) && !off.has(d.id) && canTake(d, taskKindName),
  )
    .map((d) => ({ d, at: fileFor(row, d.id, folders, isThisMachine) }))
    .flatMap((x) => (x.at && "path" in x.at ? [{ device: x.d.id, path: x.at.path }] : []))[0];
  if (on) return { src: "", still, clipId: id, versionId: play, device: on.device, paths: { src: on.path } };
  if (row.mac_path && actor === owner) {
    return {
      src: "",
      still,
      clipId: id,
      versionId: play,
      ...(row.mac_device ? { device: row.mac_device } : {}),
      paths: { src: row.mac_path },
    };
  }
  return undefined;
}

/**
 * The look at a draft's current timeline: one review-frame task per frame (its source's file on the server, or its Mac-local
 * clip ref for a paired computer), run with bounded concurrency and waited for up to LOOK_BUDGET_MS in all; frames not made
 * by then, or whose footage cannot be reached, are left out and the note says which.
 */
export async function lookAt(
  editId: string,
  variant: string,
  opts: { times?: number[]; actor: string; max?: number; signal?: AbortSignal },
): Promise<LookResult> {
  const d = readDraft(editId, variant);
  if (!d) throw new Error(`Draft ${variant || "the versions"} first`);
  const edit = readEdit(editId);
  const workspace = edit?.projectId ?? null;
  const tl = d.timeline;
  const max = Math.max(1, Math.floor(opts.max ?? LOOK_MAX));
  const times = spreadTimes(
    (opts.times ?? lookTimes(tl, Infinity)).filter((t) => Number.isFinite(t) && t >= 0),
    max,
  );
  if (!times.length) return { images: [], tiles: [], note: "Nothing plays on the cut to look at" };
  const deadline = Date.now() + LOOK_BUDGET_MS;

  const { authorizedLocalPath, canTakeTask, startTask, awaitTask, dropTask } = await import("../work/tasks");
  const { REVIEW_FRAME } = await import("../work/tasks/review");
  const seen = times.map((t) => visibleItemAt(tl, t));

  // each footage's file on this server (originals, else proxies; a card in the edit's folder), or its paired-Mac ref
  const targets: Record<string, SourceTarget> = {};
  const why: string[] = [];
  const allSrcIds = new Set<string>();
  for (const v of seen) {
    if (!v) continue;
    allSrcIds.add(v.src);
    for (const ov of v.overlayHits ?? []) allSrcIds.add(ov.src);
  }
  for (const id of allSrcIds) {
    const s = tl.sources[id];
    try {
      const file = (await localFiles({ ...tl, sources: { [id]: s! } }, editId, true))[id]!;
      targets[id] = { src: file, still: isStillSource(s) };
    } catch (e) {
      const mac = resolveMacTarget(id, s, opts.actor, edit, REVIEW_FRAME, authorizedLocalPath, canTakeTask);
      if (mac) targets[id] = mac;
      else why.push(`${s?.name ?? id}: ${(e as Error).message.slice(0, 200)}`);
    }
  }

  let uncompositedOverlays = false;
  const made = await mapLimit(
    seen,
    LOOK_CONCURRENCY,
    async (v): Promise<{ jpg?: Buffer; overlays?: Buffer[]; gap?: boolean }> => {
      if (!v) return { gap: true };
      const hasAlpha = Boolean(v.overlayHits?.length || tl.sources[v.src]?.alpha);
      const failTile = (): Record<string, never> => {
        if (hasAlpha) uncompositedOverlays = true;
        return {};
      };
      if (opts.signal?.aborted) return failTile();
      const target = targets[v.src];
      if (!target) return failTile();
      const overlays: Buffer[] = [];
      let jpg: Buffer | undefined;

      // If the base item itself is an alpha overlay over a gap and sits locally on the server, decode with alpha onto black.
      if (tl.sources[v.src]?.alpha && target.src) {
        if (deadline - Date.now() > 0) {
          try {
            overlays.push(await extractOverlayPng(target.src, v.inS, target.still, opts.signal, deadline));
          } catch {
            uncompositedOverlays = true;
          }
        } else {
          uncompositedOverlays = true;
        }
      } else {
        // Mac-local alpha clip over a gap falls back to opaque JPEG via REVIEW_FRAME, losing alpha compositing
        if (tl.sources[v.src]?.alpha) uncompositedOverlays = true;
        const ref = `look:${randomUUID()}`;
        const dir = path.join(env.dataDir, "editor", "looks", ref.slice(5));
        const out = path.join(dir, "frame.jpg");
        try {
          const input: FrameInput = {
            at: Math.max(0, v.inS),
            width: TILE,
            src: target.src,
            out,
            ...(target.still ? { still: true } : {}),
            ...(target.clipId ? { clipId: target.clipId } : {}),
            ...(target.versionId ? { versionId: target.versionId } : {}),
            ...(target.device ? { device: target.device } : {}),
            ...(target.paths ? { paths: target.paths } : {}),
          };
          const r = await startTask<FrameInput, null>(REVIEW_FRAME, ref, opts.actor, workspace, input);
          if (r.state === "queued") {
            if (r.line || opts.signal?.aborted) return failTile();
            if ((await waitForTask(awaitTask, r.id, Math.max(0, deadline - Date.now()), opts.signal)) !== "done") return failTile();
          }
          if (opts.signal?.aborted) return failTile();
          jpg = await readFile(out);
        } catch {
          return failTile();
        } finally {
          dropTask(REVIEW_FRAME, ref);
          await rm(dir, { recursive: true, force: true });
        }
      }

      if (v.overlayHits?.length) {
        for (const ov of v.overlayHits) {
          if (opts.signal?.aborted) {
            uncompositedOverlays = true;
            break;
          }
          const ovTarget = targets[ov.src];
          if (!ovTarget?.src || deadline - Date.now() <= 0) {
            uncompositedOverlays = true;
            continue;
          }
          try {
            overlays.push(await extractOverlayPng(ovTarget.src, ov.inS, ovTarget.still, opts.signal, deadline));
          } catch {
            uncompositedOverlays = true;
          }
        }
      }

      return {
        ...(jpg ? { jpg } : {}),
        ...(overlays.length ? { overlays } : {}),
      };
    },
  );

  const tiles = times.map((t, k) => ({ t, key: seen[k]?.key ?? "gap", label: tileLabel(tl, t, seen[k]) }));
  const missed = made.filter((m) => !m.jpg && !m.overlays?.length && !m.gap).length;
  if (missed) why.push(`${missed} of ${times.length} frames not made in time (no computer or the server took them)`);
  const frame = tl.width > 0 && tl.height > 0 ? { width: tl.width, height: tl.height } : undefined;
  const images = await sheetsOf(
    tiles.map((tile, k) => ({ label: tile.label, jpg: made[k]!.jpg, overlays: made[k]!.overlays, gap: made[k]!.gap })),
    frame,
  );
  const notes = lookNotes(
    tl,
    seen.flatMap((v) => (v ? [v.item, ...(v.overlayItems ?? [])] : [])),
    edit,
    { uncompositedOverlays },
  );
  return {
    images,
    tiles,
    ...(why.length ? { note: why.join(". ") } : {}),
    ...(notes.length ? { notes } : {}),
  };
}
