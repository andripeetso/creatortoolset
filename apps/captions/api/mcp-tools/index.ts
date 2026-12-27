import { SFX_TYPES } from "../../contracts/sfx";
import { analyzerTools } from "./analyzer";
import { animatorTools } from "./animator";
import { captionsTools } from "./captions";
import { channelsTools } from "./channels";
import { chatsTools } from "./chats";
import { designTools } from "./designs";
import { motionTools } from "./motion";
import { editorTools } from "./editor";
import { editorAgentTools } from "./editor-agent";
import { socialTools } from "./social";
import { finalsTools } from "./finals";
import { foldersTools } from "./folders";
import { documentaryTools } from "./documentary";
import { libraryTools } from "./library";
import { creativeContextTools } from "./creative-context";
import { productionTools } from "./production";
import { sceneInspectTools } from "./scene-inspect";
import { memoryTools } from "./memory";
import { nleTools } from "./nle";
import { notesTools } from "./notes";
import { reviewTools } from "./review";
import { sandboxTools } from "./sandbox";
import { skillsTools } from "./skills";
import type { ToolDef, ToolModule } from "./types";
import { workshopTools } from "./workshop";

/** The tools kept in their own files, in the order the AI lists them (after api/mcp.ts's own). */
export const MODULES: ToolModule[] = [workshopTools, sceneInspectTools, productionTools, creativeContextTools, analyzerTools, channelsTools, libraryTools, documentaryTools, foldersTools, editorTools, editorAgentTools, sandboxTools, animatorTools, designTools, motionTools, reviewTools, finalsTools, socialTools, captionsTools, notesTools, memoryTools, skillsTools, chatsTools, nleTools];

/**
 * Clean MCP tool domains:
 * - `core`: always loaded (~30 essential non-overlapping tools: media inspect/look/search/get, core editor & timeline tools, card/visual/sfx, review essentials, tools_enable)
 * - Specialized lazy domains: loaded on demand via `tools_enable(domain)` or automatically when scoped to the active page.
 */
export const TOOL_DOMAINS = [
  "core",
  "designs",
  "workshop",
  "captions",
  "nle",
  "analyzer",
  "finals",
  "notes",
  "animator",
  "library_admin",
  "editor_admin",
  "assistant",
] as const;

export type ToolDomain = (typeof TOOL_DOMAINS)[number];

/** Specialized domains that can be dynamically enabled with `tools_enable`. */
export const SPECIALIZED_DOMAINS: ReadonlyArray<Exclude<ToolDomain, "core">> = [
  "designs",
  "workshop",
  "captions",
  "nle",
  "analyzer",
  "finals",
  "notes",
  "animator",
  "library_admin",
  "editor_admin",
  "assistant",
];

/** Friendly domain name aliases accepted by `tools_enable` and `listToolsForSession`. */
const DOMAIN_ALIASES: Readonly<Record<string, ToolDomain>> = {
  core: "core",
  designs: "designs",
  design: "designs",
  designer: "designs",
  workshop: "workshop",
  captions: "captions",
  caption: "captions",
  "caption-studio": "captions",
  nle: "nle",
  timeline: "nle",
  analyzer: "analyzer",
  instagram: "analyzer",
  channels: "analyzer",
  finals: "finals",
  notes: "notes",
  "video-notes": "notes",
  animator: "animator",
  animate: "animator",
  animation: "animator",
  library_admin: "library_admin",
  library: "library_admin",
  review_admin: "library_admin",
  editor_admin: "editor_admin",
  editor_styles: "editor_admin",
  styles: "editor_admin",
  assistant: "assistant",
  automations: "assistant",
  settings: "assistant",
  memory: "assistant",
};

/** Resolves a domain name or friendly alias to a canonical `ToolDomain`, or `null` if unknown. */
export function normalizeDomain(raw: string): ToolDomain | null {
  const key = raw.trim().toLowerCase();
  return DOMAIN_ALIASES[key] ?? null;
}

/**
 * Overlapping legacy tool names removed from advertised schemas and kept as transparent dispatch aliases in `api/mcp.ts`.
 * Maps legacy tool name -> canonical unified tool name.
 */
export const RETIRED_TOOL_ALIASES: ReadonlyMap<string, string> = new Map([
  ["editor_cut", "editor_patch"],
  ["broll_search", "media_search"],
  ["find_sound_effects", "sfx_add"],
]);

/** Explicit domain assignment for every built-in MCP tool. */
export const TOOL_DOMAIN_MAP: Readonly<Record<string, ToolDomain>> = {
  // core (~30 essential non-overlapping tools)
  tools_enable: "core",
  context_search: "assistant",
  context_get: "assistant",
  skill_search: "assistant",
  reference_inspect: "assistant",
  reference_search: "assistant",
  reference_compare: "assistant",
  truth_get: "assistant",
  decision_search: "assistant",
  production_history: "editor_admin",
  feedback_trace: "editor_admin",
  scene_inspect: "editor_admin",
  reference_add: "assistant",
  production_attach: "editor_admin",

  media_search: "core",
  media_get: "core",
  media_inspect: "core",
  media_look: "core",
  documentary_sources: "core",
  media_import_folder: "core",
  editor_list: "core",
  editor_get: "core",
  editor_guide: "core",
  editor_create: "core",
  editor_view: "core",
  editor_pack: "core",
  editor_delivery: "core",
  render_check: "core",
  editor_evaluate: "core",
  editor_patch: "core",
  timeline_compose: "core",
  timeline_reframe: "core",
  timeline_audio_mix: "core",
  timeline_arrange: "core",
  timeline_branch: "core",
  timeline_map_emit: "core",
  render_sandbox: "core",
  editor_timeline: "core",
  card_make: "core",
  visual_generate: "core",
  sfx_add: "core",
  editor_render: "core",
  editor_look: "core",
  editor_critique: "core",
  editor_run: "core",
  editor_update: "core",
  editor_takes: "core",
  editor_history: "core",
  editor_restore: "core",
  list_reviews: "core",
  get_review: "core",
  review_comment: "core",
  resolve_comment: "core",
  review_set_approval: "core",
  use_file: "core",
  // dock-only navigation/media helpers in core (only included when dock=true)
  navigate: "core",
  show_video: "core",
  show_picture: "core",
  offer_choices: "core",
  present_edit_plan: "core",
  ask_folder: "core",
  chat_history: "core",
  work_checkpoint: "core",

  // designs
  design_get: "designs",
  design_motion: "designs",
  design_apply: "designs",
  design_look: "designs",
  design_export: "designs",
  design_make: "designs",
  design_update: "designs",
  design_file: "designs",
  carousel_style_save: "designs",

  // workshop
  workshop_projects: "workshop",
  workshop_sessions: "workshop",
  workshop_session: "workshop",
  workshop_new_session: "workshop",
  workshop_update_session: "workshop",
  workshop_new_piece: "workshop",
  workshop_edit_piece: "workshop",
  workshop_chat: "workshop",
  workshop_wait: "workshop",
  workshop_sources: "workshop",
  workspace_files: "workshop",
  workshop_set_project: "workshop",
  workshop_project_update: "workshop",

  // captions
  captions_list: "captions",
  captions_get: "captions",
  captions_edit: "captions",
  captions_attach_script: "captions",
  captions_export: "captions",

  // nle (live open timeline commands)
  nle_state: "nle",
  nle_look: "nle",
  nle_run: "nle",

  // analyzer (Instagram + channels)
  instagram_refresh: "analyzer",
  instagram_posts: "analyzer",
  instagram_add_account: "analyzer",
  instagram_comments: "analyzer",
  instagram_post: "analyzer",
  instagram_search: "analyzer",
  instagram_save: "analyzer",
  channel_posts: "analyzer",

  // finals
  finals_add: "finals",
  finals_link_session: "finals",
  finals_pieces: "finals",
  finals_piece_update: "finals",
  finals_piece_trash: "finals",
  finals_publish: "finals",
  finals_calendar: "finals",
  finals_prepare_review: "finals",
  finals_schedule: "finals",
  finals_reply_rule: "finals",
  finals_social_report: "finals",

  // notes (Video Notes)
  notes_get: "notes",
  notes_list: "notes",
  notes_transcript: "notes",

  // animator (EffectCraft motion graphics)
  anim_build: "animator",
  anim_inspect: "animator",
  anim_patch: "animator",
  anim_preview: "animator",
  anim_render: "animator",

  // library_admin (folder management, sharing, review admin, remote uploads)
  media_folders: "library_admin",
  media_update: "library_admin",
  media_add_to_folder: "library_admin",
  media_folder_change: "library_admin",
  media_smart_folder: "library_admin",
  media_share: "library_admin",
  folder_list: "library_admin",
  review_share: "library_admin",
  review_update: "library_admin",
  review_folders: "library_admin",
  review_trash: "library_admin",
  upload_file: "library_admin",

  // editor_admin (lifecycle controls, styles, voice, passes, feedback/rebuild)
  editor_stop: "editor_admin",
  editor_retry: "editor_admin",
  editor_delete: "editor_admin",
  editor_feedback: "editor_admin",
  editor_coverage: "editor_admin",
  editor_rebuild: "editor_admin",
  editor_answer: "editor_admin",
  editor_step_use: "editor_admin",
  editor_pass_advance: "editor_admin",
  voice_list: "editor_admin",
  voice_favorite: "editor_admin",
  voice_plan: "editor_admin",
  voice_check: "editor_admin",
  voice_prepare: "editor_admin",
  voice_make: "editor_admin",
  editor_style_save: "editor_admin",
  editor_style_use: "editor_admin",
  editor_style_propose: "editor_admin",
  animation_style_save: "editor_admin",

  // assistant (automations, work prefs, memory, skills, chats, setup)
  schedule_task: "assistant",
  list_scheduled_tasks: "assistant",
  run_scheduled_task_now: "assistant",
  delete_scheduled_task: "assistant",
  get_work_prefs: "assistant",
  set_work_prefs: "assistant",
  setup_status: "assistant",
  save_setup: "assistant",
  ask_secret: "assistant",
  report_bug: "assistant",
  remember: "assistant",
  forget: "assistant",
  skill_read: "assistant",
  skill_create: "assistant",
  skill_update: "assistant",
  skill_propose: "assistant",
  chats_list: "assistant",
  chat_read: "assistant",
};

/** Returns the domain a built-in tool belongs to (falls back to prefix heuristics or `"core"`). */
export function domainOfTool(name: string): ToolDomain {
  const mapped = TOOL_DOMAIN_MAP[name];
  if (mapped) return mapped;
  if (name.startsWith("design_") || name.startsWith("carousel_")) return "designs";
  if (name.startsWith("workshop_") || name.startsWith("workspace_")) return "workshop";
  if (name.startsWith("captions_")) return "captions";
  if (name.startsWith("nle_")) return "nle";
  if (name.startsWith("instagram_") || name.startsWith("channel_")) return "analyzer";
  if (name.startsWith("finals_")) return "finals";
  if (name.startsWith("notes_")) return "notes";
  if (name.startsWith("anim_")) return "animator";
  return "core";
}

/**
 * Infers specialized domains to auto-load from an active page identifier or route path
 * (e.g. `"designer"` or `"/design/d1"` -> `["designs"]`, `"/editor/e1/v1"` -> `["nle", "editor_admin"]`).
 */
export function domainsForPage(page: string | null | undefined): ToolDomain[] {
  if (!page || typeof page !== "string") return [];
  const clean = page.trim().toLowerCase().split(/[?#]/)[0] ?? "";
  if (!clean || clean === "/") return [];
  const seg = clean.replace(/^\/+/, "").split("/")[0] ?? "";

  if (seg === "design" || seg === "designs" || seg === "designer") return ["designs"];
  if (seg === "workshop") return ["workshop"];
  if (seg === "captions" || seg === "caption") return ["captions"];
  if (seg === "nle") return ["nle"];
  if (seg === "editor") {
    // Live draft timeline route `/editor/<id>/<draft>` (excluding project overview `/editor/p/<id>`)
    if (/^\/?editor\/(?!p\/)[^/]+\/[^/]+/.test(clean)) return ["nle", "editor_admin"];
    return ["editor_admin"];
  }
  if (seg === "analyzer" || seg === "instagram") return ["analyzer"];
  if (seg === "finals") return ["finals"];
  if (seg === "notes" || seg === "video-notes") return ["notes"];
  if (seg === "animator" || seg === "animate") return ["animator"];
  if (seg === "library" || seg === "review") return ["library_admin"];
  if (seg === "settings" || seg === "automations") return ["assistant"];
  return [];
}

/**
 * Enriched unified schemas for consolidated canonical tools (without duplicating or modifying underlying module files).
 * - `editor_patch`: unified timeline edit tool (replaces `editor_cut`; accepts `version`/`draft`, `render`, `sources`, V1..V9/A1..A9)
 * - `sfx_add`: unified sound-effects tool (combines timeline placement `sfx_add` + CC0 library discovery `find_sound_effects`)
 */
export const UNIFIED_DEF_OVERRIDES: Readonly<Record<string, Partial<ToolDef>>> = {
  editor_patch: {
    description:
      "Unified timeline editor across V1..V9 and A1..A9 (replaces editor_cut): supports add, remove, head, tail, move, reorder, slip, split, track, copy_of, take, speed (0.25..4), zoom (0.05..10), pan, tilt, rot (-360..360), opacity (0..1), crop (4-edge [l,t,r,b] or WindowCrop), fade_in, fade_out, trans, gain/gainDb (-60..30), and off. Accepts edit (or edit_id/id), version (or draft/variant), optional sources (auto-collected from add/take when omitted), and render (default true; pass false to stage before editor_render). All edits apply atomically or none. To take out something said (a repeated line, a mistake), remove or trim its clip, picture and voice together: never mute a talking clip and leave its picture running, which plays as dead silence.",
    inputSchema: {
      type: "object",
      properties: {
        edit: { type: "string", description: "Edit id (aliases: edit_id, id)" },
        version: { type: "string", description: "Version/draft name as editor_view lists it (e.g. v1, v2; aliases: draft, variant)" },
        draft: { type: "string", description: "Alias for version (e.g. v1, v2)" },
        edits: { type: "array", items: { type: "object" }, description: "Atomic list of clip edits across V1..V9 / A1..A9" },
        sources: { type: "array", items: { type: "string" }, description: "Optional Media Library version_ids (auto-resolved from add/take when omitted)" },
        render: { type: "boolean", description: "Default true; pass false to stage before editor_render" },
      },
      required: ["edit", "edits"],
    },
  },
  sfx_add: {
    description:
      "Unified sound-effects tool: (1) Place SFX on an edit version by passing edit, version (or draft), and sounds: [{at, prompt, seconds?, gain? (dB, -40 to 30, default -12; clamped to -40..6 dB unless raw_gain is true), align? ('onset' default | 'start'), normalize? (boolean), raw_gain? (boolean)}] (reuses matching library sounds or generates new ones; pass render: false to stage before editor_render); OR (2) Find and import free CC0 sound effects into the Media Library's Sound effects folder by passing type, words, and count (without edit/sounds, or with mode: 'find').",
    inputSchema: {
      type: "object",
      properties: {
        edit: { type: "string", description: "Edit id when placing SFX on a cut (omit when finding CC0 SFX for the library)" },
        version: { type: "string", description: "Version/draft name when placing SFX (e.g. v1; aliases: draft, variant)" },
        sounds: {
          type: "array",
          description: "Timeline SFX placements: [{at (seconds on cut), prompt, seconds?, gain? (dB, -40 to 30, default -12; clamped to -40..6 dB unless raw_gain is true), align?, normalize?, raw_gain?}]",
          items: {
            type: "object",
            properties: {
              at: { type: "number" },
              prompt: { type: "string" },
              seconds: { type: "number" },
              gain: { type: "number", minimum: -40, maximum: 30, description: "Gain in dB (-40 to 30, default -12; clamped to -40..6 dB unless raw_gain is true)" },
              align: { type: "string", enum: ["onset", "start"], description: "Align sound onset (default) or clip start to `at`" },
              normalize: { type: "boolean", description: "Force RMS/peak normalization even when explicit gain is supplied" },
              raw_gain: { type: "boolean", description: "Bypass automatic RMS/peak normalization and apply gain directly (-40..30 dB)" },
            },
            required: ["at", "prompt"],
          },
        },
        render: { type: "boolean", description: "Default true; pass false to stage before editor_render" },
        mode: { type: "string", enum: ["add", "find"], description: "Optional explicit mode: 'add' (place on timeline) or 'find' (search/import CC0 SFX into library)" },
        type: { type: "string", enum: [...SFX_TYPES], description: "CC0 SFX category when finding library sound effects" },
        words: { type: "string", description: "Keywords describing what the CC0 sound effect should sound like" },
        count: { type: "integer", description: "How many CC0 sound effects to import (default 5, max 10)" },
      },
    },
  },
};

/** Returns `def` enriched with any unified schema override (leaves non-overridden defs untouched). */
export function applyUnifiedDef(def: ToolDef): ToolDef {
  const override = UNIFIED_DEF_OVERRIDES[def.name];
  return override ? { ...def, ...override } : def;
}

