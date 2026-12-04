import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { Timeline } from "../../contracts/editor";
import { env } from "../lib/env";
import { clock } from "../library/look";
import type { FrameInput } from "../work/tasks/review";
import { pictureShots, shotFrames } from "./critique";
import { localFiles } from "./preview";
import { readDraft } from "./store";

/**
 * What the viewer sees at chosen times of a draft's current timeline, as labelled contact sheets, without a full render:
 * each frame is cut straight from its source (the library's original or proxy, or a card in the edit's folder) by the
 * review-frame task, so it runs where startTask places it (the server when its video work is on for the edit, else one of
 * the asker's computers). Picture rule: V2 over V1, as pictureShots (critique.ts). Sheets are built here from the small JPEGs.
 */

/** Frames per sheet and the most frames a call makes by default (a sheet of 4 across, 6 down). */
const COLS = 4;
const PER_SHEET = 24;
export const LOOK_MAX = PER_SHEET;
/** A tile's picture, in pixels, fitted inside a square */
const TILE = 256;
/** The label bar above each tile, in pixels */
const BAR = 20;
/** Waiting for frames stops here, under an MCP tool call's ~55 s limit; what is made by then is returned */
export const LOOK_BUDGET_MS = 45_000;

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
}

/** The timeline item the viewer sees at `t` seconds: V2 over V1, as pictureShots; undefined where nothing plays. */
export function visibleAt(tl: Timeline, t: number): { key: string; src: string; inS: number } | undefined {
  // the frame the time is in; the epsilon keeps a frame's own time (f / fps) from floating just under f
  const f = Math.floor(t * tl.fps + 1e-6);
  for (const track of ["V2", "V1"] as const) {
    const item = tl.tracks[track].items.find((i) => i.rec <= f && f < i.rec + i.len);
    if (!item) continue;
    const sfps = tl.sources[item.src]?.fps || tl.fps;
    return { key: `${track}:${item.rec}`, src: item.src, inS: item.in / sfps + (f - item.rec) / tl.fps };
  }
  return undefined;
}

/** `n` of `xs` spread evenly across it, in order (all of them when there are no more than `n`). */
export function spreadTimes(xs: number[], n: number): number[] {
  if (xs.length <= n) return xs;
  const k = Math.max(1, n);
  return Array.from({ length: k }, (_, i) => xs[k === 1 ? 0 : Math.round((i * (xs.length - 1)) / (k - 1))]!);
}

/** The times a look checks by default: two frames of each shot the viewer sees (shotFrames), spread to at most `max`. */
export function lookTimes(tl: Timeline, max = LOOK_MAX): number[] {
  // unrounded: a time rounded to ms can fall just before its frame (at 30 fps, 10 frames → 0.333 s → frame 9)
  const frames = shotFrames({ fps: tl.fps, shots: pictureShots(tl) });
  return spreadTimes(
    frames.map((f) => f / tl.fps),
    max,
  );
}

/** A tile's label: its time, the item it shows (track:record), and the clip it is (name at its clock; a card is marked). */
export function tileLabel(tl: Timeline, t: number, v: ReturnType<typeof visibleAt>): string {
  const head = `${t.toFixed(2)} s`;
  if (!v) return `${head} · gap`;
  const s = tl.sources[v.src];
  return `${head} · ${v.key} · ${s?.name ?? v.src} at ${clock(v.inS)}${s?.file ? " · card" : ""}`;
}

/** Draws labelled tiles in sheets of up to 24, as base64 JPEG; a tile without a picture is grey, a gap black. */
export async function sheetsOf(cells: { label: string; jpg?: Buffer; gap?: boolean }[]): Promise<string[]> {
  // loaded here: a native package the server bundle leaves outside (package.json "build"); a missing one fails only this tool
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const out: string[] = [];
  for (let s = 0; s < cells.length; s += PER_SHEET) {
    const part = cells.slice(s, s + PER_SHEET);
    const rows = Math.ceil(part.length / COLS);
    const canvas = createCanvas(COLS * TILE, rows * (TILE + BAR));
    const g = canvas.getContext("2d");
    g.fillStyle = "#ffffff";
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.font = "13px sans-serif";
    for (const [i, c] of part.entries()) {
      const x = (i % COLS) * TILE;
      const y = Math.floor(i / COLS) * (TILE + BAR);
      g.fillStyle = c.gap || c.jpg ? "#000000" : "#444444";
      g.fillRect(x, y + BAR, TILE, TILE);
      if (c.jpg) {
        const img = await loadImage(c.jpg);
        const k = Math.min(TILE / img.width, TILE / img.height);
        const [w, h] = [img.width * k, img.height * k];
        g.drawImage(img, x + (TILE - w) / 2, y + BAR + (TILE - h) / 2, w, h);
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

/**
 * The look at a draft's current timeline: one review-frame task per frame (its source's file on the server, the same
 * path frameJpeg takes), waited for up to LOOK_BUDGET_MS in all; frames not made by then, or whose footage this server
 * cannot read, are left out and the note says which.
 */
export async function lookAt(
  editId: string,
  variant: string,
  opts: { times?: number[]; actor: string; max?: number },
): Promise<LookResult> {
  const d = readDraft(editId, variant);
  if (!d) throw new Error(`Draft ${variant || "the versions"} first`);
  const tl = d.timeline;
  const max = Math.max(1, Math.floor(opts.max ?? LOOK_MAX));
  const times = spreadTimes(
    (opts.times ?? lookTimes(tl, Infinity)).filter((t) => Number.isFinite(t) && t >= 0),
    max,
  );
  if (!times.length) return { images: [], tiles: [], note: "Nothing plays on the cut to look at" };
  const deadline = Date.now() + LOOK_BUDGET_MS;

  // each footage's file on this server (originals, else proxies; a card in the edit's folder); one that is not here says why
  const paths: Record<string, string> = {};
  const why: string[] = [];
  for (const id of new Set(times.map((t) => visibleAt(tl, t)?.src).filter((x): x is string => !!x))) {
    try {
      paths[id] = (await localFiles({ ...tl, sources: { [id]: tl.sources[id]! } }, editId, true))[id]!;
    } catch (e) {
      why.push(`${tl.sources[id]?.name ?? id}: ${(e as Error).message.slice(0, 200)}`);
    }
  }

  const { startTask, awaitTask, dropTask } = await import("../work/tasks");
  const { REVIEW_FRAME } = await import("../work/tasks/review");
  const seen = times.map((t) => visibleAt(tl, t));
  const made = await Promise.all(
    seen.map(async (v): Promise<{ jpg?: Buffer; gap?: boolean }> => {
      if (!v) return { gap: true };
      const src = paths[v.src];
      if (!src) return {};
      const ref = `look:${randomUUID()}`;
      const dir = path.join(env.dataDir, "editor", "looks", ref.slice(5));
      const out = path.join(dir, "frame.jpg");
      try {
        const r = await startTask<FrameInput, null>(REVIEW_FRAME, ref, opts.actor, null, { at: Math.max(0, v.inS), width: TILE, src, out });
        if (r.state === "queued" && (await awaitTask(r.id, Math.max(0, deadline - Date.now()))) !== "done") return {};
        return { jpg: await readFile(out) };
      } catch {
        return {};
      } finally {
        dropTask(REVIEW_FRAME, ref);
        await rm(dir, { recursive: true, force: true });
      }
    }),
  );

  const tiles = times.map((t, k) => ({ t, key: seen[k]?.key ?? "gap", label: tileLabel(tl, t, seen[k]) }));
  const missed = made.filter((m) => !m.jpg && !m.gap).length;
  if (missed) why.push(`${missed} of ${times.length} frames not made in time (no computer or the server took them)`);
  const images = await sheetsOf(tiles.map((tile, k) => ({ label: tile.label, jpg: made[k]!.jpg, gap: made[k]!.gap })));
  return { images, tiles, ...(why.length ? { note: why.join(". ") } : {}) };
}
