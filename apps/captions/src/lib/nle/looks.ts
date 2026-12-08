// What the editor's player puts on a picture's colour (components/nle/NlePlayer.tsx, drawn by gl-stage.ts): its source's
// camera conversion (a log curve or an added LUT, EDJ `camera`, per source) and then its clip's grade (EDJ `grade`, his
// CDL), the engine's order (grade.py look: Resolve's nodes 1 and 2). The curve's table is the engine's own: the same
// cube() text the site serves the worker, read back, so both look up the same 33 points.

import { convert, cube, PROFILES, readCube, type Profile } from "@contracts/camera";
import type { EdjCamera } from "@contracts/editor";
import { cdl, isNeutral, type Grade } from "@contracts/grade";

/** A 3D LUT: `size` points per side, RGB triples with red changing fastest (the .cube order). */
export type LutTable = { id: string; size: number; values: Float32Array };
/** A grade as the shader takes it: the CDL's slope, offset, power and saturation. */
export type GradeCdl = ReturnType<typeof cdl>;

/** Base delay (ms) for exponential backoff when a LUT fetch fails transiently. */
export const LUT_RETRY_BASE_MS = 1000;
/** Maximum automatic retry attempts after an initial LUT load failure. */
export const LUT_RETRY_MAX_ATTEMPTS = 3;

type LutEntry =
  | { kind: "ready"; table: LutTable }
  | { kind: "invalid" }
  | { kind: "loading" }
  | { kind: "failed"; attempts: number; timer: ReturnType<typeof setTimeout> | null };

const tables = new Map<string, LutEntry>();

function loadLut(id: string, loaded: () => void, get: typeof fetch, prevAttempts: number): void {
  const loading: LutEntry = { kind: "loading" };
  tables.set(id, loading);
  // an added LUT, as the worker gets it (api/editor/luts.ts); one with a 1D shaper is refused by readCube
  void get(`/api/edit-steps/luts/${encodeURIComponent(id)}`)
    .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
    .then((text) => {
      if (tables.get(id) !== loading) return;
      const t = readCube(text);
      if ("error" in t) {
        console.warn(`LUT ${id}: ${t.error}`);
        tables.set(id, { kind: "invalid" });
      } else {
        tables.set(id, { kind: "ready", table: { id, size: t.size, values: t.values } });
      }
    }, () => {
      if (tables.get(id) !== loading) return;
      const attempts = prevAttempts + 1;
      const failed: LutEntry = { kind: "failed", attempts, timer: null };
      if (attempts <= LUT_RETRY_MAX_ATTEMPTS) {
        const delay = LUT_RETRY_BASE_MS * 2 ** (attempts - 1);
        failed.timer = setTimeout(() => {
          if (tables.get(id) === failed) loadLut(id, loaded, get, attempts);
        }, delay);
      }
      tables.set(id, failed);
    })
    .finally(loaded);
}

/** Clears a failed (or pending-retry) LUT entry so the next `lutOf()` call immediately fetches it again. Omit `id` to clear all failed LUTs. */
export function retryLut(id?: string): void {
  if (id !== undefined) {
    const e = tables.get(id);
    if (e?.kind === "failed") {
      if (e.timer !== null) clearTimeout(e.timer);
      tables.delete(id);
    }
    return;
  }
  for (const [k, e] of tables) {
    if (e.kind === "failed") {
      if (e.timer !== null) clearTimeout(e.timer);
      tables.delete(k);
    }
  }
}

/** The table a camera conversion takes; null when it has none or its file isn't here yet (`loaded` is called once it is). */
export function lutOf(cam: EdjCamera | undefined, loaded: () => void, get: typeof fetch = fetch): LutTable | null {
  const id = cam?.on ? cam.lut ?? cam.curve : undefined;
  if (!id) return null;
  const have = tables.get(id);
  if (have) return have.kind === "ready" ? have.table : null;
  if (!cam!.lut) {
    const t = id in PROFILES ? readCube(cube(convert(id as Profile))) : { error: "not a curve" };
    if ("error" in t) {
      tables.set(id, { kind: "invalid" });
      return null;
    }
    const table: LutTable = { id, size: t.size, values: t.values };
    tables.set(id, { kind: "ready", table });
    return table;
  }
  loadLut(id, loaded, get, 0);
  return null;
}

/** The clip's grade as a CDL; null for none or a neutral one. */
export const gradeOf = (g: unknown): GradeCdl | null => (g && typeof g === "object" && !isNeutral(g as Partial<Grade>) ? cdl(g as Partial<Grade>) : null);

/**
 * Whether a picture takes a colour change: its camera conversion is on and the file it plays is log (`log`, from the
 * Media Library for a proxy or master; not said = log, as an original is), or its clip has a grade. Then it is never
 * shown as the plain <video>.
 */
export const hasLook = (cam: EdjCamera | undefined, log: boolean | undefined, grade: unknown) =>
  (!!cam?.on && !!(cam.lut ?? cam.curve) && log !== false) || !!gradeOf(grade);
