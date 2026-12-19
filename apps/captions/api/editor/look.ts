import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { isLocalSource, isStillSource, trackIdsOf, type Item, type Key, type Timeline, type TimelineSource } from "../../contracts/editor";
import type { Device } from "../../contracts/providers";
import { offOf } from "../lib/balance";
import type { FrameInput } from "../work/tasks/review";
import { isOnline, isThisMachine, listDevices } from "../lib/devices";
import { env } from "../lib/env";
import { homeOf } from "../library/access";
import { libraryDb, playOf } from "../library/db";
import { clock } from "../library/look";
import { annotateLookJpeg, drawNormalizedGrid } from "../library/look-overlay";
import { runMediaTool } from "../library/media/run";
import { sourcePath } from "../review";
import { sampleShotFrames } from "./critique";
import { fillZoom, fitted, pathAt } from "./framing";
import { alphaDecoderArgs, edgeCropOf, extractOverlayPng, isOpaqueFullFrame, localFiles, previewFile, previewSigPath, timelineSignature, type EdgeCrop, type RenderItem, type TimelineSignatureOptions } from "./preview";
import { fileFor, foldersOf, type FileRow } from "./reach";
import { filedAs, gradeOf, ownerOf, readDraft, readEdit, type EditMeta } from "./store";
import { stemsFor } from "./voice-mix";

export { extractOverlayPng };

/**
 * What the viewer sees at chosen times of a draft's current timeline, as labelled contact sheets:
 * - First checks for a signature-verified composited MP4 (either the local `preview.mp4` whose sibling `.sig`
 *   matches `timelineSignature(draft.timeline)`, or a filed Review MP4 matching `filedAs`), extracting frames
 *   directly from the composited video so every overlay, grade, transition, and framing transform is exact.
 * - Otherwise (e.g. after a `render: false` staged edit mutated `draft.json`), never reads the stale MP4: falls
 *   back to source-clip extraction with accurate `framing.ts` FFmpeg filtergraph (`zoom`, `pan`, `tilt`, `crop`,
 *   `fit`, `focus`, `path`, `rot`, `flip`) and RGBA overlay compositing onto the tiles.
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
const LOCAL_FRAME_TIMEOUT_MS = 15_000;
const STILL_EXT = /\.(png|jpe?g|webp|gif|bmp|tiff?|avif|heic|heif)$/i;
const even = (x: number) => Math.max(2, Math.round(x / 2) * 2);

export interface LookTile {
  t: number;
  /** the timeline item the viewer sees at t: its track and record frame (V1:45, V2:120), or `gap` where nothing plays */
  key: string;
  label: string;
}

export interface LookResult {
  /** contact sheets (or individual high-res frames when `individual: true`), JPEG as base64 */
  images: string[];
  tiles: LookTile[];
  /** whether frames came from a signature-verified composited MP4 or staged source clips with framing applied */
  source?: "composited" | "staged_framed";
  /** true when `images` contains one high-res rendered frame per tile instead of packed contact sheets */
  individual?: boolean;
  note?: string;
  /** honest disclosures when active transforms, grades, or overlays are not composited in raw source stills */
  notes?: string[];
}

const hasPicture = (s: TimelineSource | undefined): boolean => !!s && s.mediaKind !== "audio" && s.w > 0 && s.h > 0;
const isAudioOnly = (s: TimelineSource | undefined): boolean => !!s && (s.mediaKind === "audio" || s.w === 0 || s.h === 0);

type ItemHit = { key: string; src: string; inS: number; elapsedS: number; item: Item };

function itemHit(tl: Timeline, track: string, item: Item, f: number): ItemHit {
  const src = tl.sources[item.src];
  const sfps = src?.fps || tl.fps;
  const speed = typeof item.speed === "number" && Number.isFinite(item.speed) && item.speed > 0 ? item.speed : 1;
  const elapsedS = item.freeze ? 0 : Math.max(0, ((f - item.rec) / tl.fps) * speed);
  let inS: number;
  if (isStillSource(src)) {
    inS = 0;
  } else {
    const baseS = item.in / sfps;
    inS = Math.max(0, baseS + elapsedS);
    if (src && typeof src.dur === "number" && src.dur > 0) {
      const maxS = Math.max(0, (src.dur - 1) / sfps);
      inS = Math.min(inS, maxS);
    }
  }
  return { key: `${track}:${item.rec}`, src: item.src, inS, elapsedS, item };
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
    if (track !== "V1" && !isOpaqueFullFrame(tl, item as RenderItem)) {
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
  opts?: { uncompositedOverlays?: boolean; uncompositedFraming?: boolean },
): string[] {
  const active: string[] = [];
  const hasFraming = items.some((it) => itemNeedsFraming(it));
  const hasUncompositedFx = items.some(
    (it) =>
      it.frame === "blur" ||
      it.frame === "letterbox" ||
      (Array.isArray(it.split) && it.split.length > 0) ||
      (Array.isArray(it.fx) && it.fx.length > 0),
  );
  if ((opts?.uncompositedFraming !== false && hasFraming) || hasUncompositedFx) {
    active.push("zoom/reframe/crop");
  }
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
  const { frames } = sampleShotFrames({ fps: tl.fps, shots }, max);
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

/** Draws labelled tiles in sheets of up to 24, as base64 JPEG; a tile without a picture is grey, a gap black. Any RGBA overlay PNGs are composited bottom-to-top onto the tile picture, preserving aspect ratio inside the timeline frame box when provided. */
export async function sheetsOf(
  cells: { label: string; jpg?: Buffer; overlays?: Buffer[]; gap?: boolean }[],
  frame?: { width: number; height: number },
  opts?: { grid?: boolean },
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
      if (opts?.grid && !c.gap && hasPictureBuf) {
        drawNormalizedGrid(g, fx, fy, fw, fh);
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

/** Whether an item carries spatial framing transforms that require a framing filtergraph in staged look fallback. */
export function itemNeedsFraming(item: Item): boolean {
  const it = item as RenderItem & { fit?: string };
  return (
    (typeof it.zoom === "number" && Number.isFinite(it.zoom) && Math.abs(it.zoom - 1) > 1e-4) ||
    (typeof it.pan === "number" && Number.isFinite(it.pan) && Math.abs(it.pan) > 1e-4) ||
    (typeof it.tilt === "number" && Number.isFinite(it.tilt) && Math.abs(it.tilt) > 1e-4) ||
    (typeof it.rot === "number" && Number.isFinite(it.rot) && Math.abs(it.rot) > 1e-3) ||
    Boolean(it.flip) ||
    it.crop !== undefined ||
    (Array.isArray(it.path) && it.path.length > 0) ||
    it.focus !== undefined ||
    it.frame !== undefined ||
    Boolean(it.fit) ||
    Boolean(it.keys && (it.keys.zoom?.length || it.keys.pan?.length || it.keys.tilt?.length || it.keys.rot?.length))
  );
}

function evalKeys(keys: Key[] | undefined, srcFrame: number, fallback: number): number {
  if (!keys?.length) return fallback;
  const sorted = [...keys].sort((a, b) => a[0] - b[0]);
  if (srcFrame <= sorted[0]![0]) return sorted[0]![1];
  const last = sorted[sorted.length - 1]!;
  if (srcFrame >= last[0]) return last[1];
  for (let i = 0; i < sorted.length - 1; i++) {
    const [f0, v0, ease] = sorted[i]!;
    const [f1, v1] = sorted[i + 1]!;
    if (srcFrame > f1) continue;
    if (ease === "hold" || f1 <= f0) return v0;
    const u = Math.max(0, Math.min(1, (srcFrame - f0) / (f1 - f0)));
    const curve = ease === "linear" ? u : u * u * (3 - 2 * u);
    return v0 + (v1 - v0) * curve;
  }
  return last[1];
}

/**
 * Builds an FFmpeg `-vf` filtergraph that applies an item's framing (`zoom`, `pan`, `tilt`, `crop`, `fit`/`frame`,
 * `focus`, `path`, `rot`, `flip`, and spatial `keys`) inside the timeline's `width × height` canvas scaled to fit
 * `tile × tile`, matching `framing.ts` and `preview.ts` `shotFilter`.
 */
export function framingFilter(
  tl: Timeline,
  item: Item,
  elapsedS = 0,
  opts: { tile?: number; clear?: boolean } = {},
): string {
  const it = item as RenderItem & { fit?: string };
  const src = tl.sources[it.src];
  const tile = Math.max(2, Math.floor(opts.tile ?? TILE));
  const clear = opts.clear === true;
  const W = tl.width > 0 ? tl.width : src?.w || tile;
  const H = tl.height > 0 ? tl.height : src?.h || tile;
  const k = Math.min(tile / W, tile / H);
  const tw = even(W * k);
  const th = even(H * k);
  const srcDims = src && src.w > 0 && src.h > 0 ? src : { w: W, h: H };
  const f = fitted(srcDims, W, H);

  const srcFps = src?.fps || tl.fps || 30;
  const srcFrame = it.in + elapsedS * srcFps;

  let baseZoom = typeof it.zoom === "number" && Number.isFinite(it.zoom) && it.zoom > 0 ? it.zoom : 1;
  if (it.zoom === undefined && (it.fit === "fill" || it.fit === "cover" || it.frame === "fill")) {
    baseZoom = fillZoom(srcDims, W, H);
  }
  const zoom = Math.max(1e-3, evalKeys(it.keys?.zoom, srcFrame, baseZoom));
  const pan = evalKeys(it.keys?.pan, srcFrame, it.pan ?? 0);
  const tilt = evalKeys(it.keys?.tilt, srcFrame, it.tilt ?? 0);
  const rot = evalKeys(it.keys?.rot, srcFrame, it.rot ?? 0);

  const sw = even(f.w * k * zoom);
  const sh = even(f.h * k * zoom);

  const flips: string[] = [];
  if (it.flip === "h") flips.push("hflip");
  else if (it.flip === "v") flips.push("vflip");
  else if (it.flip === "hv") flips.push("hflip", "vflip");

  const rawCrop = edgeCropOf(it);
  const ec: EdgeCrop | null = rawCrop
    ? [
        it.flip === "h" || it.flip === "hv" ? rawCrop[2] : rawCrop[0],
        it.flip === "v" || it.flip === "hv" ? rawCrop[3] : rawCrop[1],
        it.flip === "h" || it.flip === "hv" ? rawCrop[0] : rawCrop[2],
        it.flip === "v" || it.flip === "hv" ? rawCrop[1] : rawCrop[3],
      ]
    : null;

  const objCrop = it.crop && !Array.isArray(it.crop) ? it.crop : undefined;
  let fx = 0.5;
  if (sw > tw) {
    if (it.path?.length) fx = pathAt(it.path, elapsedS);
    else if (objCrop && "x" in objCrop && typeof objCrop.x === "number") fx = Math.min(1, Math.max(0, objCrop.x));
    else if (it.focus) fx = it.focus.x;
    else if (objCrop && "subject" in objCrop) fx = Math.min(1, Math.max(0, objCrop.subject.x));
  }
  let fy = 0.5;
  if (sh > th) {
    if (it.focus) fy = it.focus.y;
    else if (objCrop && "subject" in objCrop) fy = Math.min(1, Math.max(0, objCrop.subject.y));
  }

  const padBg = clear ? "black@0" : "black";

  if (Math.abs(rot) > 1e-3) {
    const el = ec ? Math.round(sw * ec[0]) : 0;
    const et = ec ? Math.round(sh * ec[1]) : 0;
    const er = ec ? Math.round(sw * ec[2]) : 0;
    const eb = ec ? Math.round(sh * ec[3]) : 0;
    const ew = Math.max(2, sw - el - er);
    const eh = Math.max(2, sh - et - eb);
    const preCrop = ec ? [`crop=${ew}:${eh}:${el}:${et}`, "format=yuva420p", `pad=${sw}:${sh}:${el}:${et}:black@0`] : [];
    const rad = (-rot * Math.PI) / 180;
    const cos = Math.abs(Math.cos(rad));
    const sin = Math.abs(Math.sin(rad));
    const rw = even(Math.ceil(sw * cos + sh * sin));
    const rh = even(Math.ceil(sw * sin + sh * cos));
    const rx = Math.round((tw - rw) / 2 + pan * k);
    const ry = Math.round((th - rh) / 2 - tilt * k);
    const rcx = Math.max(0, -rx);
    const rcy = Math.max(0, -ry);
    const rcw = Math.min(rw - rcx, tw - Math.max(0, rx));
    const rch = Math.min(rh - rcy, th - Math.max(0, ry));
    if (rcw < 2 || rch < 2) {
      return [`scale=${tw}:${th}`, ...(clear ? ["format=rgba"] : []), `drawbox=c=${padBg}:t=fill:replace=1`, "setsar=1"].join(",");
    }
    const op = evalKeys(it.keys?.opacity, srcFrame, it.opacity ?? 1);
    const opAlpha = clear && op < 0.999 ? [`colorchannelmixer=aa=${Math.max(0, Math.min(1, op)).toFixed(4)}`] : [];
    return [
      ...flips,
      `scale=${sw}:${sh}`,
      ...preCrop,
      "format=yuva420p",
      `rotate=${rad.toFixed(6)}:ow=${rw}:oh=${rh}:c=${padBg}`,
      `crop=${rcw}:${rch}:${rcx}:${rcy}`,
      `pad=${tw}:${th}:${Math.max(0, rx)}:${Math.max(0, ry)}:${padBg}`,
      "setsar=1",
      ...(clear ? ["format=rgba", ...opAlpha] : []),
    ].join(",");
  }

  const x = Math.round((sw > tw ? -(sw - tw) * fx : (tw - sw) / 2) + pan * k);
  const y = Math.round((sh > th ? -(sh - th) * fy : (th - sh) / 2) - tilt * k);
  const el = ec ? Math.round(sw * ec[0]) : 0;
  const et = ec ? Math.round(sh * ec[1]) : 0;
  const er = ec ? Math.round(sw * ec[2]) : 0;
  const eb = ec ? Math.round(sh * ec[3]) : 0;
  const vx0 = Math.max(0, x + el);
  const vy0 = Math.max(0, y + et);
  const vx1 = Math.min(tw, x + sw - er);
  const vy1 = Math.min(th, y + sh - eb);
  const cw = vx1 - vx0;
  const ch = vy1 - vy0;
  const cx = vx0 - x;
  const cy = vy0 - y;
  if (cw < 2 || ch < 2) {
    return [`scale=${tw}:${th}`, ...(clear ? ["format=rgba"] : []), `drawbox=c=${padBg}:t=fill:replace=1`, "setsar=1"].join(",");
  }
  const op = evalKeys(it.keys?.opacity, srcFrame, it.opacity ?? 1);
  const opAlpha = clear && op < 0.999 ? [`colorchannelmixer=aa=${Math.max(0, Math.min(1, op)).toFixed(4)}`] : [];
  return [
    ...flips,
    `scale=${sw}:${sh}`,
    `crop=${cw}:${ch}:${cx}:${cy}`,
    ...(clear ? ["format=yuva420p"] : []),
    `pad=${tw}:${th}:${vx0}:${vy0}:${padBg}`,
    "setsar=1",
    ...(clear ? ["format=rgba", ...opAlpha] : []),
  ].join(",");
}

/**
 * Returns the path to a composited MP4 that is provably up-to-date with `tl`, the edit's colour grade
 * (`edit.bundle.grade` / CDL), and active voice mix stems, or `null` when none exists or the local preview is
 * stale (missing/mismatched `.sig` after a `render: false` mutation, grade change, or voice stem change).
 */
export function verifiedCompositedMp4(
  editId: string,
  variant: string,
  tl: Timeline,
  sigOpts?: TimelineSignatureOptions,
): string | null {
  const edit = readEdit(editId);
  const bundleGrade =
    sigOpts?.bundleGrade !== undefined
      ? sigOpts.bundleGrade
      : edit?.bundle?.grade && edit.bundle.grade !== "none"
        ? edit.bundle.grade
        : null;
  const mix = sigOpts?.mix ?? null;
  const resolvedOpts: TimelineSignatureOptions = {
    grade: sigOpts?.grade ?? null,
    bundleGrade,
    mix,
  };
  const expectedSig = timelineSignature(tl, resolvedOpts);
  const prev = previewFile(editId, variant);
  const sigFile = previewSigPath(editId, variant);
  const hasSigFile = existsSync(sigFile);
  if (existsSync(prev) && hasSigFile) {
    try {
      const saved = readFileSync(sigFile, "utf8").trim();
      if (saved && saved === expectedSig) return prev;
    } catch {
      /* unreadable sig: treat preview as stale */
    }
  }
  if (!resolvedOpts.grade && !resolvedOpts.bundleGrade && !resolvedOpts.mix) {
    const filed = filedAs(editId, variant, tl);
    if (filed) {
      const filedVideo = sourcePath(filed.assetId, filed.n);
      if (existsSync(filedVideo)) return filedVideo;
    }
  }
  return null;
}

/** Use the same grade and voice mix as the rendering step for every preview reader. */
export async function currentPreview(editId: string, variant: string, tl: Timeline) {
  const edit = readEdit(editId);
  const grade = edit ? await gradeOf(ownerOf(edit), edit.bundle) : undefined;
  const stems = edit ? await stemsFor(edit, variant, tl) : null;
  return verifiedCompositedMp4(editId, variant, tl, {
    grade: grade ?? null,
    mix: stems && stems.set.voice !== "off" ? { voice: stems.set.voice, key: stems.key } : null,
  });
}

/** Extracts one framed JPEG or RGBA PNG frame directly from a local media file via FFmpeg. */
async function extractLocalFrame(
  file: string,
  atS: number,
  vf: string,
  opts: { still?: boolean; alpha?: boolean; format: "jpeg" | "png"; signal?: AbortSignal; deadline: number },
): Promise<Buffer> {
  if (opts.signal?.aborted) throw new Error("Aborted");
  if (opts.deadline - Date.now() <= 0) throw new Error("Timed out");
  const isStill = opts.still === true || STILL_EXT.test(file);
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    ...(opts.alpha ? alphaDecoderArgs({ alpha: true }, file) : []),
    ...(isStill ? [] : ["-ss", String(Math.max(0, atS))]),
    "-i",
    file,
    "-frames:v",
    "1",
    "-vf",
    vf,
    ...(opts.format === "png"
      ? ["-f", "image2pipe", "-vcodec", "png", "-pix_fmt", "rgba", "pipe:1"]
      : ["-q:v", "3", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"]),
  ];
  if (opts.signal?.aborted) throw new Error("Aborted");
  const remain = Math.min(LOCAL_FRAME_TIMEOUT_MS, opts.deadline - Date.now());
  if (remain <= 0) throw new Error("Timed out");
  const res = await runMediaTool(args, {
    soon: true,
    timeoutMs: remain,
    signal: opts.signal,
    captureStdout: true,
    maxStderrBytes: 2000,
  });
  if (res.aborted) throw new Error("Aborted");
  if (res.timedOut) throw new Error(`Media frame extract timed out after ${remain}ms`);
  if (res.code === 0 && res.stdout.length > 0) return res.stdout;
  throw new Error(res.stderr || `Media frame extract failed (${res.code})`);
}

const RENDERED_MAX = 12;
const RENDERED_DEFAULT_MAX = 6;
const RENDERED_WIDTH = 720;

async function blankFrameJpeg(label: string, gap: boolean, frame?: { width: number; height: number }): Promise<Buffer> {
  const { createCanvas } = await import("@napi-rs/canvas");
  const w = frame && frame.width > 0 && frame.height > 0 && frame.height > frame.width ? 270 : 480;
  const h = frame && frame.width > 0 && frame.height > 0 ? Math.max(120, Math.round((w * frame.height) / frame.width)) : 270;
  const canvas = createCanvas(w, h);
  const g = canvas.getContext("2d");
  g.fillStyle = gap ? "#000000" : "#444444";
  g.fillRect(0, 0, w, h);
  g.fillStyle = "#ffffff";
  g.font = "14px sans-serif";
  g.fillText(label, 10, 22);
  return canvas.encode("jpeg", 80);
}

/**
 * The look at a draft's current timeline:
 * 1. If a signature-verified composited MP4 exists (`preview.mp4` + matching `.sig`, or a filed Review MP4 matching
 *    `filedAs`), extracts frames directly from that composited MP4 (`source: "composited"`). When `rendered: true`,
 *    returns individual high-resolution frames (`frameWidth`, default 720 px, max 12) instead of 256 px contact tiles.
 * 2. Otherwise falls back to source-clip extraction (`source: "staged_framed"`), applying `framing.ts` FFmpeg
 *    filtergraphs (`zoom`, `pan`, `tilt`, `crop`, `fit`, `focus`, `path`, `rot`, `flip`) on local clips and
 *    compositing active RGBA overlays onto the tiles.
 */
export async function lookAt(
  editId: string,
  variant: string,
  opts: {
    times?: number[];
    actor: string;
    max?: number;
    grid?: boolean;
    rendered?: boolean;
    frameWidth?: number;
    signal?: AbortSignal;
  },
): Promise<LookResult> {
  const d = readDraft(editId, variant);
  if (!d) throw new Error(`Draft ${variant || "the versions"} first`);
  const edit = readEdit(editId);
  const workspace = edit?.projectId ?? null;
  const tl = d.timeline;
  const wantRendered = opts.rendered === true;
  const defaultMax = wantRendered && !opts.times ? RENDERED_DEFAULT_MAX : LOOK_MAX;
  const max = Math.max(1, Math.floor(opts.max ?? defaultMax));
  const rawTimes = (opts.times ?? lookTimes(tl, max)).filter((t) => Number.isFinite(t) && t >= 0);
  const times = spreadTimes(rawTimes, max);
  if (!times.length) return { images: [], tiles: [], note: "Nothing plays on the cut to look at" };
  const deadline = Date.now() + LOOK_BUDGET_MS;
  const frame = tl.width > 0 && tl.height > 0 ? { width: tl.width, height: tl.height } : undefined;

  // 1. Signature-verified composited MP4 fast path (local preview with matching .sig, or filed Review MP4 matching filedAs)
  const compositedPath = await currentPreview(editId, variant, tl).catch(() => null);
  if (compositedPath) {
    const activeTimes = wantRendered ? spreadTimes(times, Math.min(max, RENDERED_MAX)) : times;
    const activeSeen = activeTimes.map((t) => visibleItemAt(tl, t));
    const activeTiles = activeTimes.map((t, k) => ({ t, key: activeSeen[k]?.key ?? "gap", label: tileLabel(tl, t, activeSeen[k]) }));
    const why: string[] = [];
    const targetDim = wantRendered
      ? Math.max(256, Math.min(1280, Math.floor(opts.frameWidth ?? RENDERED_WIDTH)))
      : TILE;
    const vf = `scale=${targetDim}:${targetDim}:force_original_aspect_ratio=decrease`;
    const made = await mapLimit(
      activeTimes,
      LOOK_CONCURRENCY,
      async (t, k): Promise<{ jpg?: Buffer; gap?: boolean }> => {
        if (!activeSeen[k] && !tl.plan) return { gap: true };
        if (opts.signal?.aborted) return {};
        try {
          const jpg = await extractLocalFrame(compositedPath, t, vf, {
            still: false,
            format: "jpeg",
            signal: opts.signal,
            deadline,
          });
          return { jpg };
        } catch {
          return {};
        }
      },
    );
    const missed = made.filter((m) => !m.jpg && !m.gap).length;
    if (missed) why.push(`${missed} of ${activeTimes.length} frames not made in time from composited preview`);
    if (wantRendered) {
      const images = await Promise.all(
        activeTiles.map(async (tile, k) => {
          const cell = made[k]!;
          if (cell.jpg) {
            const out = opts.grid ? (await annotateLookJpeg(cell.jpg, { grid: true })).jpeg : cell.jpg;
            return out.toString("base64");
          }
          const blank = await blankFrameJpeg(tile.label, Boolean(cell.gap), frame);
          return blank.toString("base64");
        }),
      );
      return {
        images,
        tiles: activeTiles,
        source: "composited",
        individual: true,
        ...(why.length ? { note: why.join(". ") } : {}),
      };
    }
    const images = await sheetsOf(
      activeTiles.map((tile, k) => ({ label: tile.label, jpg: made[k]!.jpg, gap: made[k]!.gap })),
      frame,
      { grid: opts.grid },
    );
    return {
      images,
      tiles: activeTiles,
      source: "composited",
      ...(why.length ? { note: why.join(". ") } : {}),
    };
  }

  const seen = times.map((t) => visibleItemAt(tl, t));
  const tiles = times.map((t, k) => ({ t, key: seen[k]?.key ?? "gap", label: tileLabel(tl, t, seen[k]) }));

  // 2. Staged source-clip fallback (never reads a stale preview.mp4); applies clip framing via FFmpeg filtergraph
  const { authorizedLocalPath, canTakeTask, startTask, awaitTask, dropTask } = await import("../work/tasks");
  const { REVIEW_FRAME } = await import("../work/tasks/review");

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
  let uncompositedFraming = false;
  const made = await mapLimit(
    seen,
    LOOK_CONCURRENCY,
    async (v): Promise<{ jpg?: Buffer; overlays?: Buffer[]; gap?: boolean }> => {
      if (!v) return { gap: true };
      const hasAlpha = Boolean(v.overlayHits?.length || tl.sources[v.src]?.alpha);
      const baseFramed = itemNeedsFraming(v.item);
      const failTile = (): Record<string, never> => {
        if (hasAlpha) uncompositedOverlays = true;
        if (baseFramed) uncompositedFraming = true;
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
            if (baseFramed) {
              const vf = framingFilter(tl, v.item, v.elapsedS, { tile: TILE, clear: true });
              overlays.push(await extractLocalFrame(target.src, v.inS, vf, { still: target.still, alpha: true, format: "png", signal: opts.signal, deadline }));
            } else {
              overlays.push(await extractOverlayPng(target.src, v.inS, target.still, opts.signal, deadline));
            }
          } catch {
            uncompositedOverlays = true;
            if (baseFramed) uncompositedFraming = true;
          }
        } else {
          uncompositedOverlays = true;
          if (baseFramed) uncompositedFraming = true;
        }
      } else if (target.src && baseFramed) {
        // Local source clip with active framing: apply zoom/pan/tilt/crop/fit via FFmpeg filtergraph.
        // Note: framingFilter renders plain black bars instead of blurred backdrop or 2.39:1 cinema bars, so disclose it.
        if (v.item.frame === "blur" || v.item.frame === "letterbox") uncompositedFraming = true;
        try {
          const vf = framingFilter(tl, v.item, v.elapsedS, { tile: TILE, clear: false });
          jpg = await extractLocalFrame(target.src, v.inS, vf, { still: target.still, format: "jpeg", signal: opts.signal, deadline });
        } catch {
          return failTile();
        }
      } else {
        // Un-transformed local clip or Mac-local-only clip via REVIEW_FRAME
        if (tl.sources[v.src]?.alpha) uncompositedOverlays = true;
        if (baseFramed) uncompositedFraming = true;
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
          const ovFramed = itemNeedsFraming(ov.item);
          if (opts.signal?.aborted) {
            uncompositedOverlays = true;
            if (ovFramed) uncompositedFraming = true;
            break;
          }
          const ovTarget = targets[ov.src];
          if (!ovTarget?.src || deadline - Date.now() <= 0) {
            uncompositedOverlays = true;
            if (ovFramed) uncompositedFraming = true;
            continue;
          }
          try {
            const isAlphaSrc = Boolean(tl.sources[ov.src]?.alpha);
            const isTranslucent =
              ((ov.item as RenderItem).opacity ?? 1) < 0.999 || Boolean((ov.item as RenderItem).keys?.opacity?.length);
            if (ovFramed || !isAlphaSrc || isTranslucent) {
              const vf = framingFilter(tl, ov.item, ov.elapsedS, { tile: TILE, clear: true });
              overlays.push(await extractLocalFrame(ovTarget.src, ov.inS, vf, { still: ovTarget.still, alpha: isAlphaSrc, format: "png", signal: opts.signal, deadline }));
            } else {
              overlays.push(await extractOverlayPng(ovTarget.src, ov.inS, ovTarget.still, opts.signal, deadline));
            }
          } catch {
            uncompositedOverlays = true;
            if (ovFramed) uncompositedFraming = true;
          }
        }
      }

      return {
        ...(jpg ? { jpg } : {}),
        ...(overlays.length ? { overlays } : {}),
      };
    },
  );

  const missed = made.filter((m) => !m.jpg && !m.overlays?.length && !m.gap).length;
  if (missed) why.push(`${missed} of ${times.length} frames not made in time (no computer or the server took them)`);
  const images = await sheetsOf(
    tiles.map((tile, k) => ({ label: tile.label, jpg: made[k]!.jpg, overlays: made[k]!.overlays, gap: made[k]!.gap })),
    frame,
    { grid: opts.grid },
  );
  const notes = lookNotes(
    tl,
    seen.flatMap((v) => (v ? [v.item, ...(v.overlayItems ?? [])] : [])),
    edit,
    { uncompositedOverlays, uncompositedFraming },
  );
  if (wantRendered) {
    notes.push("No fresh composited preview matches the current timeline — showing staged framed contact sheets instead. Run editor_render first for individual rendered frames.");
  }
  return {
    images,
    tiles,
    source: "staged_framed",
    ...(why.length ? { note: why.join(". ") } : {}),
    ...(notes.length ? { notes } : {}),
  };
}
