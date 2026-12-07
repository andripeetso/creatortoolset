import type { AnimationDetailView, AnimationListView } from "../../contracts/animator";
import { animatorEngineStatus } from "../animator-relay";
import { type Args, pick, str, ToolError, type ToolModule, when } from "./types";

/**
 * Animator MCP tools (`api/mcp-tools/animator.ts`):
 * 5 focused tools backed by layered motion-graphics compositions.
 *
 * Design principles:
 * - Full script freedom (`anim_build`) plus surgical non-destructive patching (`anim_patch`)
 *   that preserves human hand edits.
 * - Always close the visual feedback loop (`_images`) over real footage (`backdrop_version`) or
 *   dark studio checkerboard so transparent white text/glow is immediately inspectable.
 * - For simple instant titles/callouts on an open timeline, prefer `nle_run` (`addGraphic`/`editGraphic`);
 *   use these tools for full layered motion graphics, Bezier easing, 3D, glow, expressions, and custom overlays.
 */

const enc = (v: unknown) => encodeURIComponent(String(v));

const LAYERED_UNAVAILABLE_MCP =
  "Layered animation engine is not available right now (no local engine or connected Mac running Creator Toolset). Use card_make for animated cards/overlays or visual_generate for visuals instead.";

function requireLayered(username: string): void {
  if (!animatorEngineStatus(username).cli) {
    throw new ToolError(LAYERED_UNAVAILABLE_MCP);
  }
}

interface FramePayload {
  time: number;
  label: string;
  jpeg: string;
}

const toImages = (frames: FramePayload[] | undefined, backdropUsed?: boolean) =>
  (frames ?? []).map((f) => ({
    text: `Animation preview at ${f.label}${backdropUsed ? " (composited over footage)" : " (over dark checkerboard)"}`,
    jpeg: f.jpeg,
  }));

const ANIM_BUILD_GUIDE = [
  "Build or rebuild a layered Animator composition from a composition script, immediately returning fast preview frames so you can visually inspect and iterate.",
  "Use `nle_run` `addGraphic`/`editGraphic` for quick simple titles on an open timeline; use `anim_build` for full kinetic typography, shapes, Bezier easing, glow/effects, expressions, or 3D cards.",
  "Verified script tips: 2D rotation match name is `ADBE Rotate Z` (NOT `ADBE Rotation`); parented child `ADBE Position` is in parent-local coords (relative to parent top-left `[0,0]`, not comp center); text uses `ADBE Text Properties` -> `ADBE Text Document` (`td.fontSize`, `td.fillColor=[r,g,b]`, `td.justification=ParagraphJustification.CENTER_JUSTIFY`); shapes use `ADBE Root Vectors Group` -> `ADBE Vector Group` -> `ADBE Vectors Group` (`ADBE Vector Shape - Rect`/`Ellipse`, `ADBE Vector Graphic - Fill`/`Stroke`); effects include `ADBE Glo2` (Glow) and `ADBE Drop Shadow`; easing uses `new KeyframeEase(0, 75)` + `setTemporalEaseAtKey`.",
  "For `mode: \"overlay\"` (default, transparent VP9+alpha WebM), omit any full-frame background solid and keep 9:16 focal elements out of bottom 18% / right 14% social chrome. Pass `backdrop_version` + `backdrop_time` to preview directly over real Media Library footage.",
].join(" ");

export const ANIMATOR_TOOLS = new Set(["anim_build", "anim_inspect", "anim_patch", "anim_preview", "anim_render"]);

export const animatorTools: ToolModule = {
  defs: [
    {
      name: "anim_build",
      description: ANIM_BUILD_GUIDE,
      inputSchema: {
        type: "object",
        properties: {
          id: { ...str, description: "Existing animation id to rebuild/update (omit to create a new animation)" },
          name: { ...str, description: "Short descriptive name for the animation" },
          text: { ...str, description: "Optional headline/words summary" },
          mode: { type: "string", enum: ["overlay", "cutaway"], description: '"overlay" (default, transparent WebM VP9+alpha) or "cutaway" (solid H.264 MP4)' },
          width: { type: "integer", description: "Canvas width (default 1080)" },
          height: { type: "integer", description: "Canvas height (default 1920)" },
          fps: { type: "integer", enum: [30, 60], description: "Frame rate (default 30)" },
          seconds: { type: "number", description: "Duration in seconds (1.2–30, default 3)" },
          script: { ...str, description: "Composition script that builds the comp, layers, keyframes, effects, and expressions" },
          modify_existing: { type: "boolean", description: "Run `script` against the existing animation project instead of starting fresh (requires `id`)" },
          backdrop_version: { ...str, description: "Optional Media Library version id to composite preview frames over real footage" },
          backdrop_time: { type: "number", description: "Timestamp in seconds for the footage backdrop frame (default 0)" },
          times: { type: "array", items: { type: "number" }, description: "Up to 6 preview timestamps in seconds (default: 15%, 50%, 85%)" },
          linked_edit: {
            type: "object",
            description: "Optional Editor draft link (`{ editId, draft, at?, track? }`)",
            properties: { editId: str, draft: str, at: { type: "number" }, track: str },
          },
        },
      },
    },
    {
      name: "anim_inspect",
      description:
        "List the user's Animator animations (omit `id`), or inspect a layered composition: exact layers, timing, 3D/visibility flags, safe-zone diagnostics, and optional per-layer property values (`layers: [\"Headline\", \"#2\"]`, `time`).",
      inputSchema: {
        type: "object",
        properties: {
          id: { ...str, description: "Animation id to inspect (omit to list all animations)" },
          layers: { type: "array", items: str, description: "Optional layer names or `#index` refs to read flattened property paths and values" },
          time: { type: "number", description: "Optional timestamp in seconds to evaluate animated property values" },
        },
      },
    },
    {
      name: "anim_patch",
      description:
        "Surgically edit an existing layered animation without losing layers or human hand edits: set layer properties/keyframes/expressions (`edits`), run engine commands (`commands`), or run an incremental script (`script`), then return fresh preview stills.",
      inputSchema: {
        type: "object",
        properties: {
          id: { ...str, description: "Animation id to patch" },
          edits: {
            type: "array",
            description: "Property edits: `[{ layer: \"Headline\" | \"#1\", prop: \"Transform.Opacity\" | \"text/sourceText\" | \"transform/position\", value?, time?, expression? }]`",
            items: {
              type: "object",
              properties: {
                layer: str,
                prop: str,
                value: {},
                time: { type: "number" },
                expression: str,
              },
              required: ["layer", "prop"],
            },
          },
          commands: {
            type: "array",
            description: "Optional animation engine commands (`[{ command, params? }]`)",
            items: { type: "object", properties: { command: str, params: { type: "object" } }, required: ["command"] },
          },
          script: { ...str, description: "Optional incremental script executed against the existing project" },
          backdrop_version: { ...str, description: "Optional Media Library version id for footage-composited preview" },
          backdrop_time: { type: "number", description: "Timestamp in seconds for the footage backdrop frame" },
          times: { type: "array", items: { type: "number" }, description: "Up to 6 preview timestamps in seconds" },
        },
        required: ["id"],
      },
    },
    {
      name: "anim_preview",
      description:
        "Render fast preview frames of a layered animation at chosen timestamps, composited over real Media Library footage (`backdrop_version` + `backdrop_time`) or a dark studio checkerboard so white text and glows are clearly visible.",
      inputSchema: {
        type: "object",
        properties: {
          id: { ...str, description: "Animation id to preview" },
          times: { type: "array", items: { type: "number" }, description: "Up to 6 timestamps in seconds (default: 15%, 50%, 85%)" },
          backdrop_version: { ...str, description: "Optional Media Library version id to composite the overlay directly onto real footage" },
          backdrop_time: { type: "number", description: "Timestamp in seconds for the footage backdrop frame (default 0)" },
          max_side: { type: "integer", description: "Optional max long-edge preview pixels (320–1080, default 768)" },
        },
        required: ["id"],
      },
    },
    {
      name: "anim_render",
      description:
        "Render a layered animation into a finished transparent VP9+alpha WebM (`mode: \"overlay\"`) or H.264 MP4 (`mode: \"cutaway\"`), updating the clip on disk and optionally filing into Review as a Closed-First symbolic cut (`file_to_review`, default true for standalone cutaways).",
      inputSchema: {
        type: "object",
        properties: {
          id: { ...str, description: "Animation id to render" },
          mode: { type: "string", enum: ["overlay", "cutaway"], description: "Optional format override (`overlay` = transparent WebM, `cutaway` = solid MP4)" },
          file_to_review: { type: "boolean", description: "File rendered output into Review with a Closed-First symbolic map (default true for cutaway, false for overlay)" },
        },
        required: ["id"],
      },
    },
  ],
  handlers: {
    anim_build: async (a, ctx) => {
      requireLayered(ctx.user.username);
      let id = typeof a.id === "string" && a.id.trim() ? a.id.trim() : "";
      if (!id) {
        const created = await ctx.json<AnimationDetailView>("/api/animator", "POST", {
          engine: "effectcraft",
          ...(typeof a.name === "string" ? { name: a.name } : {}),
          ...(typeof a.text === "string" ? { text: a.text } : {}),
          ...(a.mode === "overlay" || a.mode === "cutaway" ? { mode: a.mode } : { mode: "overlay" }),
          ...(typeof a.width === "number" ? { width: a.width } : {}),
          ...(typeof a.height === "number" ? { height: a.height } : {}),
          ...(typeof a.fps === "number" ? { fps: a.fps } : {}),
          ...(typeof a.seconds === "number" ? { seconds: a.seconds } : {}),
          ...(a.linked_edit && typeof a.linked_edit === "object" ? { linkedEdit: a.linked_edit } : {}),
        });
        id = created.item.id;
      } else if (a.name || a.mode || a.linked_edit || typeof a.text === "string") {
        await ctx.json<AnimationDetailView>(`/api/animator/${enc(id)}`, "PATCH", {
          ...(typeof a.name === "string" ? { name: a.name } : {}),
          ...(typeof a.text === "string" ? { text: a.text } : {}),
          ...(a.mode === "overlay" || a.mode === "cutaway" ? { mode: a.mode } : {}),
          ...(a.linked_edit && typeof a.linked_edit === "object" ? { linkedEdit: a.linked_edit } : {}),
        });
      }

      const built = await ctx.json<AnimationDetailView & { output?: string; durationMs?: number; frames?: FramePayload[] }>(
        `/api/animator/${enc(id)}/build`,
        "POST",
        {
          ...(typeof a.script === "string" ? { script: a.script } : {}),
          ...(a.modify_existing === true ? { modifyExisting: true } : {}),
          ...(typeof a.backdrop_version === "string" ? { backdropVersion: a.backdrop_version } : {}),
          ...(typeof a.backdrop_time === "number" ? { backdropTime: a.backdrop_time } : {}),
          ...(Array.isArray(a.times) ? { times: a.times } : {}),
          preview: true,
        },
      );
      const item = built.item;
      return {
        id: item.id,
        name: item.name,
        link: `${ctx.origin}/animator/${item.id}`,
        mode: item.mode,
        comp: {
          name: item.compName ?? item.name,
          width: item.width,
          height: item.height,
          fps: item.fps,
          duration: item.seconds,
        },
        layers: item.layers ?? [],
        ...(built.output ? { output: built.output } : {}),
        durationMs: built.durationMs,
        _images: toImages(built.frames, !!a.backdrop_version),
      };
    },

    anim_inspect: async (a, ctx) => {
      const id = typeof a.id === "string" ? a.id.trim() : "";
      if (!id) {
        const list = await ctx.json<AnimationListView>("/api/animator");
        return {
          layeredReady: !!list.effectcraft?.cli,
          desktopEditor: !!list.effectcraft?.app,
          animations: list.items.map((it) => ({
            id: it.id,
            name: it.name,
            mode: it.mode,
            size: `${it.width}×${it.height}`,
            seconds: it.seconds,
            status: it.status,
            hasProject: it.hasProject,
            hasClip: it.hasClip,
            ...(it.layerCount !== undefined ? { layers: it.layerCount } : {}),
            link: `${ctx.origin}/animator/${it.id}`,
            ...pick({ changed: when(it.updatedAt) }, ["changed"]),
          })),
        };
      }
      requireLayered(ctx.user.username);
      const q = new URLSearchParams();
      if (Array.isArray(a.layers) && a.layers.length > 0) {
        q.set("layers", a.layers.map(String).join(","));
      }
      if (typeof a.time === "number" && Number.isFinite(a.time)) {
        q.set("time", String(a.time));
      }
      const qs = q.toString();
      const res = await ctx.json<{
        item?: AnimationDetailView["item"];
        comp: Args;
        layerProps?: Args[];
        diagnostics?: string[];
      }>(`/api/animator/${enc(id)}/inspect${qs ? `?${qs}` : ""}`);
      return {
        id,
        ...(res.item ? { name: res.item.name, mode: res.item.mode, hasClip: res.item.hasClip, watching: res.item.watching } : {}),
        link: `${ctx.origin}/animator/${id}`,
        comp: res.comp,
        ...(res.layerProps ? { layerProps: res.layerProps } : {}),
        ...(res.diagnostics?.length ? { diagnostics: res.diagnostics } : {}),
      };
    },

    anim_patch: async (a, ctx) => {
      requireLayered(ctx.user.username);
      const id = typeof a.id === "string" ? a.id.trim() : "";
      if (!id) throw new ToolError("Give the animation's `id` (`anim_inspect` lists animations).");
      const res = await ctx.json<AnimationDetailView & { applied?: string[]; durationMs?: number; frames?: FramePayload[] }>(
        `/api/animator/${enc(id)}/patch`,
        "POST",
        {
          ...(Array.isArray(a.edits) ? { edits: a.edits } : {}),
          ...(Array.isArray(a.commands) ? { commands: a.commands } : {}),
          ...(typeof a.script === "string" ? { script: a.script } : {}),
          ...(typeof a.backdrop_version === "string" ? { backdropVersion: a.backdrop_version } : {}),
          ...(typeof a.backdrop_time === "number" ? { backdropTime: a.backdrop_time } : {}),
          ...(Array.isArray(a.times) ? { times: a.times } : {}),
          preview: true,
        },
      );
      const item = res.item;
      return {
        id: item.id,
        name: item.name,
        link: `${ctx.origin}/animator/${item.id}`,
        applied: res.applied ?? [],
        layers: item.layers ?? [],
        durationMs: res.durationMs,
        _images: toImages(res.frames, !!a.backdrop_version),
      };
    },

    anim_preview: async (a, ctx) => {
      requireLayered(ctx.user.username);
      const id = typeof a.id === "string" ? a.id.trim() : "";
      if (!id) throw new ToolError("Give the animation's `id` (`anim_inspect` lists animations).");
      const res = await ctx.json<AnimationDetailView & { frames?: FramePayload[]; backdropUsed?: boolean; durationMs?: number }>(
        `/api/animator/${enc(id)}/preview`,
        "POST",
        {
          ...(Array.isArray(a.times) ? { times: a.times } : {}),
          ...(typeof a.backdrop_version === "string" ? { backdropVersion: a.backdrop_version } : {}),
          ...(typeof a.backdrop_time === "number" ? { backdropTime: a.backdrop_time } : {}),
          ...(typeof a.max_side === "number" ? { maxSide: a.max_side } : {}),
        },
      );
      return {
        id: res.item.id,
        name: res.item.name,
        link: `${ctx.origin}/animator/${res.item.id}`,
        backdropUsed: res.backdropUsed === true,
        durationMs: res.durationMs,
        _images: toImages(res.frames, res.backdropUsed),
      };
    },

    anim_render: async (a, ctx) => {
      requireLayered(ctx.user.username);
      const id = typeof a.id === "string" ? a.id.trim() : "";
      if (!id) throw new ToolError("Give the animation's `id` (`anim_inspect` lists animations).");
      const res = await ctx.json<
        AnimationDetailView & {
          bytes?: number;
          durationMs?: number;
          review?: { editId: string; variant: string; assetId: string; versionN: number };
        }
      >(
        `/api/animator/${enc(id)}/render`,
        "POST",
        {
          ...(a.mode === "overlay" || a.mode === "cutaway" ? { mode: a.mode } : {}),
          ...(typeof a.file_to_review === "boolean"
            ? { fileToReview: a.file_to_review }
            : a.mode === "cutaway"
              ? { fileToReview: true }
              : {}),
        },
      );
      const item = res.item;
      return {
        id: item.id,
        name: item.name,
        link: `${ctx.origin}/animator/${item.id}`,
        mode: item.clipMode ?? item.mode,
        clipUrl: `${ctx.origin}/api/animator/${item.id}/clip?rev=${item.rev}`,
        projectUrl: `${ctx.origin}/api/animator/${item.id}/project`,
        bytes: res.bytes,
        durationMs: res.durationMs,
        ...(res.review
          ? {
              reviewLink: `${ctx.origin}/review/${res.review.assetId}?v=${res.review.versionN}`,
              editId: res.review.editId,
              variant: res.review.variant,
              assetId: res.review.assetId,
              versionN: res.review.versionN,
            }
          : {}),
      };
    },
  },
  steps: {
    anim_build: "Building layered animation",
    anim_inspect: "Inspecting animation layers",
    anim_patch: "Patching animation layers",
    anim_preview: "Rendering animation preview",
    anim_render: "Rendering animation video",
  },
};
