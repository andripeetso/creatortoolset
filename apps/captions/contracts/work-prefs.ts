/**
 * How a person wants to work: two separate questions, neither locks anyone in, and both answers can be "both".
 *   talk:  where they talk to the AI: in this app, in their own AI chat (Claude Code, Codex through the MCP), or both.
 *   check: where they look at and touch the work: in this app (Review, the edit page), in their own editor, or both.
 *   editor: the editor they use when check includes it (e.g. "resolve-studio", "premiere", "final-cut").
 *   makes: what they make (reels, newsletters, X threads…), asked in first-run setup; it pre-ticks the tools.
 *   job: what they want to do first (setup's "What do you want to do first?"), or null when not answered.
 *   askFit: false = the assistant no longer asks whether dropped footage belongs in the open project.
 *   autoResume / snoozeLimited: a chat a usage limit stopped carries on by itself when the limit resets (absent = on) /
 *     is put away till then (absent = off). Each chat's banner changes its own (api/assistant.ts).
 *   keyPreset / keys: the editor's Keyboard Customization (src/lib/nle/keys.ts): the preset (absent = default) and the
 *     person's own changes over it, chord → command id ("" = the chord does nothing).
 *
 *   GET /api/work-prefs → WorkPrefs   PUT /api/work-prefs { talk?, check?, editor?, makes?, job?, askFit?, autoResume?, snoozeLimited?, keyPreset?, keys? } → WorkPrefs
 * First-run setup's "How do you want to use Creator Toolset?" and the MCP tools get_work_prefs / set_work_prefs
 * change the same record.
 */

export const TALK = ["app", "chat", "both"] as const;
export const CHECK = ["app", "editor", "both"] as const;
export const EDITORS = ["resolve-studio", "resolve", "premiere", "final-cut", "avid", "other"] as const;
export const MAKES = ["reel", "youtube", "carousel", "ad", "podcast", "course", "recording", "newsletter", "thread", "article", "other"] as const;
export type Make = (typeof MAKES)[number];
/** Find ideas in posts I like, Write scripts and posts, Edit my videos, Add captions to a video, Just look around. */
export const JOBS = ["ideas", "write", "edit", "captions", "look"] as const;
export type Job = (typeof JOBS)[number];

export const KEY_PRESETS = ["default", "resolve"] as const;

/** When the assistant asks before running commands or changing files on the computer (absent = "auto"). */
export const MAC_PERMISSIONS = ["ask", "auto", "allow"] as const;
export type MacPermissionMode = (typeof MAC_PERMISSIONS)[number];
export const DEFAULT_MAC_PERMISSIONS: MacPermissionMode = "auto";

/** Whether closed AI edits stay symbolic until opened in Editor or automatically materialize as a second pass after Review filing. */
export const TIMELINE_MODES = ["symbolic_first", "always_materialize"] as const;
export type TimelineMode = (typeof TIMELINE_MODES)[number];
export const DEFAULT_TIMELINE_MODE: TimelineMode = "symbolic_first";

export interface WorkPrefs {
  talk: (typeof TALK)[number];
  check: (typeof CHECK)[number];
  editor: (typeof EDITORS)[number] | null;
  makes: Make[];
  /** a record saved before this field has none: read as null */
  job?: Job | null;
  /** The assistant says when dropped footage doesn't seem to fit the project that is open (absent = on). */
  askFit?: boolean;
  /** A chat a usage limit stopped carries on by itself when the limit resets (absent = on). */
  autoResume?: boolean;
  /** A chat a usage limit stopped is put away until the limit resets (absent = off). */
  snoozeLimited?: boolean;
  /** When the assistant asks before running commands or changing files on the computer (absent = "auto"). */
  macPermissions?: MacPermissionMode;
  /**
   * Closed-first timeline mode (absent = "symbolic_first").
   * "always_materialize" always runs strictly as a 2nd pass after Review filing.
   */
  timelineMode?: TimelineMode;
  /** The editor's key preset (absent = default). */
  keyPreset?: (typeof KEY_PRESETS)[number];
  /** The editor's keys changed over the preset: chord → command id, "" = none. */
  keys?: Record<string, string>;
}

export const DEFAULT_WORK_PREFS: WorkPrefs = { talk: "app", check: "app", editor: null, makes: [], job: null };
