import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { MAX_VERSIONS } from "../../contracts/editor";
import {
  LEARNED_MAX,
  LEARNED_PROMPT_MAX,
  MAX_EDITING_STYLES,
  PACES,
  PLAYBOOK_MAX,
  PUNCHES,
  STYLE_NAME_MAX,
  STYLE_NOTES_MAX,
  type AnimationStyle,
  type EditingStyle,
  type EditingStyleInput,
  type EditingStylesView,
  type EditStyleCopy,
  type Pace,
  cutLine,
  type StyleLearned,
  type StylePlaybook,
  type StyleProposal,
  WORKING_SIZES,
} from "../../contracts/editor-styles";
import { env } from "../lib/env";
import { memoryFor } from "../lib/memory";
import { workspaceScope } from "../lib/workspace-scope";
import { workspaceOwnerFor } from "../lib/workspaces";
import { canReferenceLibraryFromWorkspace, libraryRole } from "../library/access";
import { libraryDb } from "../library/db";
import { cleanSteps } from "./steps";
import { animationOf, ownerOf, type EditMeta } from "./store";
import { ask, onComputer } from "../work/on-computer";

/**
 * Editing styles (contracts/editor-styles.ts):
 * - Workspace-scoped styles live in $DATA_DIR/workspaces/<workspaceId>/styles.json so every member of that workspace
 *   shares the same editing styles with an independent per-workspace cap (MAX_EDITING_STYLES).
 * - Solo/legacy account styles live in $DATA_DIR/editor-styles/<username>.json, holding `editing`, `last`, `defaults`,
 *   `proposals`, `asked`, `voice`, and legacy `animation`/`carousel` lists. Reading a workspace transparently includes
 *   matching legacy entries (by `projectId`) without duplicating ids.
 */

const USER = /^[a-zA-Z0-9._-]{1,64}$/;
const SAFE_WS = /^[a-zA-Z0-9._-]{1,128}$/;
const isSafeWs = (ws: string | undefined): ws is string => !!ws && SAFE_WS.test(ws) && !ws.includes("..");
const fileOf = (username: string) => path.join(env.dataDir, "editor-styles", `${username}.json`);
export const workspaceStylesFile = (workspaceId: string) => path.join(env.dataDir, "workspaces", workspaceId, "styles.json");
const workspaceAnimFile = (workspaceId: string) => path.join(env.dataDir, "workspaces", workspaceId, "animation-styles.json");

export interface Saved {
  last?: string;
  /** New edit's "How do you like to work?" was answered */
  asked?: true;
  editing: EditingStyle[];
  /** the ElevenLabs voice used last, by id (voice.ts) */
  voice?: string;
  favoriteVoices?: import("../../contracts/editor").FavoriteVoice[];
  /** the person's animation styles (animation-styles.ts) */
  animation?: AnimationStyle[];
  /** the person's carousel styles, for the Designer: the same kind of collection (animation-styles.ts) */
  carousel?: AnimationStyle[];
  /** the style New edit opens on, per workspace id ("" = none) */
  defaults?: Record<string, string>;
  /** what the AI proposed, not kept or dismissed yet, newest first (style-proposals.ts) */
  proposals?: StyleProposal[];
  [other: string]: unknown;
}

export function read(username: string): Saved {
  try {
    if (!USER.test(username)) throw new Error("Bad account name");
    const f = JSON.parse(readFileSync(fileOf(username), "utf8")) as Saved;
    return { ...f, editing: Array.isArray(f.editing) ? f.editing : [] };
  } catch {
    return { editing: [] };
  }
}

/** All brand/client workspaces owned by `username` ($DATA_DIR/workshop/projects/<id>.json). */
export function ownedWorkspaceIds(username: string): string[] {
  if (!USER.test(username)) return [];
  const dir = path.join(env.dataDir, "workshop", "projects");
  try {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      if (!isSafeWs(id)) continue;
      try {
        const p = JSON.parse(readFileSync(path.join(dir, name), "utf8")) as { owner?: unknown };
        if (p.owner === username) out.push(id);
      } catch {
        /* ignore unreadable project file */
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** Reads workspace-scoped editing styles from $DATA_DIR/workspaces/<wsId>/styles.json. */
export function readWorkspaceStyles(workspaceId: string): Saved {
  try {
    if (!isSafeWs(workspaceId)) return { editing: [] };
    const f = JSON.parse(readFileSync(workspaceStylesFile(workspaceId), "utf8")) as Saved;
    return { ...f, editing: Array.isArray(f.editing) ? f.editing : [] };
  } catch {
    return { editing: [] };
  }
}

/** Atomically reads, mutates, and persists $DATA_DIR/workspaces/<wsId>/styles.json. */
export function changeWorkspaceStyles<T>(workspaceId: string, fn: (f: Saved) => T): T {
  if (!isSafeWs(workspaceId)) throw new Error("Bad workspace id");
  const f = readWorkspaceStyles(workspaceId);
  const out = fn(f);
  if (typeof out === "string") return out;
  const file = workspaceStylesFile(workspaceId);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(f, null, 2));
  renameSync(`${file}.tmp`, file);
  return out;
}

/** Read, change and write with nothing awaited in between, so two requests of one account never lose each other's change. */
export function change<T>(username: string, fn: (f: Saved) => T): T {
  if (!USER.test(username)) throw new Error("Bad account name");
  const f = read(username);
  const out = fn(f);
  if (typeof out === "string") return out; // refused: nothing to write
  const file = fileOf(username);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(f, null, 2));
  renameSync(`${file}.tmp`, file);
  return out;
}

/** A style or proposal made in workspace `ws` is listed there only; one with none, and every one when `ws` is undefined, everywhere. */
export const listedIn = (ws: string | undefined) => (s: { projectId?: string }): boolean => ws === undefined || !s.projectId || s.projectId === ws;

/**
 * Merges workspace-scoped editing styles with any matching legacy account styles (workspace file wins on id).
 */
function mergedStylesForWorkspace(username: string, ws: string): { styles: EditingStyle[]; wsFile: Saved; legacy: Saved } {
  const wsFile = readWorkspaceStyles(ws);
  const owner = workspaceOwnerFor(username, ws) ?? username;
  const legacy = read(owner);
  const seen = new Set(wsFile.editing.map((s) => s.id));
  const styles = [...wsFile.editing];
  for (const s of legacy.editing.filter(listedIn(ws))) {
    if (!seen.has(s.id)) {
      seen.add(s.id);
      styles.push(s);
    }
  }
  return { styles, wsFile, legacy };
}

/**
 * The styles listed in workspace `ws` (undefined: all) of `username` (the workspace's, routes.ts settingsOf), and the
 * default (for workspace `home`) and proposals of `me`, the caller, who sets and keeps them in their own file.
 */
export function stylesView(username: string, ws?: string, me = username, home = ws ?? ""): EditingStylesView {
  const mine = read(me);
  if (isSafeWs(ws)) {
    const { styles, wsFile, legacy } = mergedStylesForWorkspace(username, ws);
    const has = (id: string | undefined) => !!id && styles.some((s) => s.id === id);
    const def = mine.defaults?.[home];
    const proposals = (mine.proposals ?? []).filter(listedIn(ws));
    const lastId = has(wsFile.last) ? wsFile.last! : has(legacy.last) ? legacy.last! : null;
    const asked = wsFile.asked || legacy.asked || mine.asked;
    return {
      styles,
      last: lastId,
      ...(asked ? { asked: true as const } : {}),
      ...(has(def) ? { default: def } : {}),
      ...(proposals.length ? { proposals } : {}),
    };
  }
  const f = me === username ? mine : read(username);
  const wsFiles = ownedWorkspaceIds(username).map(readWorkspaceStyles);
  const byId = new Map<string, EditingStyle>();
  for (const s of f.editing.filter(listedIn(ws))) byId.set(s.id, s);
  for (const wf of wsFiles) for (const s of wf.editing) byId.set(s.id, s);
  const styles = [...byId.values()];
  const has = (id: string | undefined) => !!id && styles.some((s) => s.id === id);
  const def = mine.defaults?.[home];
  const proposals = (mine.proposals ?? []).filter(listedIn(ws));
  const lastId = has(f.last) ? f.last! : (wsFiles.find((wf) => has(wf.last))?.last ?? null);
  const asked = f.asked || wsFiles.some((wf) => wf.asked);
  return {
    styles,
    last: lastId,
    ...(asked ? { asked: true as const } : {}),
    ...(has(def) ? { default: def } : {}),
    ...(proposals.length ? { proposals } : {}),
  };
}

/** The style New edit opens on in workspace `ws` ("" = none), or none set (null). The route checks the style is listed there. */
export const setDefault = (username: string, ws: string, id: string | null): void =>
  change(username, (f) => {
    const d = { ...f.defaults };
    if (id) d[ws] = id;
    else delete d[ws];
    f.defaults = d;
  });

/** "How do you like to work?" is not shown again (its Not now). */
export const markAsked = (username: string): void =>
  change(username, (f) => {
    f.asked = true;
  });

export function findStyle(username: string, id: string, workspaceId?: string): EditingStyle | null {
  const ws = workspaceId ?? workspaceScope.getStore()?.id;
  if (isSafeWs(ws)) {
    const hit = readWorkspaceStyles(ws).editing.find((s) => s.id === id);
    if (hit) return hit;
    const owner = workspaceOwnerFor(username, ws);
    if (owner && owner !== username) {
      const ownerHit = read(owner).editing.find((s) => s.id === id && listedIn(ws)(s));
      if (ownerHit) return ownerHit;
    }
  }
  const legacyHit = read(username).editing.find((s) => s.id === id);
  if (legacyHit) return legacyHit;
  for (const projId of ownedWorkspaceIds(username)) {
    if (projId === ws) continue;
    const hit = readWorkspaceStyles(projId).editing.find((s) => s.id === id);
    if (hit) return hit;
  }
  return null;
}

/** The style the next New edit opens with: the one just used, or none. */
export function rememberStyle(username: string, id: string | null, workspaceId?: string): void {
  const ws = workspaceId ?? workspaceScope.getStore()?.id;
  if (isSafeWs(ws)) {
    changeWorkspaceStyles(ws, (f) => {
      if (id) f.last = id;
      else delete f.last;
    });
  }
  change(username, (f) => {
    if (id) f.last = id;
    else delete f.last;
  });
}

/** What a new style has when nothing is said: the choices a plain new edit gets. */
const PLAIN: Omit<EditingStyle, "id" | "name" | "createdAt" | "updatedAt"> = { notes: "", versions: 1, targetS: 0, pace: "tight", punch: 1.15, grade: null, brollCollectionId: null, steps: null };

/** The nearest of the three punch-ins a style can have (an edit's own zoom can be any number). */
const punchOf = (n: number): number => PUNCHES.map((p) => p.value).reduce((a, b) => (Math.abs(b - n) < Math.abs(a - n) ? b : a));

/** A Media Library folder the person can read, in any library of theirs, their workspace, or an org-shared library. */
function folderOk(username: string, id: string, workspaceId?: string): boolean {
  const row = libraryDb().prepare("SELECT library_id FROM collections WHERE id = ?").get(id) as { library_id: string } | undefined;
  if (!row) return false;
  return !!libraryRole(username, row.library_id) || canReferenceLibraryFromWorkspace(username, row.library_id, workspaceId);
}

/** Whether `animId` is a known animation style in the workspace or legacy account file. */
function animationExists(username: string, animId: string, workspaceId?: string): boolean {
  const hasInWs = (wsId: string): boolean => {
    try {
      const wsAnim = JSON.parse(readFileSync(workspaceAnimFile(wsId), "utf8")) as { animation?: AnimationStyle[] };
      return !!wsAnim.animation?.some((a) => a.id === animId);
    } catch {
      return false;
    }
  };
  if (isSafeWs(workspaceId)) {
    if (hasInWs(workspaceId)) return true;
    const owner = workspaceOwnerFor(username, workspaceId);
    if (owner && owner !== username && read(owner).animation?.some((a) => a.id === animId)) return true;
  }
  if (read(username).animation?.some((a) => a.id === animId)) return true;
  return ownedWorkspaceIds(username).some((projId) => projId !== workspaceId && hasInWs(projId));
}

const short = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;

/** The style fields a body carries, checked. A string is what is wrong with it. */
function clean(username: string, body: Record<string, unknown>, workspaceId?: string): EditingStyleInput | string {
  const out: EditingStyleInput = {};
  if (body.name !== undefined) {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) return "Give the style a name";
    if (name.length > STYLE_NAME_MAX) return `A style's name is at most ${STYLE_NAME_MAX} characters`;
    out.name = name;
  }
  if (body.notes !== undefined) {
    if (typeof body.notes !== "string") return "notes is text";
    const notes = body.notes.trim();
    if (notes.length > STYLE_NOTES_MAX) return `The notes are at most ${STYLE_NOTES_MAX} characters`;
    out.notes = notes;
  }
  const num = (v: unknown) => typeof v === "number" && Number.isFinite(v);
  if (body.versions !== undefined) {
    if (!num(body.versions)) return "versions is a number";
    out.versions = Math.round(Math.min(MAX_VERSIONS, Math.max(1, body.versions as number)));
  }
  if (body.targetS !== undefined) {
    if (!num(body.targetS)) return "targetS is a number of seconds";
    out.targetS = Math.round(Math.min(3600, Math.max(0, body.targetS as number)));
  }
  if (body.pace !== undefined) {
    if (!PACES.includes(body.pace as Pace)) return `pace is one of ${PACES.join(", ")}`;
    out.pace = body.pace as Pace;
  }
  if (body.punch !== undefined) {
    if (!num(body.punch)) return "punch is a number";
    out.punch = punchOf(body.punch as number);
  }
  if (body.grade !== undefined) {
    if (body.grade !== null && (!short(body.grade, 200) || !body.grade)) return "grade is a grade's id, or null";
    out.grade = body.grade as string | null;
  }
  if (body.brollCollectionId !== undefined) {
    if (body.brollCollectionId !== null && (typeof body.brollCollectionId !== "string" || !folderOk(username, body.brollCollectionId, workspaceId))) return "Folder not found in the Media Library";
    out.brollCollectionId = body.brollCollectionId as string | null;
  }
  if (body.steps !== undefined) {
    const steps = body.steps === null ? null : cleanSteps(body.steps);
    if (typeof steps === "string") return steps;
    out.steps = steps;
  }
  if (body.animation !== undefined) {
    if (body.animation !== null && (typeof body.animation !== "string" || !animationExists(username, body.animation, workspaceId))) return "Animation style not found";
    out.animation = body.animation as string | null;
  }
  // one of the person's skills, by id; one that is not there (or is switched off) when an edit's script step runs adds nothing
  if (body.skill !== undefined) {
    if (body.skill !== null && (!short(body.skill, 100) || !body.skill)) return "skill is a skill's id, or null";
    out.skill = body.skill as string | null;
  }
  if (body.size !== undefined) {
    if (body.size === null || body.size === "footage") {
      out.size = null;
    } else {
      const z = body.size as { w?: unknown; h?: unknown };
      const known = z && typeof z === "object" && WORKING_SIZES.find((s) => s.w === z.w && s.h === z.h);
      if (!known) return `size is null/"footage" (the footage's own) or one of ${WORKING_SIZES.map((s) => `${s.w}x${s.h}`).join(", ")}`;
      out.size = { w: known.w, h: known.h };
    }
  }
  if (body.passes !== undefined) {
    if (typeof body.passes !== "boolean") return "passes is true or false";
    out.passes = body.passes;
  }
  if (body.playbook !== undefined) {
    const p = cleanPlaybook(body.playbook);
    if (typeof p === "string") return p;
    out.playbook = p;
  }
  return out;
}

const PLAYBOOK_SOURCES = 20;

/** A playbook as sent: null or no text takes it off. `by` is the route's word for who sent it (routes.ts); anything else reads as an AI's. */
export function cleanPlaybook(v: unknown): StylePlaybook | null | string {
  if (v === null) return null;
  const p = v as { text?: unknown; sources?: unknown; by?: unknown };
  if (!p || typeof p !== "object" || typeof p.text !== "string") return "playbook is { text, sources }, or null";
  const text = p.text.trim();
  if (!text) return null;
  if (text.length > PLAYBOOK_MAX) return `The playbook is at most ${PLAYBOOK_MAX} characters`;
  const given = p.sources === undefined ? [] : p.sources;
  if (!Array.isArray(given) || given.length > PLAYBOOK_SOURCES) return `sources is a list of at most ${PLAYBOOK_SOURCES}`;
  const sources: StylePlaybook["sources"] = [];
  for (const g of given as { title?: unknown; url?: unknown }[]) {
    if (!g || !short(g.url, 2000) || !/^https?:\/\/\S+$/i.test(g.url)) return "Each source is { title, url }, its url a web address";
    sources.push({ title: String(g.title ?? "").trim().slice(0, 200), url: g.url });
  }
  return { text, sources, at: Date.now(), by: p.by === "person" ? "person" : "ai" };
}

/**
 * A new style from the fields sent, or from an edit of the person's own (`from`): its choices are copied (versions,
 * target length, pace, punch-in, grade, B-roll folder, steps, working size, and the notes of the style it was made
 * with), never its brief, script or footage. `first`: New edit's "How do you like to work?" made it, so it is the one
 * New edit opens on and that screen is not shown again. A string is why it was refused.
 */
export function createStyle(
  username: string,
  body: Record<string, unknown>,
  from?: EditMeta,
  first = false,
  projectId?: string,
  workspaceId?: string,
): EditingStyle | string {
  const ws = workspaceId ?? projectId;
  const given = clean(username, body, ws);
  if (typeof given === "string") return given;
  if (!given.name) return "Give the style a name";
  const fromAnim = from ? animationOf(from) : undefined;
  const base = from
    ? { notes: from.style?.notes ?? "", versions: from.versions, targetS: from.targetS, pace: from.style?.pace ?? "tight", punch: punchOf(from.framing.punch), grade: from.bundle.grade, brollCollectionId: from.brollCollectionId, steps: from.steps ?? null, size: from.size ?? null, ...(fromAnim ? { animation: fromAnim } : {}), ...(from.style?.skill ? { skill: from.style.skill } : {}), ...(from.style?.passes ? { passes: true } : {}) }
    : PLAIN;
  const now = Date.now();
  const style: EditingStyle = { ...base, ...given, name: given.name, id: randomUUID(), ...(ws ? { projectId: ws } : {}), createdAt: now, updatedAt: now };
  if (isSafeWs(ws)) {
    const out = changeWorkspaceStyles(ws, (f) => {
      if (f.editing.length >= MAX_EDITING_STYLES) return `A workspace keeps at most ${MAX_EDITING_STYLES} editing styles: delete one first`;
      f.editing.push(style);
      if (first) {
        f.last = style.id;
        f.asked = true;
      }
      return style;
    });
    if (typeof out !== "string" && first) {
      change(username, (f) => {
        f.last = style.id;
        f.asked = true;
      });
    }
    return out;
  }
  return change(username, (f) => {
    if (f.editing.length >= MAX_EDITING_STYLES) return `An account keeps at most ${MAX_EDITING_STYLES} editing styles: delete one first`;
    f.editing.push(style);
    if (first) {
      f.last = style.id;
      f.asked = true;
    }
    return style;
  });
}

/** Workspace id holding editing style `id`, or null when stored in legacy account file or absent. */
function styleWorkspaceFor(username: string, id: string, ws?: string): string | null {
  if (isSafeWs(ws) && readWorkspaceStyles(ws).editing.some((s) => s.id === id)) return ws;
  if (read(username).editing.some((s) => s.id === id)) return null;
  for (const projId of ownedWorkspaceIds(username)) {
    if (projId === ws) continue;
    if (readWorkspaceStyles(projId).editing.some((s) => s.id === id)) return projId;
  }
  return null;
}

/** Mutates an editing style in whichever workspace or account file owns it. False: no such style or callback skipped. */
export function mutateStyle(username: string, id: string, fn: (s: EditingStyle) => boolean | void, workspaceId?: string): boolean {
  const ws = workspaceId ?? workspaceScope.getStore()?.id;
  const targetWs = styleWorkspaceFor(username, id, ws);
  const run = (f: Saved): boolean | string => {
    const s = f.editing.find((x) => x.id === id);
    if (!s) return "gone";
    if (fn(s) === false) return "skip";
    return true;
  };
  const out = targetWs ? changeWorkspaceStyles(targetWs, run) : change(username, run);
  return out === true;
}

/** Changes the fields sent. Null: no such style. A string is why it was refused. */
export function updateStyle(username: string, id: string, body: Record<string, unknown>, workspaceId?: string): EditingStyle | string | null {
  const ws = workspaceId ?? workspaceScope.getStore()?.id;
  const given = clean(username, body, ws);
  if (typeof given === "string") return given;
  const targetWs = styleWorkspaceFor(username, id, ws);
  const apply = (f: Saved): EditingStyle | null => {
    const at = f.editing.findIndex((s) => s.id === id);
    if (at < 0) return null;
    return (f.editing[at] = { ...f.editing[at]!, ...given, updatedAt: Date.now() });
  };
  return targetWs ? changeWorkspaceStyles(targetWs, apply) : change(username, apply);
}

/** False: no such style. */
export function deleteStyle(username: string, id: string, workspaceId?: string): boolean {
  const ws = workspaceId ?? workspaceScope.getStore()?.id;
  const targetWs = styleWorkspaceFor(username, id, ws);
  if (targetWs) {
    const removedWs = changeWorkspaceStyles(targetWs, (f) => {
      const n = f.editing.length;
      f.editing = f.editing.filter((s) => s.id !== id);
      if (f.last === id) delete f.last;
      return f.editing.length < n;
    });
    if (removedWs) {
      change(username, (f) => {
        if (f.last === id) delete f.last;
        if (f.defaults) f.defaults = Object.fromEntries(Object.entries(f.defaults).filter(([, v]) => v !== id));
      });
      return true;
    }
  }
  return change(username, (f) => {
    const n = f.editing.length;
    f.editing = f.editing.filter((s) => s.id !== id);
    if (f.last === id) delete f.last;
    if (f.defaults) f.defaults = Object.fromEntries(Object.entries(f.defaults).filter(([, v]) => v !== id));
    return f.editing.length < n;
  });
}

/** What an edit keeps of its style. */
export const styleCopy = (s: EditingStyle): EditStyleCopy => ({ id: s.id, name: s.name, notes: s.notes, pace: s.pace, ...(s.animation ? { animation: s.animation } : {}), ...(s.skill ? { skill: s.skill } : {}), ...(s.passes ? { passes: true as const } : {}) });

/**
 * The one block an edit's style adds to the script step's prompt, after the installed packs' text: the person's own
 * notes, marked as theirs. Nothing for an edit with no style, or a style with no notes. Cut to the caps here too, so
 * a file changed by hand can never send more. With the edit (`now`: the plan and script steps), what the style as it
 * is now adds after the notes too (styleLayers); a style with no playbook and nothing learned adds nothing more.
 */
export async function styleBlock(style: EditStyleCopy | undefined, now?: Pick<EditMeta, "id" | "createdBy" | "projectId"> & { workspaceId?: string }): Promise<string> {
  // on a computer the style as it is now is the server's (work/serve.ts): the held job's edit and its style
  if (now && onComputer.on) return ask("styleBlock");
  return now ? styleLayers({ ...now, style }) : notesBlock(style);
}

const notesBlock = (style: Pick<EditStyleCopy, "name" | "notes"> | undefined): string => {
  const notes = (style?.notes ?? "").trim().slice(0, STYLE_NOTES_MAX);
  return notes ? `Editing style ${JSON.stringify(String(style!.name).slice(0, STYLE_NAME_MAX))}, in the author's own words:\n${notes}` : "";
};

/* ---- a style that learns (tasks/flywheel stage 5): its playbook and what finished edits taught ---- */

/** × on one of the style's learned entries, for good: the edit is kept on the style's `unlearned`, so approving it again
 * teaches nothing (finished.ts keepLearned). False: no such style or entry. */
export function removeLearned(username: string, styleId: string, editId: string, workspaceId?: string): boolean {
  return mutateStyle(
    username,
    styleId,
    (s) => {
      if (!s.learned?.some((l) => l.editId === editId)) return false;
      s.learned = s.learned.filter((l) => l.editId !== editId);
      s.unlearned = [...(s.unlearned ?? []), editId];
    },
    workspaceId,
  );
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`);

export const LEARNED_INTRO = "From edits the author approved in this style, in this workspace. Examples of their taste, not rules: the brief and the footage of this edit decide.";

/** The playbook as a prompt reads it, marked as researched, cut to its cap; nothing without one. */
function playbookBlock(p: StylePlaybook | null | undefined): string {
  const text = (p?.text ?? "").trim().slice(0, PLAYBOOK_MAX);
  if (!text) return "";
  return `${p!.by === "person" ? "Researched reference for this kind of edit, as the author keeps it" : "Researched reference for this kind of edit, written from research and not by the author (their notes and the brief come first)"}:\n${text}`;
}

/**
 * Learned entries as a prompt reads them: the approved cuts' numbers, then the author's own lines word for word, newest
 * first, whole lines while they fit in LEARNED_PROMPT_MAX (a newest line longer than that alone is cut). Nothing for none.
 */
export function learnedBlock(list: StyleLearned[]): string {
  const cuts = list.filter((l) => l.cut.shots > 0).map((l) => cutLine(l.cut));
  const lines: string[] = [];
  let used = 0;
  for (const t of list.flatMap((l) => [...l.notes].reverse())) {
    const line = `- ${oneLine(t)}`;
    const need = line.length + (lines.length ? 1 : 0);
    if (used + need > LEARNED_PROMPT_MAX) {
      if (!lines.length) lines.push(clip(line, LEARNED_PROMPT_MAX));
      break;
    }
    lines.push(line);
    used += need;
  }
  if (!cuts.length && !lines.length) return "";
  return [
    LEARNED_INTRO,
    cuts.length > 0 && `Cuts the author approved in this style here: ${cuts.join("; ")}.`,
    lines.length > 0 && `What the author said about them on the way, word for word, newest first:\n${lines.join("\n")}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * What an edit's style adds to its plan and script steps: the notes of the copy it was made with (styleBlock), then,
 * from the style as it is now, its playbook and what edits approved in it taught in the edit's own workspace (the edit
 * itself left out). A style with neither gives styleBlock's text exactly. The workspace is the brand (`projectId`; an
 * edit with none matches entries of edits with none), never the library's `workspaceId`.
 */
export function styleLayers(edit: Pick<EditMeta, "id" | "createdBy" | "projectId"> & { workspaceId?: string; style?: EditStyleCopy }): string {
  // the style is the workspace's (store.ts ownerOf), also on an edit a teammate made
  return layersOf(edit.style, edit.style ? findStyle(ownerOf(edit), edit.style.id, edit.projectId) : null, edit);
}

/**
 * styleLayers' text for a style kept somewhere else (a plug-in's own editor keeps its styles): the notes of the copy the
 * edit was made with, then the style as it is now (`now`): its playbook and what approved edits taught in the edit's own
 * workspace, the edit itself left out.
 */
export function layersOf(
  copy: Pick<EditStyleCopy, "name" | "notes"> | undefined,
  now: Pick<EditingStyle, "playbook" | "learned"> | null | undefined,
  edit: { id: string; projectId?: string; createdBy?: string },
): string {
  const here = (now?.learned ?? []).filter((l) => l.workspaceId === (edit.projectId ?? "") && l.editId !== edit.id).slice(0, LEARNED_MAX);
  return [notesBlock(copy), playbookBlock(now?.playbook), learnedBlock(here), keptBlock(edit)].filter(Boolean).join("\n\n");
}

/**
 * What the edit's maker asked the assistant to keep (lib/memory.ts: their own words, their list in Settings → Memory):
 * the standing rules its chat follows, read by the steps that make an edit too, so a preference said once holds in
 * the first cut and not only in the chat after it. The ones about them, then their workspace's. "" with none.
 */
function keptBlock(edit: { projectId?: string; createdBy?: string }): string {
  if (!edit.createdBy) return "";
  const { mine, here } = memoryFor(edit.createdBy, edit.projectId ?? "");
  const lines = [...mine, ...here].map((f) => `- ${f.text}`);
  return lines.length ? `Standing rules the person asked to be kept, from their chats (their list: Settings, Memory). Follow the ones that speak to this work:\n${lines.join("\n")}` : "";
}

/**
 * The footage profile's second line: what was finished in a workspace, from the learned entries of all the person's
 * styles: `Finished here: 3 "Hard edit" edits, 22 to 25 s.` Empty with none.
 */
export async function finishedProfile(username: string, workspaceId: string): Promise<string> {
  if (onComputer.on) return ask("finishedProfile");
  const byId = new Map<string, EditingStyle>();
  const base = isSafeWs(workspaceId) ? mergedStylesForWorkspace(username, workspaceId).styles : read(username).editing;
  for (const s of base) byId.set(s.id, s);
  for (const projId of ownedWorkspaceIds(username)) {
    if (projId === workspaceId) continue;
    for (const s of readWorkspaceStyles(projId).editing) {
      if (!byId.has(s.id)) byId.set(s.id, s);
    }
  }
  const list = [...byId.values()];
  const parts = list
    .map((s) => {
      const here = (s.learned ?? []).filter((l) => l.workspaceId === workspaceId);
      const secs = here.map((l) => l.cut.seconds).filter((n) => n > 0);
      const lo = Math.min(...secs);
      const hi = Math.max(...secs);
      return { n: here.length, text: `${here.length} ${JSON.stringify(s.name)} edit${here.length === 1 ? "" : "s"}${secs.length ? `, ${lo === hi ? lo : `${lo} to ${hi}`} s` : ""}` };
    })
    .filter((p) => p.n > 0)
    .sort((a, b) => b.n - a.n);
  return parts.length ? `Finished here: ${parts.map((p) => p.text).join("; ")}.` : "";
}
