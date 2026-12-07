import type { ClosedSymbol } from "./closed-manifest";

/**
 * Shared contract for the Universal Cross-Provider Render Sandbox (`GAP-15`).
 */

export const SANDBOX_MODE_HTML = "html_canvas" as const;
export const SANDBOX_MODE_GRAPH = "ffmpeg_graph" as const;
export const SANDBOX_MODE_HYBRID = "hybrid" as const;

export const SANDBOX_MODES = [SANDBOX_MODE_HTML, SANDBOX_MODE_GRAPH, SANDBOX_MODE_HYBRID] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];

export interface SandboxAudioCue {
  /** Authorized asset alias (`$ASSET_0`, `ASSET_0`, or Media Library `versionId`). */
  asset: string;
  kind: "voice" | "music" | "sfx";
  /** Timeline start time in seconds. */
  atS: number;
  /** Source in-point in seconds (default 0). */
  inS?: number;
  /** Cue duration in seconds (optional; defaults to remaining source/timeline length). */
  durS?: number;
  /** Gain adjustment in dB (optional; defaults: voice 0, music -18 / -26 under voice, sfx -12 + auto-norm). */
  gainDb?: number;
  /** SFX alignment: `"onset"` shifts by probed `onsetS` (default), `"start"` uses literal start. */
  align?: "onset" | "start";
  /** Skip automatic `sfxNormalizationDb` when true. */
  rawGain?: boolean;
  fadeInS?: number;
  fadeOutS?: number;
  /** Extra ducking applied to music cues when voice cues exist (default -8 dB). */
  duckUnderVoiceDb?: number;
}

export interface SandboxHtmlSpec {
  /** Complete HTML document or body fragment rendered in isolated headless browser. */
  html: string;
  /** Render with alpha transparency into VP9+alpha WebM (`yuva420p`). */
  transparent?: boolean;
  /** Human-readable layer label (used in `ClosedManifest` symbols). */
  name?: string;
  /** Start time on the master timeline in seconds (for `hybrid` overlays, default 0). */
  atS?: number;
  /** Duration of this layer in seconds (defaults to `durationS - atS`). */
  durS?: number;
}

export interface SandboxBaseVideo {
  /** Authorized asset alias (`$ASSET_0`, `ASSET_0`, or `versionId`). */
  asset?: string;
  inS?: number;
  durS?: number;
  fit?: "cover" | "contain";
  /** Hex fallback color when no `asset` is provided (default `#111318`). */
  background?: string;
}

export interface SandboxGraphSpec {
  /** Ordered list of authorized asset aliases (`$ASSET_0`, etc.) mapped to media inputs `0..N-1`. */
  inputs: string[];
  /** Filtergraph string operating strictly on inputs `[0:v]`, `[1:a]`, etc. */
  filterComplex: string;
  /** Output video pad label (default `"[v]"`). */
  videoMap?: string;
  /** Optional output audio pad label produced by the graph (e.g. `"[a]"`). */
  audioMap?: string;
}

export interface SandboxRecipe {
  mode: SandboxMode;
  width: number;
  height: number;
  fps: number;
  durationS: number;
  html?: SandboxHtmlSpec;
  layers?: SandboxHtmlSpec[];
  baseVideo?: SandboxBaseVideo;
  /** Structured filtergraph spec for `mode: "ffmpeg_graph"`. */
  ffmpeg?: SandboxGraphSpec;
  /** Alias for `ffmpeg` graph spec. */
  graph?: SandboxGraphSpec;
  audio?: SandboxAudioCue[];
  symbols?: ClosedSymbol[];
  revisionNote?: string;
}

/** Reads the graph spec from either `recipe.ffmpeg` or `recipe.graph`. */
export function graphSpecOf(recipe: SandboxRecipe): SandboxGraphSpec | undefined {
  return recipe.ffmpeg ?? recipe.graph;
}

/** Input schema description for `render_sandbox` (kept in contracts so MCP registration stays concise). */
export const SANDBOX_TOOL_DESCRIPTION =
  "Render bespoke unconstrained motion graphics, kinetic typography, WebGL/SVG/Canvas animations, or hybrid footage+alpha-overlay composites in an isolated no-egress sandbox, gated by Video & Audio QC and filed into Review as a Closed-First symbolic cut. Use stage_only=true to inspect rendered frames before filing.";
