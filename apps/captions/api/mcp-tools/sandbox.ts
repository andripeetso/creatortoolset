import { SANDBOX_MODES, SANDBOX_TOOL_DESCRIPTION, type SandboxRecipe } from "../../contracts/sandbox";
import { runRenderSandbox } from "../editor/sandbox/pipeline";
import { readEdit } from "../editor/store";
import { currentWorkspaceId } from "../lib/workspace-scope";
import { workspacePermissionsOf } from "../lib/workspaces";
import { homeOf } from "../library/access";
import { mayChange, mayUse, type SessionUser } from "../users";
import { ToolError, type ToolModule } from "./types";

/**
 * Universal Cross-Provider Render Sandbox MCP tool (`GAP-15`).
 * Available to Claude, Codex, Gemini, and Antigravity alike inside the `core` tool domain.
 */
export const sandboxTools: ToolModule = {
  defs: [
    {
      name: "render_sandbox",
      description: SANDBOX_TOOL_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          edit_id: { type: "string", description: "Existing edit ID to attach/update; omit to create a new closed-first edit." },
          variant: { type: "string", description: "Draft variant name (default: v1)." },
          title: { type: "string", description: "Title for a newly created edit." },
          width: { type: "number", description: "Output width in pixels (default 1080)." },
          height: { type: "number", description: "Output height in pixels (default 1920)." },
          fps: { type: "number", description: "Frames per second (default 30, max 60)." },
          duration_s: { type: "number", description: "Render duration in seconds (0.5–180)." },
          assets: {
            type: "array",
            items: { type: "string" },
            description: "Authorized Media Library version IDs mounted read-only as $ASSET_0, $ASSET_1, ...",
          },
          recipe: {
            type: "object",
            description: `Render recipe object with mode (${SANDBOX_MODES.join(" | ")}), html/layers/baseVideo/graph, optional audio cues (voice/music/sfx), and optional symbols.`,
          },
          stage_only: {
            type: "boolean",
            description: "If true, renders privately and returns inspection stills (_images) + Audio QC without filing to Review.",
          },
          file_to_review: {
            type: "boolean",
            description: "Whether to file the passing render into Review as a Closed-First symbolic version (default true unless stage_only=true).",
          },
        },
        required: ["recipe"],
      },
    },
  ],
  handlers: {
    render_sandbox: async (a, ctx) => {
      const rawUser = ctx.user;
      if (!rawUser || rawUser.role === "visitor" || rawUser.viewOnly) {
        throw new ToolError("Forbidden (403): view-only sessions cannot run render_sandbox.");
      }
      const user: SessionUser = {
        ...rawUser,
        cloud: rawUser.cloud ?? false,
        off: rawUser.off ?? [],
      };
      const editId = typeof a.edit_id === "string" && a.edit_id.trim() ? a.edit_id.trim() : undefined;
      const stageOnly = a.stage_only === true;
      const fileToReview = !stageOnly && a.file_to_review !== false;
      const existingEdit = editId ? readEdit(editId) : null;
      const wsId =
        existingEdit?.projectId ??
        existingEdit?.workspaceId ??
        (await currentWorkspaceId(user).catch(() => undefined)) ??
        homeOf(user.username);
      const wsPerms = wsId ? workspacePermissionsOf(user.username, wsId) : null;
      if (!mayUse(user, "editor", wsPerms) || !mayChange(user, "editor", wsPerms)) {
        throw new ToolError("Forbidden (403): you do not have permission to edit in the AI Editor for this workspace.");
      }
      if (fileToReview && !mayChange(user, "review", wsPerms)) {
        throw new ToolError("Forbidden (403): you do not have permission to file renders into Review for this workspace.");
      }

      const rawRecipe = a.recipe;
      if (!rawRecipe || typeof rawRecipe !== "object" || Array.isArray(rawRecipe)) {
        throw new ToolError("Pass a `recipe` object specifying `mode` and render inputs.");
      }
      const r = rawRecipe as Record<string, unknown>;
      const recipe: SandboxRecipe = {
        ...(r as unknown as SandboxRecipe),
        width: typeof a.width === "number" ? a.width : Number(r.width) || 1080,
        height: typeof a.height === "number" ? a.height : Number(r.height) || 1920,
        fps: typeof a.fps === "number" ? a.fps : Number(r.fps) || 30,
        durationS:
          typeof a.duration_s === "number"
            ? a.duration_s
            : typeof r.durationS === "number"
              ? r.durationS
              : typeof r.duration_s === "number"
                ? r.duration_s
                : 3,
      };
      const assets = Array.isArray(a.assets) ? a.assets.filter((x): x is string => typeof x === "string") : undefined;
      try {
        const res = await runRenderSandbox({
          actor: user.username,
          ...(editId ? { editId } : {}),
          ...(typeof a.variant === "string" && a.variant.trim() ? { variant: a.variant.trim() } : {}),
          ...(typeof a.title === "string" && a.title.trim() ? { title: a.title.trim() } : {}),
          ...(assets?.length ? { assets } : {}),
          recipe,
          stageOnly,
          fileToReview,
        });
        return {
          staged: res.staged,
          ...(res.editId ? { editId: res.editId } : {}),
          variant: res.variant,
          ...(res.assetId && res.versionN !== undefined
            ? {
                assetId: res.assetId,
                versionN: res.versionN,
                reviewLink: `${ctx.origin}/review/${res.assetId}?v=${res.versionN}`,
              }
            : {}),
          ...(res.manifestRef ? { manifestRef: res.manifestRef } : {}),
          ...(res.recipeRef ? { recipeRef: res.recipeRef } : {}),
          layers: res.layers,
          audioQc: res.audioQc,
          bytes: res.bytes,
          ...(res.blockedRequests.length ? { blockedRequests: res.blockedRequests } : {}),
          ...(res.frames?.length
            ? {
                _images: res.frames.map((f) => ({
                  text: f.label,
                  jpeg: f.data,
                  mimeType: f.mimeType,
                })),
              }
            : {}),
        };
      } catch (err) {
        throw new ToolError(err instanceof Error ? err.message : String(err));
      }
    },
  },
  steps: {
    render_sandbox: "Rendering in isolated sandbox",
  },
};
