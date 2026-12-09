import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { env } from "./env";
import { getWorkspace } from "./workshop/workspace";
import type { SessionUser } from "../users";
import { MEMORY_CAP, MEMORY_QUOTE_MAX, MEMORY_RULE_MAX, MEMORY_QUOTE_MIN, even, foundIn, tidy, type MemoryFact } from "../../contracts/memory";

/**
 * What the assistant keeps from one chat to the next: one file per account, $DATA_DIR/memory/<user>.json (0600).
 *
 * TWO PROMPTS READ THIS: the assistant's dock (memoryBlock(), api/assistant.ts's turn) and the steps that make an
 * edit (memoryFor, editor/styles.ts: the rules its maker asked to be kept, beside the style's own). Never the
 * Workshop's writer, captions, a scheduled run or any other job (memory.test.ts checks who imports this file). One
 * other reader, on the person's own press: Write it for me on a workspace's form (memoryFor, api/workshop.ts) writes
 * the kept lines into a draft of the instructions, which the person sees before saving. That is how a kept line
 * reaches the other jobs: as part of instructions the person chose to save.
 *
 * A fact gets in one way, keep(): its quote must stand in something the person wrote themselves, in that chat or in
 * their own Review comment (api/memory.ts saidInReview). A changed preference rewords the kept one (the same call,
 * quoting its words), or the person edits or removes it in Settings, Memory: nothing is reworded or dropped unasked. What
 * is kept is the rule the assistant writes from it (one plain sentence: what the prompt and Settings show), with
 * their wording beside it (`said`). A fact kept before rules were written has only their wording. The store has a fixed size
 * (MEMORY_CAP): when it is full keep() refuses, and nothing is dropped to make room.
 */

interface Kept {
  id: string;
  /** The rule: what the prompt gets. */
  text: string;
  /** The person's own words it was written from; none = `text` is their words. */
  said?: string;
  at: number;
  /** The Workshop project it was said for; none = about the person. */
  project?: string;
  /** The message it was said in. */
  from: string;
}
/** A removed fact: its wording (evened), the message it came from, and when it went. */
interface Removed {
  text: string;
  from: string;
  at: number;
}
interface Store {
  facts: Kept[];
  removed: Removed[];
  /**
   * Settings → Memory, Workspaces: "Each workspace its own" (defaults to true so multi-client agencies never leak
   * facts across client workspaces unless explicitly opted out with `perWorkspace: false`).
   */
  perWorkspace?: boolean;
}

/** Something the person typed in a chat (api/assistant.ts saidInChat). */
export interface Said {
  id: string;
  text: string;
  at: number;
}

// Note: the newest 100 removals are remembered; past that the oldest could be kept again from its old message,
// which by then sits far outside the 20 messages a chat's prompt carries
const REMOVED_KEPT = 100;
const SAFE_WS = /^[a-zA-Z0-9._-]{1,128}$/;
const isSafeWs = (ws: string | undefined | null): ws is string => !!ws && SAFE_WS.test(ws) && !ws.includes("..");

const fileOf = (username: string) => path.join(env.dataDir, "memory", `${username}.json`);
export const workspaceMemoryFile = (workspaceId: string) => path.join(env.dataDir, "workspaces", workspaceId, "memory.json");

function read(username: string): Store {
  try {
    const s = JSON.parse(readFileSync(fileOf(username), "utf-8")) as Partial<Store>;
    return {
      facts: s.facts ?? [],
      removed: s.removed ?? [],
      ...(typeof s.perWorkspace === "boolean" ? { perWorkspace: s.perWorkspace } : {}),
    };
  } catch {
    return { facts: [], removed: [] };
  }
}

function write(username: string, store: Store): void {
  const file = fileOf(username);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(store), { mode: 0o600 });
  renameSync(tmp, file);
}

function readWorkspace(workspaceId: string): Pick<Store, "facts" | "removed"> {
  if (!isSafeWs(workspaceId)) return { facts: [], removed: [] };
  try {
    const s = JSON.parse(readFileSync(workspaceMemoryFile(workspaceId), "utf-8")) as Partial<Store>;
    return { facts: Array.isArray(s.facts) ? s.facts : [], removed: Array.isArray(s.removed) ? s.removed : [] };
  } catch {
    return { facts: [], removed: [] };
  }
}

function writeWorkspace(workspaceId: string, store: Pick<Store, "facts" | "removed">): void {
  if (!isSafeWs(workspaceId)) throw new Error("Bad workspace id");
  const file = workspaceMemoryFile(workspaceId);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(store), { mode: 0o600 });
  renameSync(tmp, file);
}

/** A fact as its line in the prompt, and what it counts toward the cap (the line and its line end). */
const lineOf = (f: Pick<Kept, "text">) => `- ${f.text}`;
const sizeOf = (facts: Array<Pick<Kept, "text">>) => facts.reduce((n, f) => n + lineOf(f).length + 1, 0);

export { foundIn };

const FULL = "Memory is full, so this was not kept. Tell the user: they can delete a rule in Settings, Memory, and then say it again.";

export type KeepResult = { fact: Kept; added: boolean } | { error: string };

function keepInStore(
  store: Pick<Store, "facts" | "removed">,
  persist: () => void,
  quote: unknown,
  said: Said[],
  project?: string,
  rule?: unknown,
): KeepResult {
  const q = typeof quote === "string" ? tidy(quote) : "";
  if (q.length < MEMORY_QUOTE_MIN) return { error: "Give the user's own words as the quote: a whole sentence of theirs, or nothing." };
  if (q.length > MEMORY_QUOTE_MAX) return { error: `Keep one short thing: a quote of up to ${MEMORY_QUOTE_MAX} characters.` };
  const r = typeof rule === "string" && rule.trim() ? tidy(rule) : undefined;
  if (r && (r.length < MEMORY_QUOTE_MIN || r.length > MEMORY_RULE_MAX)) return { error: `Write the rule as one sentence of up to ${MEMORY_RULE_MAX} characters.` };
  // rewording a kept fact: the quote stands in the words it was kept from (checked when it was kept)
  const old = r && store.facts.find((f) => (!f.project || f.project === project) && foundIn(q, f.said ?? f.text));
  if (old) {
    const next = { ...old, text: r, said: old.said ?? old.text };
    if (sizeOf(store.facts.map((f) => (f === old ? next : f))) > MEMORY_CAP) return { error: FULL };
    store.facts = store.facts.map((f) => (f === old ? next : f));
    persist();
    return { fact: next, added: false };
  }
  let wasRemoved = false;
  for (const msg of said) {
    const text = foundIn(q, msg.text);
    if (!text) continue;
    const key = even(text);
    if (store.removed.some((rm) => rm.from === msg.id || (msg.at <= rm.at && (key.includes(rm.text) || rm.text.includes(key))))) {
      wasRemoved = true;
      continue;
    }
    const same = store.facts.find((f) => even(f.said ?? f.text) === key && (!f.project || f.project === project));
    if (same) return { fact: same, added: false };
    const fact: Kept = { id: randomUUID(), text: r ?? text, ...(r ? { said: text } : {}), at: Date.now(), ...(project ? { project } : {}), from: msg.id };
    if (sizeOf(store.facts) + sizeOf([fact]) > MEMORY_CAP) return { error: FULL };
    store.facts.push(fact);
    persist();
    return { fact, added: true };
  }
  return {
    error: wasRemoved
      ? "The user removed that from memory. It is kept again only when they say it again."
      : "Not kept: those are not the user's own words in this chat. Quote what they wrote themselves, or keep nothing.",
  };
}

/**
 * Keep what the person said. `said` is what they typed in this chat, newest first: the quote must stand in one of
 * those, and their wording is what is kept. A fact they removed is not kept again from a message they had already
 * sent by then, and never from the message it came from. The same wording twice is kept once.
 */
export function keep(username: string, quote: unknown, said: Said[], project?: string, rule?: unknown): KeepResult {
  const store = read(username);
  return keepInStore(store, () => write(username, store), quote, said, project, rule);
}

/** Keep a shared brand memory fact in `$DATA_DIR/workspaces/<workspaceId>/memory.json` visible to all members of that workspace. */
export function keepWorkspaceMemory(workspaceId: string, quote: unknown, said: Said[], rule?: unknown): KeepResult {
  if (!isSafeWs(workspaceId)) return { error: "Invalid workspace id." };
  const store = readWorkspace(workspaceId);
  return keepInStore(store, () => writeWorkspace(workspaceId, store), quote, said, workspaceId, rule);
}

/** All shared workspace-level brand memory facts (oldest first, raw stored shape). */
export const workspaceMemoryFacts = (workspaceId: string): Kept[] => readWorkspace(workspaceId).facts;

/** Shared workspace-level brand memory facts formatted for API/UI display (newest first). */
export function listWorkspaceMemory(workspaceId: string, workspaceName = "Workspace"): MemoryFact[] {
  return readWorkspace(workspaceId)
    .facts.map(({ id, text, said, at }) => ({
      id,
      text,
      ...(said ? { said } : {}),
      at,
      project: { id: workspaceId, name: workspaceName },
    }))
    .reverse();
}

/** Rewrite a shared workspace brand memory rule. null: no fact by that id. */
export function setWorkspaceRule(workspaceId: string, id: string, rule: unknown): Kept | { error: string } | null {
  if (!isSafeWs(workspaceId)) return null;
  const r = typeof rule === "string" ? tidy(rule) : "";
  if (r.length < MEMORY_QUOTE_MIN || r.length > MEMORY_RULE_MAX) return { error: `A rule is one sentence of ${MEMORY_QUOTE_MIN} to ${MEMORY_RULE_MAX} characters` };
  const store = readWorkspace(workspaceId);
  const old = store.facts.find((f) => f.id === id);
  if (!old) return null;
  const next = { ...old, text: r, said: old.said ?? old.text };
  const facts = store.facts.map((f) => (f === old ? next : f));
  if (sizeOf(facts) > MEMORY_CAP) return { error: "Memory is full: shorten the rule or delete another" };
  writeWorkspace(workspaceId, { ...store, facts });
  return next;
}

/** Remove a shared workspace brand memory fact for good; false when not found. */
export function removeWorkspaceMemory(workspaceId: string, id: string): boolean {
  if (!isSafeWs(workspaceId)) return false;
  const store = readWorkspace(workspaceId);
  const gone = store.facts.find((f) => f.id === id);
  if (!gone) return false;
  store.facts = store.facts.filter((f) => f !== gone);
  store.removed = [...store.removed, { text: even(gone.said ?? gone.text), from: gone.from, at: Date.now() }].slice(-REMOVED_KEPT);
  writeWorkspace(workspaceId, store);
  return true;
}

/** Whether each workspace keeps its own facts (Store.perWorkspace; defaults to true to isolate multi-client workspaces). */
export const perWorkspace = (username: string): boolean => read(username).perWorkspace ?? true;
export function setPerWorkspace(username: string, on: boolean): void {
  const { facts, removed } = read(username);
  write(username, { facts, removed, perWorkspace: on });
}

/** The words a fact was kept from, and its rule (Settings → Memory: Rewrite). */
export const factOf = (username: string, id: string) => read(username).facts.find((f) => f.id === id);

/** A rule as the person wrote it in Settings → Memory. null: no fact by that id. */
export function setRule(username: string, id: string, rule: unknown): Kept | { error: string } | null {
  const r = typeof rule === "string" ? tidy(rule) : "";
  if (r.length < MEMORY_QUOTE_MIN || r.length > MEMORY_RULE_MAX) return { error: `A rule is one sentence of ${MEMORY_QUOTE_MIN} to ${MEMORY_RULE_MAX} characters` };
  const store = read(username);
  const old = store.facts.find((f) => f.id === id);
  if (!old) return null;
  const next = { ...old, text: r, said: old.said ?? old.text };
  const facts = store.facts.map((f) => (f === old ? next : f));
  if (sizeOf(facts) > MEMORY_CAP) return { error: "Memory is full: shorten the rule or delete another" };
  write(username, { ...store, facts });
  return next;
}

/** The workspace a rule is for (Settings → Memory: Move to …); none = every workspace. null: no fact by that id. */
export function setProject(username: string, id: string, project: string | undefined): Kept | null {
  const store = read(username);
  const old = store.facts.find((f) => f.id === id);
  if (!old) return null;
  const { project: _, ...rest } = old;
  const next: Kept = { ...rest, ...(project ? { project } : {}) };
  write(username, { ...store, facts: store.facts.map((f) => (f === old ? next : f)) });
  return next;
}

/** The facts kept for a workspace being deleted (lib/workspace-delete.ts), `pick` by their workspace, and their delete. */
export function workspaceFacts(username: string, pick: (project?: string) => boolean): { n: number; drop: () => Promise<void> } {
  const ids = new Set(read(username).facts.filter((f) => pick(f.project)).map((f) => f.id));
  return {
    n: ids.size,
    drop: async () => {
      const store = read(username);
      if (ids.size) write(username, { ...store, facts: store.facts.filter((f) => !ids.has(f.id)) });
    },
  };
}

/** Remove a fact for good; false when the account has none by that id. */
export function remove(username: string, id: string): boolean {
  const store = read(username);
  const gone = store.facts.find((f) => f.id === id);
  if (!gone) return false;
  store.facts = store.facts.filter((f) => f !== gone);
  store.removed = [...store.removed, { text: even(gone.said ?? gone.text), from: gone.from, at: Date.now() }].slice(-REMOVED_KEPT);
  write(username, store);
  return true;
}

/** Merges personal facts for a workspace with shared workspace-level brand memory facts (deduplicated by id). */
function mergeWorkspaceFacts(personal: Kept[], shared: Kept[]): Kept[] {
  if (!shared.length) return personal;
  const seen = new Set(personal.map((f) => f.id));
  const merged = [...personal];
  for (const f of shared) {
    if (!seen.has(f.id)) {
      seen.add(f.id);
      merged.push(f);
    }
  }
  return merged;
}

/**
 * What the account has kept, newest first, each with its workspace (Settings → Memory): the rules for every workspace
 * and the ones of the workspace the request works in (including shared workspace brand memory); "all": every workspace's.
 * "here": only what a chat's prompt holds now, the facts about the person and the current project's (the assistant's forget tool).
 */
export async function listMemory(user: SessionUser, scope?: "here" | "all"): Promise<MemoryFact[]> {
  const { facts } = read(user.username);
  const { currentWorkspaceId, inCurrentWorkspace, workspaceScope } = await import("./workspace-scope");
  const activeWsId = workspaceScope.getStore()?.id ?? (await currentWorkspaceId(user));
  const shared = activeWsId ? readWorkspace(activeWsId).facts : [];
  const combined = mergeWorkspaceFacts(facts, shared);
  const ws = combined.some((f) => f.project) ? await getWorkspace(user) : null;
  const projects = ws?.projects ?? [];
  const currentId = activeWsId ?? ws?.currentProjectId;
  // Settings → Memory: a rule kept for a deleted workspace is the first brand's (project-of.ts), in the list and by name
  const scoped = !!ws && scope !== "here";
  const inWs = scoped && scope !== "all" ? await inCurrentWorkspace(user) : null;
  const of = scoped ? await (await import("./project-of")).projectOf(user) : null;
  const named = (project: string) => {
    const id = of ? of(project) : project;
    return { id, name: projects.find((p) => p.id === id)?.name ?? "Workspace not found" };
  };
  return combined
    .filter((f) => !f.project || (scope === "here" ? f.project === currentId : !inWs || inWs(f.project)))
    .map(({ id, text, said, at, project }) => ({ id, text, ...(said ? { said } : {}), at, ...(project ? { project: named(project) } : {}) }))
    .reverse();
}

/** What Write it for me on a workspace's form reads: the lines kept for that workspace (personal + shared brand memory), and the ones about the person. */
export function memoryFor(username: string, projectId: string): Record<"here" | "mine", Array<Pick<Kept, "text" | "said">>> {
  const { facts } = read(username);
  const shared = readWorkspace(projectId).facts;
  return {
    here: mergeWorkspaceFacts(
      facts.filter((f) => f.project === projectId),
      shared,
    ),
    mine: facts.filter((f) => !f.project),
  };
}

/** The project the app is in for this account, or none. */
export const currentProject = async (user: SessionUser) => {
  const { currentWorkspaceId, workspaceScope } = await import("./workspace-scope");
  const ws = await getWorkspace(user);
  const scoped = workspaceScope.getStore()?.id ?? (await currentWorkspaceId(user)) ?? ws.currentProjectId;
  const found = ws.projects.find((p) => p.id === scoped);
  if (found) return found;
  if (scoped) {
    const { workspaceById } = await import("./workspaces");
    const teamWs = workspaceById(scoped);
    if (teamWs) return { id: teamWs.id, name: teamWs.name };
  }
  return undefined;
};

const HEAD = "Standing rules from the user's earlier chats; follow them (their list: Settings, Memory):";
const forProject = (name: string) => `Only for their current workspace, ${JSON.stringify(name.replace(/\s+/g, " ").trim().slice(0, 60))}:`;
/** The longest the block can ever be: its two headings and a full store. */
export const MEMORY_BLOCK_MAX = 2 + HEAD.length + 1 + forProject("x".repeat(60)).length + 1 + MEMORY_CAP;

/**
 * What a dock turn's prompt gets (see the top of this file: the dock only): the facts about the person, then the
 * current project's (personal + shared workspace brand memory); never another project's. "" when there is nothing to
 * say, and then the prompt is exactly what it was before this feature. Never throws: a turn runs without it rather
 * than not at all.
 */
export async function memoryBlock(user: SessionUser): Promise<string> {
  try {
    const { facts } = read(user.username);
    const project = await currentProject(user);
    const sharedHere = project ? readWorkspace(project.id).facts : [];
    const mine = facts.filter((f) => !f.project);
    const here = project
      ? mergeWorkspaceFacts(
          facts.filter((f) => f.project === project.id),
          sharedHere,
        )
      : [];
    if (!mine.length && !here.length) return "";
    return `\n\n${[HEAD, ...mine.map(lineOf), ...(here.length ? [forProject(project!.name), ...here.map(lineOf)] : [])].join("\n")}`;
  } catch {
    return "";
  }
}
