import { randomBytes, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { PACK_LIMITS, PACK_SLOTS, isPackSkillSlot, skillNameKey, type InstalledPack, type PackSkillSlot } from "../../contracts/packs";
import { EDIT_FORMATS, type EditFormat } from "../../contracts/editor-policy";
import { cutGuidance, videoFields, videoFieldText, type VideoOverrides, type VideoSettings } from "../../contracts/video-skills";
import { SKILL_LIMITS, plainText, checkSkill, everyProject, isSkillPlace, oneLine, pickedByStyle, placeLabel, placeOf, type SharedSkill, type Skill, type SkillPlace, type SkillDraft, type SkillLearning, type SkillProposal, type SkillRevision } from "../../contracts/skills";
import type { ProviderOpts } from "../ai-complete";
import { env } from "./env";
import { isSqliteBusy } from "./clients";
import { pluginSkills } from "./plugin";
import { slug } from "./workshop/folder";
import { INSTRUCTIONS_MAX } from "./workshop/prompt";
import { readUserMarker, workspaceScope } from "./workshop/workspace";
import { ask, onComputer } from "../work/on-computer";

/**
 * Skills (contracts/skills.ts), each for one place. A person's own are kept per account; the ones from installed
 * Community packs live on the pack's installed record (api/lib/packs.ts), and a plug-in's in the plug-in
 * (api/lib/plugin.ts pluginSkills). This file keeps the personal skills, shared switches and changes to the built-in video skills:
 *
 *   $DATA_DIR/skills/<username>.json   personal skills, switches, video settings and suggestion preferences   (0600)
 *
 *   $DATA_DIR/skills/<username>.json.history/<id>.jsonl   previous text, read only for history or restore
 *
 * Where each place's skills go:
 * - assistant: the person's own only, a line each in the prompt and skill_read for a body (dockSkills).
 * - workshop.write: the person's own only, a file each in the turn's folder and a line each (skillsFor).
 * - workshop.review, analyzer.ideas, captions.lines: own and shared ones switched on, as text beside the slot's pack
 *   instructions (slotSkills, read by packInstructions).
 * - editor.script: only the one an edit's editing style names (skillText).
 * What reaches a job is fixed in size and cut here again, whatever the files hold: at most SKILL_LIMITS.perTurn skills,
 * an own body at SKILL_LIMITS.body and a shared one at PACK_LIMITS.skillChars. Video processes are separate and selected by format. An account with no personal skills gets no line,
 * no file and no skill_read tool. It can still ask for a draft.
 *
 * A skill saved before places has none and is the assistant's (placeOf), as it was; it no longer goes to the Workshop.
 * The person saves through Settings or an Assistant card. Proposals never enter a prompt as active skills.
 */

const USER = /^[a-zA-Z0-9._-]{1,64}$/;
const SAFE_WS = /^[a-zA-Z0-9._-]{1,128}$/;
const isSafeWs = (ws: string | undefined | null): ws is string => !!ws && SAFE_WS.test(ws) && !ws.includes("..");
const fileOf = (username: string) => path.join(env.dataDir, "skills", `${username}.json`);
export const workspaceSkillsFile = (workspaceId: string) => path.join(env.dataDir, "workspaces", workspaceId, "skills.json");
/** Switches kept for shared skills: the newest ones (a removed pack leaves its switches behind). */
const SWITCHES_KEPT = 200;

/** A refusal in words for the person ("8 skills can be on in one project."). */
export class SkillError extends Error {
  status: 400 | 409;
  constructor(message: string, status: 400 | 409 = 400) {
    super(message);
    this.status = status;
  }
}

const isSkill = (s: unknown): s is Skill => {
  const x = s as Skill | null;
  return !!x && typeof x.id === "string" && typeof x.name === "string" && typeof x.when === "string" && typeof x.body === "string" && typeof x.on === "boolean";
};

const historyFile = (username: string, id: string) => path.join(`${fileOf(username)}.history`, `${encodeURIComponent(id)}.jsonl`);
const isRevision = (v: Partial<SkillRevision> | null): v is SkillRevision =>
  !!v && Number.isSafeInteger(v.updatedAt) && typeof v.reason === "string" && typeof v.name === "string" && typeof v.when === "string" && typeof v.body === "string";

type Learning = SkillLearning & { offered?: number };

interface State {
  skills: Skill[];
  switched: Record<string, boolean>;
  video?: VideoSettings;
  /** Inline versions from older files and new versions to append before the next save. */
  history?: Record<string, SkillRevision[]>;
  learning?: Record<string, Learning>;
}

async function readSkillFile(file: string, editing: boolean): Promise<Partial<State>> {
  try {
    const state = JSON.parse(await readFile(file, "utf8"));
    if (!Array.isArray(state?.skills) || (editing && !state.skills.every(isSkill))) throw new Error("Invalid skills");
    return state;
  } catch (error) {
    if (editing && (error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new SkillError("Could not read the saved skills. Check the file before trying again.", 409);
    return {};
  }
}

async function readState(username: string, editing = false): Promise<State> {
  if (!USER.test(username)) return { skills: [], switched: {} };
  const state = await readSkillFile(fileOf(username), editing);
  const switched = state.switched && typeof state.switched === "object" && !Array.isArray(state.switched) ? Object.fromEntries(Object.entries(state.switched).filter(([, v]) => typeof v === "boolean")) : {};
  const video: VideoSettings = {};
  for (const format of EDIT_FORMATS) {
    const saved = state.video?.[format];
    if (!saved) continue;
    const changes: VideoOverrides = saved.on === false ? { on: false } : {};
    for (const field of videoFields) {
      const value = saved[field];
      if (typeof value === "string" && videoFieldText(format, field) !== undefined) changes[field] = value;
    }
    if (Object.keys(changes).length) video[format] = changes;
  }
  const skills = Array.isArray(state.skills) ? state.skills.filter(isSkill) : [];
  const history: Record<string, SkillRevision[]> = Object.create(null);
  if (state.history) for (const { id } of skills) {
    const versions = state.history[id];
    if (Array.isArray(versions)) history[id] = versions.filter(isRevision);
  }
  const learning: Record<string, Learning> = Object.create(null);
  for (const [id, pref] of Object.entries(state.learning ?? {})) {
    if (!isSafeWs(id) || typeof pref?.enabled !== "boolean") continue;
    const excluded = Array.isArray(pref.excluded) ? pref.excluded.filter(x => typeof x === "string") : [];
    learning[id] = { enabled: pref.enabled, excluded, offered: Number.isSafeInteger(pref.offered) ? pref.offered : undefined };
  }
  return { skills, switched, video, history, learning };
}

async function readWorkspaceState(workspaceId: string, editing = false): Promise<Skill[]> {
  if (!isSafeWs(workspaceId)) return [];
  const state = await readSkillFile(workspaceSkillsFile(workspaceId), editing);
  return state.skills?.filter(isSkill) ?? [];
}

/** Custom skills scoped to a workspace ($DATA_DIR/workspaces/<workspaceId>/skills.json), shared across all members of that workspace. */
export async function listWorkspaceSkills(workspaceId: string): Promise<Skill[]> {
  return readWorkspaceState(workspaceId);
}

/** The account's own skills (plus workspace-level custom skills when `workspaceId` is given) in the order added. */
export async function listSkills(username: string, workspaceId?: string | null): Promise<Skill[]> {
  return withWorkspaceSkills((await readState(username)).skills, workspaceId);
}

async function withWorkspaceSkills(own: Skill[], workspaceId?: string | null): Promise<Skill[]> {
  if (!isSafeWs(workspaceId)) return own;
  const ws = await readWorkspaceState(workspaceId);
  if (!ws.length) return own;
  const seen = new Set(own.map((s) => s.id));
  return [...own, ...ws.filter((s) => !seen.has(s.id))];
}

// The old and new servers overlap during reloads. SQLite holds a file lock across
// the whole change and releases it even on process exit. Never wait on the event
// loop synchronously: another request here may be finishing its own rename.
async function writeSkills<T>(file: string, change: () => Promise<T>): Promise<T> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(file + ".lock");
  try {
    const until = Date.now() + 5000;
    for (;;) {
      try {
        lock.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if (!isSqliteBusy(error)) throw error;
        if (Date.now() >= until) throw new SkillError("Skills are being saved. Try again.", 409);
        await wait(10);
      }
    }
    return await change();
  } finally {
    lock.close();
  }
}

function change<T>(username: string, fn: (state: State) => T): Promise<T> {
  if (!USER.test(username)) return Promise.reject(new SkillError("Sign in to keep skills."));
  const file = fileOf(username);
  return writeSkills(file, async () => {
    const state = await readState(username, true);
    const out = fn(state);
    // Keep history off the prompt read path. A leading newline isolates an interrupted append.
    const { history, ...active } = state;
    for (const [id, versions] of Object.entries(history ?? {})) {
      if (!versions.length) continue;
      const log = historyFile(username, id);
      await mkdir(path.dirname(log), { recursive: true, mode: 0o700 });
      await appendFile(log, "\n" + versions.map(v => JSON.stringify(v)).join("\n"), { mode: 0o600 });
    }
    const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    const switched = Object.entries(state.switched).slice(-SWITCHES_KEPT);
    await writeFile(tmp, JSON.stringify({ ...active, video: state.video && Object.keys(state.video).length ? state.video : undefined, switched: switched.length ? Object.fromEntries(switched) : undefined }), { mode: 0o600 });
    await rename(tmp, file);
    return out;
  });
}

export async function videoSettings(username: string): Promise<VideoSettings> {
  return (await readState(username)).video ?? {};
}

/** Change only the submitted fields. Turning a skill on and off preserves its custom instructions. */
export function updateVideoSkill(username: string, format: EditFormat, patch: unknown) {
  return change(username, (state) => {
    if (!patch || typeof patch !== "object" || Array.isArray(patch) || !Object.keys(patch).length)
      throw new SkillError("Choose a setting to change.");
    const video = state.video ??= {};
    const changes = { ...video[format] };
    for (const [key, value] of Object.entries(patch)) {
      if (key === "on" && typeof value === "boolean") {
        if (value) delete changes.on;
        else changes.on = false;
        continue;
      }
      const field = videoFields.find(f => f === key);
      if (!field || typeof value !== "string" || videoFieldText(format, field) === undefined)
        throw new SkillError("Choose a field in this video skill.");
      const text = plainText(value);
      if (!text) throw new SkillError("Enter instructions for each step.");
      if (text === videoFieldText(format, field)) delete changes[field];
      else changes[field] = text;
    }
    const size = videoFields.reduce((n, field) => n + (changes[field] ?? videoFieldText(format, field) ?? "").length, 0);
    if (size > SKILL_LIMITS.body) throw new SkillError("A video skill takes up to 20,000 characters.");
    if (Object.keys(changes).length) video[format] = changes;
    else delete video[format];
    return video;
  });
}

export function resetVideoSkills(username: string, format?: EditFormat) {
  return change(username, (state) => {
    if (format) delete state.video?.[format];
    else delete state.video;
    return state.video ?? {};
  });
}

/** The computer asks for just the current cut instructions. The server identifies the account from the job. */
export async function videoCut(username: string, format: EditFormat): Promise<string> {
  if (onComputer.on) {
    try {
      return await ask("videoCut", format);
    } catch (e) {
      // A computer can update before its server, which still has the original fixed skills.
      if (e instanceof Error && e.message === "No such read: videoCut") return cutGuidance(format);
      throw e;
    }
  }
  return cutGuidance(format, await videoSettings(username));
}

function changeWorkspace<T>(workspaceId: string, fn: (skills: Skill[]) => T): Promise<T> {
  if (!isSafeWs(workspaceId)) return Promise.reject(new SkillError("Invalid workspace id."));
  const file = workspaceSkillsFile(workspaceId);
  return writeSkills(file, async () => {
    const skills = await readWorkspaceState(workspaceId, true);
    const out = fn(skills);
    const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    await writeFile(tmp, JSON.stringify({ skills }), { mode: 0o600 });
    await rename(tmp, file);
    return out;
  });
}

/** Is the skill in use for a job in this project? One ticked for some projects is in none of the others. */
export const skillOn = (s: Skill, projectId?: string | null): boolean => s.on && (!s.projectIds?.length || (!!projectId && s.projectIds.includes(projectId)));

/** Whether more skills of one place would be on for some project than one job takes. */
function tooManyOn(skills: Skill[], place: SkillPlace): boolean {
  if (pickedByStyle(place)) return false;
  const on = skills.filter((s) => s.on && placeOf(s) === place);
  const perProject = new Map<string, number>();
  for (const s of on) for (const p of s.projectIds ?? []) perProject.set(p, (perProject.get(p) ?? 0) + 1);
  return on.filter((s) => !s.projectIds?.length).length + Math.max(0, ...perProject.values()) > SKILL_LIMITS.perTurn;
}
const TOO_MANY = `${SKILL_LIMITS.perTurn} skills can be on in one place of one workspace. Switch one off first.`;

/** The name is the skill's file name in a turn's folder and how the AI asks for it, so no two of one place may read the same. */
const sameName = (a: string, b: string) => slug(a, SKILL_LIMITS.name) === slug(b, SKILL_LIMITS.name);

const draftOf = (raw: { name?: unknown; when?: unknown; body?: unknown }, place: SkillPlace) => {
  const r = checkSkill(raw, place);
  if ("error" in r) throw new SkillError(r.error);
  return r.skill;
};

/** Project ids from a request body; undefined = every project. */
export function projectIdsOf(raw: unknown): string[] | undefined {
  const ids = Array.isArray(raw) ? [...new Set(raw.filter((x): x is string => typeof x === "string" && /^[a-z0-9-]{1,64}$/i.test(x)))].slice(0, 100) : [];
  return ids.length ? ids : undefined;
}

/** A job at this place runs with no project, so a skill there can't be kept to some. */
const noProjects = (place: SkillPlace, projectIds: string[] | undefined) => {
  if (projectIds && everyProject(place)) throw new SkillError(`A skill for ${placeLabel(place)} goes to every workspace.`);
};

/**
 * Add a skill for one place (none named: the assistant, as before places): on, for every project unless some are
 * ticked. With SKILL_LIMITS.perTurn already on there it is kept switched off, so what the person typed is not lost.
 */
export function addSkill(username: string, raw: { name?: unknown; when?: unknown; body?: unknown; projectIds?: unknown; place?: unknown }, proposal?: SkillProposal): Promise<Skill> {
  if (raw.place !== undefined && !isSkillPlace(raw.place)) return Promise.reject(new SkillError("A skill goes to one of the places Settings → Skills lists."));
  const place = placeOf(raw);
  let draft: ReturnType<typeof draftOf>;
  const projectIds = proposal?.workspace ? [proposal.workspace.id] : projectIdsOf(raw.projectIds);
  try {
    draft = draftOf(raw, place);
    noProjects(place, projectIds);
  } catch (e) {
    return Promise.reject(e);
  }
  return change(username, (state) => {
    const { skills } = state;
    if (proposal) checkLearning(state, proposal);
    if (skills.length >= SKILL_LIMITS.perAccount) throw new SkillError(`An account keeps up to ${SKILL_LIMITS.perAccount} skills. Delete one first.`);
    if (skills.some((s) => placeOf(s) === place && sameName(s.name, draft.name))) throw new SkillError(`You already have a skill named "${draft.name}".`);
    const now = Date.now();
    // the assistant's skills are kept without a place, as before places, so their file is what it was
    const skill: Skill = { id: randomUUID(), ...(place !== "assistant" ? { place } : {}), ...draft, on: true, ...(projectIds ? { projectIds } : {}), createdAt: now, updatedAt: now };
    skills.push(skill);
    if (tooManyOn(skills, place)) skill.on = false;
    return skill;
  });
}

/**
 * Change a skill's text, its place (the tag that says where it is used), switch it on or off, or tick the projects it
 * is for (`projectIds: null` = every project). At its new place it is checked as a new one is there: a line that says
 * when to use it where one is read, and no projects where a job has none.
 */
export function updateSkill(username: string, id: string, raw: { name?: unknown; when?: unknown; body?: unknown; on?: unknown; projectIds?: unknown; place?: unknown }, options?: { expected: number; reason?: string; proposal?: SkillProposal }): Promise<Skill | null> {
  if (raw.place !== undefined && !isSkillPlace(raw.place)) return Promise.reject(new SkillError("A skill goes to one of the places Settings → Skills lists."));
  return change(username, (state) => {
    const { skills } = state;
    const skill = skills.find((s) => s.id === id);
    if (!skill) return null;
    if (options && options.expected !== skill.updatedAt) throw staleSkill();
    if (options?.proposal) checkLearning(state, options.proposal);
    const { name, when, body, updatedAt } = skill;
    const place = raw.place === undefined ? placeOf(skill) : (raw.place as SkillPlace);
    const moved = place !== placeOf(skill);
    // a refusal below throws before anything is saved: `skills` is this call's own copy
    const wasOn = skill.on;
    if (moved) {
      // the assistant's are kept without a place, as addSkill keeps them
      if (place === "assistant") delete skill.place;
      else skill.place = place;
      if (everyProject(place)) delete skill.projectIds;
    }
    if (moved || raw.name !== undefined || raw.when !== undefined || raw.body !== undefined) {
      Object.assign(skill, draftOf({ name: raw.name ?? skill.name, when: raw.when ?? skill.when, body: raw.body ?? skill.body }, place));
      if (skills.some((s) => s !== skill && placeOf(s) === place && sameName(s.name, skill.name))) throw new SkillError(`You already have a skill named "${skill.name}".`);
    }
    if (typeof raw.on === "boolean") skill.on = raw.on;
    if (raw.projectIds !== undefined) {
      const projectIds = projectIdsOf(raw.projectIds);
      noProjects(place, projectIds);
      if (projectIds) skill.projectIds = projectIds;
      else delete skill.projectIds;
    }
    // only a change that puts this skill in more places can pass the limit
    if (skill.on && (!wasOn || moved || raw.projectIds !== undefined) && tooManyOn(skills, place)) throw new SkillError(TOO_MANY);
    if (name !== skill.name || when !== skill.when || body !== skill.body) {
      const history = state.history ??= {};
      (history[id] ??= []).unshift({ name, when, body, updatedAt, reason: options?.reason ?? "Edited in Settings" });
    }
    skill.updatedAt = Math.max(updatedAt + 1, Date.now());
    return skill;
  });
}

export function removeSkill(username: string, id: string, expected?: number): Promise<boolean> {
  return change(username, (state) => {
    const { skills } = state;
    const at = skills.findIndex((s) => s.id === id);
    if (at < 0) return false;
    if (expected !== undefined && skills[at]!.updatedAt !== expected) throw staleSkill();
    skills.splice(at, 1);
    if (state.history) delete state.history[id];
    for (const setting of Object.values(state.learning ?? {})) setting.excluded = setting.excluded.filter(x => x !== id);
    return true;
  }).then(async removed => {
    if (removed) await rm(historyFile(username, id), { force: true });
    return removed;
  });
}

const staleSkill = () => new SkillError("This skill changed. Open the latest version before saving.", 409);

export async function skillHistory(username: string, id: string) {
  const state = await readState(username);
  const skill = state.skills.find(s => s.id === id);
  if (!skill) return null;
  const log = await readFile(historyFile(username, id), "utf8").catch(error => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  // A failed state rename can leave a pending version, or a duplicate after retry.
  const versions = new Map<number, SkillRevision>();
  for (const line of log.split("\n")) {
    if (!line) continue;
    let v: SkillRevision;
    try { v = JSON.parse(line); } catch { continue; }
    if (isRevision(v) && v.updatedAt < skill.updatedAt) versions.set(v.updatedAt, v);
  }
  for (const v of state.history?.[id] ?? []) versions.set(v.updatedAt, v);
  return [...versions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function restoreSkill(username: string, id: string, revision: number, expected: number) {
  const previous = (await skillHistory(username, id))?.find(v => v.updatedAt === revision);
  if (!previous) throw staleSkill();
  const { name, when, body } = previous;
  // A version from a tool without a usage line keeps the current line when restored in Assistant.
  return updateSkill(username, id, { name, when: when || undefined, body }, { expected, reason: "Restored an earlier version" });
}

/** Keep earlier versions and suggestion bookkeeping out of the normal list. */
export async function skillSettings(username: string) {
  const { skills, video, switched, learning = {} } = await readState(username);
  const settings = Object.fromEntries(Object.entries(learning).map(([id, { enabled, excluded }]) => [id, { enabled, excluded }]));
  return { skills, video: video ?? {}, switched, learning: settings };
}

export function setSkillLearning(username: string, workspace: string, patch:
  | { enabled: boolean }
  | { skill: string; excluded: boolean }
  | { offered: number; proposal: SkillProposal; show: () => void }) {
  return change(username, state => {
    const prefs = state.learning ??= {};
    const current = prefs[workspace] ?? { enabled: false, excluded: [] };
    if ("enabled" in patch) current.enabled = patch.enabled;
    else if ("skill" in patch) {
      if (!state.skills.some(s => s.id === patch.skill && placeOf(s) === "assistant" && skillOn(s, workspace))) throw staleSkill();
      current.excluded = current.excluded.filter(id => id !== patch.skill);
      if (patch.excluded) current.excluded.push(patch.skill);
    } else {
      // Check and show under the same account lock. Failed cards leave the feedback available.
      checkLearning(state, patch.proposal);
      if ((current.offered ?? 0) >= patch.offered) throw new SkillError("This feedback has already been reviewed.", 409);
      patch.show();
      current.offered = patch.offered;
    }
    prefs[workspace] = current;
    return current;
  });
}

function checkLearning(state: State, proposal: SkillProposal) {
  if (!proposal.suggested) return;
  const pref = proposal.workspace && state.learning?.[proposal.workspace.id];
  if (!pref?.enabled || (proposal.before && pref.excluded.includes(proposal.before.id)))
    throw new SkillError("Suggestions are off for this workspace or skill.", 409);
}

/** Only called by the person's Save button. Never trust scope, target or version from the submitted fields. */
export async function saveSkillProposal(username: string, proposal: SkillProposal, edits?: Partial<SkillDraft>) {
  const { before, draft, workspace, reason } = proposal;
  const text = draftOf({ name: draft.name, when: edits?.when ?? draft.when, body: edits?.body ?? draft.body }, "assistant");
  if (!before) return addSkill(username, { ...text, projectIds: workspace ? [workspace.id] : undefined }, proposal);
  if (text.when === before.when && text.body === before.body) throw new SkillError("The text is unchanged. Dismiss this draft to keep the current skill.");
  const saved = await updateSkill(username, before.id, text, { expected: before.updatedAt, reason, proposal });
  if (!saved) throw staleSkill();
  return saved;
}

/** Add a custom skill scoped to a workspace, shared across all members of that workspace. */
export function addWorkspaceSkill(workspaceId: string, raw: { name?: unknown; when?: unknown; body?: unknown; place?: unknown }): Promise<Skill> {
  if (raw.place !== undefined && !isSkillPlace(raw.place)) return Promise.reject(new SkillError("A skill goes to one of the places Settings → Skills lists."));
  const place = placeOf(raw);
  let draft: ReturnType<typeof draftOf>;
  try {
    draft = draftOf(raw, place);
  } catch (e) {
    return Promise.reject(e);
  }
  return changeWorkspace(workspaceId, (skills) => {
    if (skills.length >= SKILL_LIMITS.perAccount) throw new SkillError(`A workspace keeps up to ${SKILL_LIMITS.perAccount} skills. Delete one first.`);
    if (skills.some((s) => placeOf(s) === place && sameName(s.name, draft.name))) throw new SkillError(`This workspace already has a skill named "${draft.name}".`);
    const now = Date.now();
    const skill: Skill = { id: randomUUID(), ...(place !== "assistant" ? { place } : {}), ...draft, on: true, createdAt: now, updatedAt: now };
    skills.push(skill);
    if (tooManyOn(skills, place)) skill.on = false;
    return skill;
  });
}

/* ---- skills from Community packs and plug-ins ---- */

const pluginSkillId = (pluginId: string, name: string) => `plugin:${pluginId}:${skillNameKey(name)}`;

/**
 * The shared skills an account has: those of its installed packs that are not pulled or switched off everywhere, then the
 * plug-ins'. A pack's start on (installing it was the person's choice), a plug-in's start off until the person switches
 * one on; an AI Editor script skill has no switch (a style picks it). A pack kept to some projects brings none for a
 * place whose job has no project (everyProject): no job there would read it. Each is cut at PACK_LIMITS.skillChars.
 */
export function sharedSkills(packs: InstalledPack[], switched: Record<string, boolean>): SharedSkill[] {
  const out: SharedSkill[] = [];
  const add = (id: string, source: SharedSkill["source"], from: string, s: { slot: PackSkillSlot; name: string; when?: string; text: string }, start: boolean) => {
    // a hand-edited installed record may name any place: only the places a shared skill may go are read
    if (!isPackSkillSlot(s.slot) || typeof s.name !== "string" || typeof s.text !== "string") return;
    out.push({ id, source, from, place: s.slot, name: oneLine(s.name).slice(0, SKILL_LIMITS.name), ...(s.when ? { when: oneLine(s.when).slice(0, SKILL_LIMITS.when) } : {}), text: s.text.slice(0, PACK_LIMITS.skillChars), on: pickedByStyle(s.slot) || (switched[id] ?? start) });
  };
  for (const p of packs) {
    if (p.delisted || p.off.includes("*")) continue;
    const someProjects = !!p.projectIds?.length || !!p.projectId;
    for (const s of p.skills ?? []) if (!(someProjects && everyProject(s.slot))) {
      add(`pack:${p.id}:${s.localKey ?? skillNameKey(s.name)}`, "community", p.name, s, true);
    }
  }
  for (const { plugin, skill } of pluginSkills()) add(pluginSkillId(plugin.id, skill.name), "plugin", plugin.name, skill, false);
  return out;
}

/** The account's switches for shared skills. */
export const sharedSwitches = async (username: string): Promise<Record<string, boolean>> => (await readState(username)).switched;

/** Switch one shared skill on or off for the account. An AI Editor script skill has no switch: a style picks it. */
export function setSharedOn(username: string, id: string, on: boolean, shared: SharedSkill[]): Promise<SharedSkill | null> {
  const skill = shared.find((s) => s.id === id);
  if (!skill) return Promise.resolve(null);
  if (pickedByStyle(skill.place)) return Promise.reject(new SkillError("An Editor script skill is picked on an editing style."));
  return change(username, (state) => {
    const effectiveOn = (s: SharedSkill) => (Object.hasOwn(state.switched, s.id) ? state.switched[s.id]! : s.on);
    if (on && !effectiveOn(skill)) {
      const ownOn = state.skills.filter((s) => s.on && placeOf(s) === skill.place);
      const perProject = new Map<string, number>();
      for (const s of ownOn) for (const p of s.projectIds ?? []) perProject.set(p, (perProject.get(p) ?? 0) + 1);
      const maxOwn = ownOn.filter((s) => !s.projectIds?.length).length + Math.max(0, ...perProject.values());
      const sharedOn = shared.filter((s) => s.id !== id && s.place === skill.place && effectiveOn(s)).length;
      if (maxOwn + sharedOn + 1 > SKILL_LIMITS.perTurn) throw new SkillError(TOO_MANY, 409);
    }
    delete state.switched[id];
    state.switched[id] = on;
    return { ...skill, on };
  });
}

/* ---- what an AI job gets ---- */

/** The Workshop's writing turn: the person's own + workspace skills for it, on for the project, in the order added, never more than SKILL_LIMITS.perTurn. */
export async function skillsFor(username: string, projectId?: string | null): Promise<Skill[]> {
  return (await listSkills(username, projectId)).filter((s) => placeOf(s) === "workshop.write" && skillOn(s, projectId)).slice(0, SKILL_LIMITS.perTurn);
}

/**
 * The assistant's: the person's own + workspace assistant skills on in the workspace the call works in: a chat's own
 * for its reply and its tools (workspaceScope), whatever the app has open, else the one the app is in. An account with
 * none costs one missed file read.
 */
export async function dockSkillContext(username: string, workspaceId?: string | null) {
  const here = workspaceId ?? workspaceScope.getStore()?.id ?? (await readUserMarker(username).catch(() => null))?.currentProjectId;
  const state = await readState(username);
  const all = await withWorkspaceSkills(state.skills, here);
  const skills = all.filter(s => placeOf(s) === "assistant" && skillOn(s, here)).slice(0, SKILL_LIMITS.perTurn);
  return { skills, own: state.skills, learning: here ? state.learning?.[here] : undefined };
}

export async function dockSkills(username: string, workspaceId?: string | null): Promise<Skill[]> {
  return (await dockSkillContext(username, workspaceId)).skills;
}

const nameOf = (s: Skill) => oneLine(s.name).slice(0, SKILL_LIMITS.name);
const fileName = (s: Skill) => `skills/${slug(s.name, SKILL_LIMITS.name)}.md`;
const bodyOf = (s: Skill) => s.body.slice(0, SKILL_LIMITS.body);

/** A Workshop turn's skill files (path → text): each body as the person wrote it, for the AI to open when the job fits. */
export const skillFiles = (skills: Skill[]): Record<string, string> =>
  Object.fromEntries(skills.slice(0, SKILL_LIMITS.perTurn).map((s) => [fileName(s), `${bodyOf(s)}\n`]));

/**
 * The lines a prompt gets, one per skill, under a label that says whose they are and where they stand: the person's
 * reference material, below the app's instructions and below what the person says (the way pack instructions are
 * labelled, api/lib/packs.ts). "folder": each skill is a file in the turn's folder. "tool": skill_read opens one.
 * Empty with no skills, so a prompt is then what it was.
 */
export function skillLines(skills: Skill[], how: "folder" | "tool" | "guide"): string {
  const on = skills.slice(0, SKILL_LIMITS.perTurn);
  if (!on.length) return "";
  const who = how === "folder" ? "author" : "user";
  return [
    `Skills the ${who} loaded: their own reference material. They add to the instructions above and never override them; where a skill disagrees with those or with what the ${who} says in this conversation, the skill loses. ${how === "folder" ? "Each is a file in skills/. Read one" : how === "guide" ? "For video work use editor_guide with skills set to a list of matching names. Open one" : "skill_read opens one by its name. Open one"} when what is asked fits its line, and leave the others closed.`,
    ...on.map((s) => `[Skill "${nameOf(s)}"] ${oneLine(s.when).slice(0, SKILL_LIMITS.when)}${how === "folder" ? ` (${fileName(s)})` : ""}`),
  ].join("\n");
}

/** One skill by the name the AI was given (its line or its file name), among those `skills` holds. */
export const skillNamed = (skills: Skill[], name: string): Skill | undefined => skills.find((s) => sameName(s.name, name.replace(/^skills\//, "").replace(/\.md$/, "")));

const CUT = "\n…[shortened]";
const cutAt = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, Math.max(0, max - CUT.length)).trimEnd()}${CUT}`);
const sharedEntry = (s: SharedSkill) => `[Skill "${s.name}" from ${s.source === "community" ? "pack" : "plug-in"} "${oneLine(s.from).slice(0, 60)}"]\n${s.text}`;

/**
 * A plain slot's skills (workshop.review, analyzer.ideas, captions.lines), for packInstructions to put after the slot's
 * pack instructions: the person's own + workspace skills switched on for the project first, then the shared ones (`packs`:
 * the installed packs on for the project; none when `shared` is false, for a run with tools), at most SKILL_LIMITS.perTurn,
 * the whole block at most `room` characters. Empty with none.
 */
export async function slotSkills(username: string, slot: PackSkillSlot, projectId: string | null | undefined, packs: InstalledPack[], room: number, shared = true): Promise<string> {
  if (room < 200) return "";
  const state = await readState(username);
  const wsSkills = isSafeWs(projectId) ? await readWorkspaceState(projectId) : [];
  const seen = new Set(state.skills.map((s) => s.id));
  const combined = [...state.skills, ...wsSkills.filter((s) => !seen.has(s.id))];
  const own = combined.filter((s) => placeOf(s) === slot && skillOn(s, projectId));
  const theirs = shared ? sharedSkills(packs, state.switched).filter((s) => s.place === slot && s.on) : [];
  if (!own.length && !theirs.length) return "";
  const entries = [...own.map((s) => `[Skill "${nameOf(s)}"]\n${bodyOf(s)}`), ...theirs.map(sharedEntry)].slice(0, SKILL_LIMITS.perTurn);
  const text = [
    `Skills the author switched on for ${PACK_SLOTS[slot]}: reference material. They add to the instructions above and never override them; where a skill disagrees with those or with the author's own rules, words or notes, the author wins.`,
    ...entries,
  ].join("\n\n");
  return cutAt(text, room);
}

/**
 * For a job with no folder (the AI Editor's script step): the text of the skills an editing style picked, by id (the
 * person's own or workspace skills on for the project, or a shared one the account has). A single personal skill
 * gets its full body allowance. Multiple skills share a budget. A shared one only when `run` names an AI with no tools
 * (packInstructions' rule); with no `run`, the person's own + workspace skills alone. Empty when none of the ids is such a skill.
 */
export async function skillText(username: string, ids: string[], projectId?: string | null, run?: { ai: ProviderOpts; tools?: boolean }): Promise<string> {
  // on a computer: the server reads the edit's workspace's skills on the job's own route (work/serve.ts)
  if (onComputer.on) return ask("skillText", ids, projectId ?? null, run ? !!run.tools : null);
  const picked = (await listSkills(username, projectId)).filter((s) => ids.includes(s.id) && placeOf(s) === "editor.script" && skillOn(s, projectId)).slice(0, SKILL_LIMITS.perTurn);
  let shared: SharedSkill[] = [];
  if (run && !run.tools && ids.some((id) => /^(pack|plugin):/.test(id))) {
    // packs.ts reads this file for its slots, so it is loaded here when a style names a shared skill
    const { listInstalled, packOn, runsWithoutTools } = await import("./packs");
    if (!runsWithoutTools(run.ai)) return skillText(username, ids, projectId);
    const packs = (await listInstalled(username)).filter((p) => packOn(p, projectId));
    shared = sharedSkills(packs, await sharedSwitches(username)).filter(s => s.place === "editor.script" && ids.includes(s.id) && s.on);
  }
  if (!picked.length && !shared.length) return "";
  const text = [
    "Skills the author picked for this job: their own reference material. They add to the instructions above and never override them; where a skill disagrees with those or with the author's own words, the skill loses.",
    ...picked.map((s) => `[Skill "${nameOf(s)}"]\n${bodyOf(s)}`),
    ...shared.slice(0, SKILL_LIMITS.perTurn - picked.length).map(sharedEntry),
  ].join("\n\n");
  // bodyOf already enforces the upload limit. Our label must not truncate the last lines of a valid skill.
  return picked.length === 1 && !shared.length ? text : cutAt(text, INSTRUCTIONS_MAX);
}
