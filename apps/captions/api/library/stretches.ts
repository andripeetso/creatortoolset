import type { DatabaseSync } from "node:sqlite";
import { CAMERA_MOVES, STRETCH_TEXT_MAX, type CameraMove, type LookLevel, type PictureSignal, type Stretch } from "../../contracts/library";
import { CUTS_BY_MODEL, cutsFromModel } from "./cuts";
import { shotsOf } from "./look";
import { invalidateVectors } from "./vector-store";

const cameraVal = (v: string | null | undefined): CameraMove | undefined =>
  v && (CAMERA_MOVES as readonly string[]).includes(v) ? (v as CameraMove) : undefined;

/**
 * A video's shot descriptions (contracts/library.ts Stretch; table `stretches`, migration 21), in order. Where the
 * person wrote their own line for a stretch, theirs is the one returned. Empty until the library's `look` job ran.
 */
export function stretchesOf(db: DatabaseSync, versionId: string): Stretch[] {
  const rows = db
    .prepare("SELECT * FROM stretches WHERE version_id = ? ORDER BY seg, source = 'user' DESC")
    .all(versionId) as {
    version_id: string;
    seg: number;
    a: number;
    b: number;
    motion: number;
    action: number | null;
    clear: number | null;
    tags: string;
    text: string;
    ph: string | null;
    quality: number | null;
    flaws: string | null;
    camera: string | null;
    source: string;
    stamp: string | null;
  }[];
  const out: Stretch[] = [];
  for (const r of rows) {
    if (out.length && out[out.length - 1]!.seg === r.seg) continue;
    const tags = listOf(r.tags);
    const camera = cameraVal(r.camera);
    out.push({
      versionId: r.version_id,
      seg: r.seg,
      a: r.a,
      b: r.b,
      motion: r.motion,
      action: r.action ?? 0,
      clear: r.clear === 1,
      tags,
      text: r.text,
      ph: r.ph ?? "",
      quality: r.quality,
      flaws: listOf(r.flaws),
      ...(camera ? { camera } : {}),
      source: r.source === "user" ? "user" : "ai",
      stamp: r.stamp ?? "",
    });
  }
  return out;
}

/** A JSON list of words from a cell; a bad or empty cell reads as none. */
function listOf(cell: string | null): string[] {
  try {
    const t = JSON.parse(cell ?? "[]") as unknown;
    return Array.isArray(t) ? t.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** A video's stretches as found in its picture (look.ts shotsOf), each with the picture hash of its middle frame and,
 * when the read measured it, how well it is taken and how the camera moved. */
export interface FoundStretch {
  a: number;
  b: number;
  motion: number;
  ph?: string | null;
  quality?: number;
  flaws?: string[];
  camera?: CameraMove;
}

/** One line for a stretch, checked (look.ts ratedLine) and with the hash of its middle frame when the writer has it. */
export interface StretchLine {
  seg: number;
  text: string;
  action: number;
  clear: boolean;
  tags: string[];
  ph?: string;
}

/**
 * Stores the stretches found in a version's picture at `level`, in order and with no line yet: the AI's rows found
 * before go (stretches are found again only when the picture is read again); the person's own lines stay. The
 * shots' picture vectors go with them (pictures.ts makes them again from the new sheets).
 */
export function storeStretches(db: DatabaseSync, versionId: string, found: FoundStretch[], level: LookLevel = "standard", cutsBy: string | null = null, read?: { fps: number; step: Float32Array }): void {
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM stretches WHERE version_id = ? AND source = 'ai'").run(versionId);
    db.prepare("DELETE FROM picture_motion WHERE version_id = ?").run(versionId);
    if (read?.step.length) {
      // One byte per frame, in grey levels. No extra decode or original transfer.
      db.prepare("INSERT INTO picture_motion(version_id, fps, changes) VALUES (?, ?, ?)")
        .run(versionId, read.fps, Uint8Array.from(read.step, d => Math.min(255, Math.round(d * 255))));
    }
    db.prepare("UPDATE asset_versions SET look_level = ?, cuts_by = ? WHERE id = ?").run(level === "standard" ? null : level, cutsBy, versionId);
    db.prepare("DELETE FROM pictures WHERE version_id = ? AND seg >= 0").run(versionId);
    const add = db.prepare("INSERT INTO stretches (version_id, seg, a, b, motion, ph, quality, flaws, camera, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ai', ?)");
    const now = Date.now();
    found.forEach((s, seg) => add.run(versionId, seg, s.a, s.b, s.motion, s.ph || null, s.quality ?? null, s.flaws?.length ? JSON.stringify(s.flaws) : null, s.camera ?? null, now));
    indexStretches(db, versionId);
    db.exec("COMMIT");
    invalidateVectors(db, "pictures", versionId);
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** Writes the AI's lines on stretches already stored, under the context `stamp` they were written with. Returns how many it wrote. */
export function storeLines(db: DatabaseSync, versionId: string, stamp: string, lines: StretchLine[]): number {
  let n = 0;
  db.exec("BEGIN");
  try {
    const put = db.prepare(
      "UPDATE stretches SET text = ?, action = ?, clear = ?, tags = ?, ph = COALESCE(?, ph), stamp = ?, created_at = ? WHERE version_id = ? AND seg = ? AND source = 'ai'",
    );
    const now = Date.now();
    for (const l of lines) n += Number(put.run(l.text, l.action, l.clear ? 1 : 0, JSON.stringify(l.tags), l.ph || null, stamp, now, versionId, l.seg).changes);
    indexStretches(db, versionId);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return n;
}

/**
 * The person's own line for a stretch, which wins over the AI's (stretchesOf); empty removes it and the AI's shows
 * again. It keeps the AI's action, tags, picture hash, quality and camera: the person corrects the words. False when there is no such stretch.
 */
export function setUserLine(db: DatabaseSync, versionId: string, seg: number, text: string): boolean {
  const t = text.trim().replace(/\s+/g, " ").slice(0, STRETCH_TEXT_MAX);
  if (!db.prepare("SELECT 1 FROM stretches WHERE version_id = ? AND seg = ? AND source = 'ai'").get(versionId, seg)) return false;
  if (t)
    db.prepare(
      `INSERT OR REPLACE INTO stretches (version_id, seg, a, b, motion, action, clear, tags, text, ph, quality, flaws, camera, source, stamp, created_at)
       SELECT version_id, seg, a, b, motion, action, clear, tags, ?, ph, quality, flaws, camera, 'user', NULL, ? FROM stretches WHERE version_id = ? AND seg = ? AND source = 'ai'`,
    ).run(t, Date.now(), versionId, seg);
  else db.prepare("DELETE FROM stretches WHERE version_id = ? AND seg = ? AND source = 'user'").run(versionId, seg);
  indexStretches(db, versionId);
  return true;
}

/** Rewrites a version's rows in search_stretches from the lines shown (the person's where they wrote one). */
export function indexStretches(db: DatabaseSync, versionId: string): void {
  db.prepare("DELETE FROM search_stretches WHERE version_id = ?").run(versionId);
  const add = db.prepare("INSERT INTO search_stretches (version_id, seg, text, tags) VALUES (?, ?, ?, ?)");
  for (const s of stretchesOf(db, versionId)) if (s.text) add.run(versionId, s.seg, s.text, s.tags.join(" "));
}

/** The most frames a picture read elsewhere may send (six hours at 30 a second). */
export const MAX_SIGNAL_FRAMES = 6 * 3600 * 30;
const nums = (x: unknown, n: number, max = Infinity) =>
  Array.isArray(x) && x.length === n && x.every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max);

/** A picture as numbers, checked (contracts PictureSignal): the same count of each, finite and not negative. */
export function parseSignal(body: unknown): PictureSignal | string {
  const b = (body ?? {}) as Record<string, unknown>;
  const fps = Number(b.fps);
  if (!Number.isFinite(fps) || fps < 1 || fps > 120) return "fps must be between 1 and 120";
  const n = Array.isArray(b.step) ? b.step.length : -1;
  if (n < 1 || n > MAX_SIGNAL_FRAMES) return `step must hold 1 to ${MAX_SIGNAL_FRAMES} frames`;
  if (!nums(b.step, n) || !nums(b.cut, n) || !nums(b.lag, n)) return "step, cut and lag must be as long as each other, of numbers 0 or more";
  const odds = b.one !== undefined || b.many !== undefined;
  if (odds && (!nums(b.one, n, 1) || !nums(b.many, n, 1))) return "one and many must both be as long as step, of numbers 0 to 1";
  return { fps, step: b.step as number[], cut: b.cut as number[], lag: b.lag as number[], ...(odds ? { one: b.one as number[], many: b.many as number[] } : {}) };
}

/**
 * A picture read on another computer (the studio's worker, a Mac with the file): its stretches found as the server finds
 * its own (look.ts shotsOf, D4) at the library's level and stored with no line yet (storeStretches), answered in order.
 * Where that computer ran the cut model, its cuts are found from the model's odds as for the server's own read.
 */
export function takeSignal(db: DatabaseSync, versionId: string, duration: number, x: PictureSignal, level: LookLevel = "standard"): { seg: number; a: number; b: number; motion: number }[] {
  const cuts = x.one && x.many ? cutsFromModel(x.one, x.many, x.fps) : undefined;
  const read = { fps: x.fps, step: Float32Array.from(x.step), cut: Float32Array.from(x.cut), lag: Float32Array.from(x.lag), ...(cuts ? { cuts } : {}) };
  const found = shotsOf(read, duration || x.step.length / x.fps, level);
  storeStretches(db, versionId, found, level, cuts ? CUTS_BY_MODEL : null, read);
  return found.map((s, seg) => ({ seg, a: s.a, b: s.b, motion: s.motion }));
}

/** The level a version's stored stretches were found at (storeStretches). */
export const stretchLevelOf = (db: DatabaseSync, versionId: string): LookLevel =>
  ((db.prepare("SELECT look_level FROM asset_versions WHERE id = ?").get(versionId) as { look_level: LookLevel | null } | undefined)?.look_level ?? "standard");

export function pauseMotion(db: DatabaseSync, id: string) {
  const trace = db.prepare("SELECT fps, changes FROM picture_motion WHERE version_id = ?").get(id) as
    { fps: number; changes: Uint8Array } | undefined;
  const shots = stretchesOf(db, id);
  return (from: number, to: number, samples = false) => {
    const spans = shots.filter(s => s.a < to && s.b > from);
    let covered = from, maximum = 0;
    for (const s of spans) {
      if (s.a <= covered) covered = Math.max(covered, s.b);
      maximum = Math.max(maximum, s.motion);
    }
    // A final shot can span the rest of the file even if the picture read ended early.
    const measured = !trace || to * trace.fps <= trace.changes.length + 1e-8;
    const motion = measured && from < to && covered >= to ? maximum : null;
    let peak_delta: number | null = null;
    let raw;
    if (trace) {
      const first = Math.max(1, Math.ceil(from * trace.fps - 1e-8));
      const stop = Math.ceil(to * trace.fps - 1e-8);
      if (samples && first < Math.min(stop, trace.changes.length)) {
        raw = { first_frame: first, fps: trace.fps, grey_deltas: Array.from(trace.changes.subarray(first, stop)),
          measured_until_s: trace.changes.length / trace.fps };
      }
      if (first < stop && stop <= trace.changes.length) {
        peak_delta = 0;
        for (let i = first; i < stop; i++) peak_delta = Math.max(peak_delta, trace.changes[i]!);
      }
    }
    return { peak_delta, motion_fps: trace?.fps, motion,
      motion_basis: peak_delta !== null ? "sampled_frames" : motion !== null ? "shot_average" : "unknown",
      ...(samples ? { samples: raw ?? null } : {}),
      shots: spans.map(({ a, b, motion }) => ({ a, b, motion })) };
  };
}
