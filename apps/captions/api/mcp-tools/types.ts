import type { AssistantWork } from "../../contracts/assistant";
import type { SessionUser } from "../users";

// The assistant's tools, one file per part of the app (index.ts lists them; api/mcp.ts serves them beside its own).
// A tool is a thin client of the site's own routes, called as the account it runs for, so each route's checks stay
// the only checks. A private plug-in's tools have this same shape (ServerPlugin.tools: defs, handlers, steps, work).

export type Args = Record<string, unknown>;

/**
 * A tool as the AI reads it. The description is sent on every turn: one or two short sentences.
 * dockOnly: only the in-app assistant gets it (it needs the dock: a card, a page to open, a file dropped in the chat).
 */
export type ToolDef = { name: string; description: string; inputSchema: Args; dockOnly?: boolean };

/** A tool's refusal in words the AI can act on ("Give the session's id."): it goes back as the call's error. */
export class ToolError extends Error {}

export type ToolContext = {
  /** Chat reply that owns work completed by a later upload. */
  turn?: string;
  /** The account the call runs as. */
  user: SessionUser;
  /** This server's address, to start the links a tool hands back. */
  origin: string;
  /** One of the site's own routes as the caller. A refusal throws a ToolError with the route's own words; a 404 says "Not found, or not this account's." */
  api: (path: string, method?: string, body?: unknown) => Promise<Response>;
  /** api(), read as JSON. */
  json: <T = Args>(path: string, method?: string, body?: unknown) => Promise<T>;
  /**
   * Call it before a write that deletes, trashes, publishes or sends something to other people, with the question as
   * the person reads it ("Delete the session "Tiny tumbles"?"). In the dock the question becomes a Yes / No card and
   * this throws: the AI is told it was asked, and the same call runs again as the person when they press Yes (then
   * sure() returns). A caller with its own way of asking (an AI key from outside the app) goes straight through.
   * Everything before sure() runs twice on a Yes, so only read before it. `labels`: the card's two buttons when Yes / No
   * would read wrong ("Add" / "Not now").
   */
  sure: (question: string, labels?: { yes: string; no: string }) => Promise<void>;
  /**
   * Opens a page of the app for the person, in the chat the reply is written in (a relative path, as navigate takes).
   * Only there in the app's own assistant: a caller from outside has no window of this app to open it in.
   */
  open?: (path: string) => Promise<void>;
  /** True when these words are neither the user's own nor the Workshop writer's, on an account that has a writer (mcp.ts notTheirs). */
  notTheirs: (texts: string[], theirs: unknown) => Promise<boolean>;
};

export type ToolHandler = (args: Args, ctx: ToolContext) => Promise<unknown>;

/** The card a call leaves under the assistant's reply: the same id updates its card; only = never add one. */
/** `resume`: what the chat says and does once the work ends, done or failed (assistant.ts workEnded). */
export type WorkCard = { card: AssistantWork; only?: boolean; resume?: string };

export type ToolModule = {
  defs: ToolDef[];
  handlers: Record<string, ToolHandler>;
  /** What each call looks like to the person watching, by tool name ("Reading the comments"). */
  steps?: Record<string, string>;
  /** When a call started or opened something the person can look at: its card (args and the call's answer in). */
  work?: (name: string, args: Args, result: Args) => WorkCard | null;
};

/** The named fields of a row that hold something (no null, "", or empty list). */
export const pick = (row: Args, keys: string[]): Args =>
  Object.fromEntries(keys.filter((k) => row[k] != null && row[k] !== "" && !(Array.isArray(row[k]) && !(row[k] as unknown[]).length)).map((k) => [k, row[k]]));
/** Epoch ms as "2026-11-11 09:30" (UTC), or undefined. */
export const when = (ms: unknown): string | undefined => (typeof ms === "number" && ms ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") : undefined);
/** Seconds as "1:05.00". */
export const clock = (s: number): string => `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, "0")}`;
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** A date the AI gives (ISO, with or without a time) as epoch ms. */
export const dateMs = (v: unknown): number => {
  const ms = typeof v === "number" ? v : Date.parse(String(v));
  if (Number.isNaN(ms)) throw new ToolError(`${String(v)} is not a date: give one like 2026-11-10T00:00:00+02:00.`);
  return ms;
};
export const str = { type: "string" } as const;

/** Tools where `session` (Workshop project) and `piece` (document / Finals piece) are distinct parameters on the same call. */
const DISTINCT_SESSION_AND_PIECE = new Set([
  "workshop_edit_piece",
  "workshop_new_piece",
  "workshop_chat",
  "finals_link_session",
  "design_make",
]);

/** Editor tools whose primary target parameter is `edit` (so `edit_id` or `id` should resolve to `edit`). */
const EDIT_TARGET_TOOLS = new Set([
  "editor_get",
  "editor_run",
  "editor_stop",
  "editor_retry",
  "editor_update",
  "editor_delete",
  "editor_feedback",
  "editor_cut",
  "editor_view",
  "editor_takes",
  "editor_patch",
  "editor_render",
  "editor_history",
  "editor_restore",
  "editor_look",
  "editor_critique",
  "editor_rebuild",
  "editor_answer",
  "editor_step_use",
  "editor_pass_advance",
  "editor_style_use",
  "timeline_compose",
  "card_make",
  "visual_generate",
  "sfx_add",
  "broll_search",
]);

const hasAliasValue = (v: unknown): boolean => v !== undefined && v !== null && (typeof v !== "string" || v.trim().length > 0);

/** Returns the first non-empty trimmed string found under any of `keys` in `args`, or `undefined`. */
export function aliasStr(args: Args, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

/**
 * Resolves common terminology aliases across MCP tools without clobbering explicitly supplied fields:
 * - `workspace_id` <-> `project_id` <-> `project`
 * - `session_id` <-> `session` and `piece_id` <-> `piece` (plus `piece_id` <-> `session_id` when unambiguous)
 * - `draft` <-> `variant` <-> `version`
 * - `edit_id` <-> `edit` <-> `id` (maps `id` -> `edit` for editor tools)
 * - `query` <-> `q` and `count` <-> `limit` for search tools
 */
export function normalizeToolArgs(raw: Args | null | undefined, toolName?: string): Args {
  const out: Args = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};

  // 1. workspace_id <-> project_id <-> project (preserving explicit project: null for schedule_task)
  const ws = hasAliasValue(out.workspace_id)
    ? out.workspace_id
    : hasAliasValue(out.project_id)
      ? out.project_id
      : hasAliasValue(out.project)
        ? out.project
        : hasAliasValue(out.workspace)
          ? out.workspace
          : undefined;
  if (ws !== undefined) {
    if (!hasAliasValue(out.workspace_id)) out.workspace_id = ws;
    if (!hasAliasValue(out.project_id)) out.project_id = ws;
    if (out.project === undefined) out.project = ws;
  }

  // 2. session_id <-> session, piece_id <-> piece, and unambiguous piece_id <-> session_id
  if (hasAliasValue(out.session_id) && !hasAliasValue(out.session)) out.session = out.session_id;
  else if (hasAliasValue(out.session) && !hasAliasValue(out.session_id)) out.session_id = out.session;

  if (hasAliasValue(out.piece_id) && !hasAliasValue(out.piece)) out.piece = out.piece_id;
  else if (hasAliasValue(out.piece) && !hasAliasValue(out.piece_id)) out.piece_id = out.piece;

  if (!toolName || !DISTINCT_SESSION_AND_PIECE.has(toolName)) {
    if (hasAliasValue(out.piece_id) && !hasAliasValue(out.session_id) && !hasAliasValue(out.session)) {
      out.session_id = out.piece_id;
      out.session = out.piece_id;
    } else if (hasAliasValue(out.session_id) && !hasAliasValue(out.piece_id) && !hasAliasValue(out.piece)) {
      out.piece_id = out.session_id;
      out.piece = out.session_id;
    }
  }

  // 3. edit_id <-> edit <-> id (must run before show_video's draft guard so edit_id unlocks draft)
  if (hasAliasValue(out.edit_id)) {
    if (!hasAliasValue(out.edit)) out.edit = out.edit_id;
    // A reference may point to an edit. Only its own id turns a new observation into an update.
    if (toolName !== "reference_add" && !hasAliasValue(out.id)) out.id = out.edit_id;
  } else if (hasAliasValue(out.edit)) {
    if (!hasAliasValue(out.edit_id)) out.edit_id = out.edit;
  }
  if (hasAliasValue(out.id) && toolName && EDIT_TARGET_TOOLS.has(toolName)) {
    if (!hasAliasValue(out.edit_id)) out.edit_id = out.id;
    if (!hasAliasValue(out.edit)) out.edit = out.id;
  }

  // 4. draft <-> variant <-> version (guard show_video when called with Review { link, version } and no edit)
  const skipReviewVideoDraft = toolName === "show_video" && !hasAliasValue(out.edit) && !hasAliasValue(out.edit_id);
  if (!skipReviewVideoDraft) {
    const ver = hasAliasValue(out.version)
      ? out.version
      : hasAliasValue(out.draft)
        ? out.draft
        : hasAliasValue(out.variant)
          ? out.variant
          : undefined;
    if (ver !== undefined) {
      if (!hasAliasValue(out.version)) out.version = ver;
      if (!hasAliasValue(out.draft)) out.draft = ver;
      if (!hasAliasValue(out.variant)) out.variant = ver;
    }
  }

  // 5. Search query/limit aliases
  if (toolName === "media_search") {
    if (!hasAliasValue(out.q) && hasAliasValue(out.query)) out.q = out.query;
    if (out.limit === undefined && out.count !== undefined) out.limit = out.count;
  } else if (toolName === "broll_search") {
    if (!hasAliasValue(out.query) && hasAliasValue(out.q)) out.query = out.q;
    if (out.count === undefined && out.limit !== undefined) out.count = out.limit;
  }

  return out;
}

