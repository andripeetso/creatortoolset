import { createHash } from "node:crypto";
import { Hono } from "hono";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { env } from "./lib/env";
import type { AuthVars } from "./auth";
import { CHECK, DEFAULT_WORK_PREFS, EDITORS, JOBS, KEY_PRESETS, MAC_PERMISSIONS, MAKES, TALK, TIMELINE_MODES, type WorkPrefs } from "../contracts/work-prefs";

/** One record per account: $DATA_DIR/work-prefs/<user>.json (contracts/work-prefs.ts). */
const fileOf = (username: string) => path.join(env.dataDir, "work-prefs", `${username}.json`);

export function readWorkPrefs(username: string): WorkPrefs {
  try {
    return { ...DEFAULT_WORK_PREFS, ...(JSON.parse(readFileSync(fileOf(username), "utf-8")) as Partial<WorkPrefs>) };
  } catch {
    return { ...DEFAULT_WORK_PREFS };
  }
}

/** Apply a change; an unknown value is an error, a missing one keeps what was there. */
export function writeWorkPrefs(username: string, b: Record<string, unknown>): WorkPrefs | string {
  const next = readWorkPrefs(username);
  if (b.talk !== undefined) {
    if (!TALK.includes(b.talk as WorkPrefs["talk"])) return `talk is one of ${TALK.join(", ")}`;
    next.talk = b.talk as WorkPrefs["talk"];
  }
  if (b.check !== undefined) {
    if (!CHECK.includes(b.check as WorkPrefs["check"])) return `check is one of ${CHECK.join(", ")}`;
    next.check = b.check as WorkPrefs["check"];
  }
  if (b.editor !== undefined) {
    if (b.editor !== null && !EDITORS.includes(b.editor as never)) return `editor is one of ${EDITORS.join(", ")} (or null)`;
    next.editor = b.editor as WorkPrefs["editor"];
  }
  if (b.makes !== undefined) {
    if (!Array.isArray(b.makes) || !b.makes.every((m) => MAKES.includes(m as never))) return `makes is a list of ${MAKES.join(", ")}`;
    next.makes = [...new Set(b.makes as WorkPrefs["makes"])];
  }
  if (b.job !== undefined) {
    if (b.job !== null && !JOBS.includes(b.job as never)) return `job is one of ${JOBS.join(", ")} (or null)`;
    next.job = b.job as WorkPrefs["job"];
  }
  if (b.askFit !== undefined) {
    if (typeof b.askFit !== "boolean") return "askFit is true or false";
    next.askFit = b.askFit;
  }
  for (const k of ["autoResume", "snoozeLimited"] as const) {
    if (b[k] === undefined) continue;
    if (typeof b[k] !== "boolean") return `${k} is true or false`;
    next[k] = b[k];
  }
  if (b.macPermissions !== undefined) {
    if (!MAC_PERMISSIONS.includes(b.macPermissions as never)) return `macPermissions is one of ${MAC_PERMISSIONS.join(", ")}`;
    next.macPermissions = b.macPermissions as WorkPrefs["macPermissions"];
  }
  if (b.timelineMode !== undefined) {
    if (!TIMELINE_MODES.includes(b.timelineMode as never)) return `timelineMode is one of ${TIMELINE_MODES.join(", ")}`;
    next.timelineMode = b.timelineMode as WorkPrefs["timelineMode"];
  }
  if (b.keyPreset !== undefined) {
    if (!KEY_PRESETS.includes(b.keyPreset as never)) return `keyPreset is one of ${KEY_PRESETS.join(", ")}`;
    next.keyPreset = b.keyPreset as WorkPrefs["keyPreset"];
  }
  if (b.keys !== undefined) {
    const k = b.keys as Record<string, unknown>;
    const ok = !!k && typeof k === "object" && !Array.isArray(k) && Object.keys(k).length <= 500
      && Object.entries(k).every(([c, id]) => c.length > 0 && c.length <= 32 && typeof id === "string" && /^[\w:]{0,40}$/.test(id));
    if (!ok) return "keys is chord → command id";
    next.keys = k as Record<string, string>;
  }
  const file = fileOf(username);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(next));
  renameSync(`${file}.tmp`, file);
  return next;
}

export const workPrefsApp = new Hono<{ Variables: AuthVars }>();

const revision = (prefs: WorkPrefs) => '"' + createHash("sha256").update(JSON.stringify(prefs)).digest("hex") + '"';
workPrefsApp.get("/", (c) => {
  const prefs = readWorkPrefs(c.get("user").username);
  c.header("ETag", revision(prefs));
  return c.json(prefs);
});

workPrefsApp.put("/", async (c) => {
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const user = c.get("user").username;
  const expected = c.req.header("If-Match");
  if (expected) {
    const current = revision(readWorkPrefs(user));
    if (expected !== current) {
      c.header("ETag", current);
      return c.json({ error: "Preferences changed in another window. Retry to apply your changes." }, 412);
    }
  }
  const out = writeWorkPrefs(user, b);
  if (typeof out !== "string") c.header("ETag", revision(out));
  return typeof out === "string" ? c.json({ error: out }, 400) : c.json(out);
});
