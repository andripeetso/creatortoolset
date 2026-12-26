import { reviewPath } from "./review";
import { str, ToolError, type Args, type ToolContext, type ToolModule } from "./types";

const version = { type: "integer", minimum: 1 };
const link = { type: "string", description: "Review ID or owner link." };
const sheet = (description: string) => ({
  description,
  anyOf: [{ type: "array", items: { type: "object" } }, str],
});

function route(ctx: ToolContext, value: unknown) {
  const url = reviewPath(String(value ?? ""), ctx.origin);
  if (!url.startsWith("/api/review/assets/")) throw new ToolError("Give the Review ID or /review/ link from get_review.");
  return url + "/production";
}
const read = (a: Args, ctx: ToolContext, trace = false) => {
  const q = new URLSearchParams();
  if (trace) {
    q.set("trace", "true");
    if (a.comment_id != null) q.set("comment_id", String(a.comment_id));
    if (Array.isArray(a.versions)) q.set("versions", a.versions.join(","));
  } else if (a.compare_to != null) q.set("compare_to", String(a.compare_to));
  if (a.map_revision != null) q.set("map_revision", String(a.map_revision));
  if (a.handles_s != null) q.set("handles_s", String(a.handles_s));
  if (a.version != null) q.set("version", String(a.version));
  return ctx.json(route(ctx, a.link) + "?" + q);
};

export const productionTools: ToolModule = {
  defs: [
    {
      name: "production_attach",
      description: "Attach production data to any existing Review version, including custom renders. Send arrays or CSV with headers. Replaces supplied sections, keeps omitted ones. No recut or approval change.",
      inputSchema: {
        type: "object", required: ["link", "version"], properties: {
          link, version,
          version_id: { ...str, description: "Stable media ID from production_history to detect a reordered version." },
          revision: { type: "integer", description: "Map revision from production_history to detect concurrent changes. Zero for first write." },
          fps: { type: "number", description: "For hh:mm:ss:ff timecodes. Defaults to the Review rate." },
          sha256: { ...str, description: "Optional supplied master digest." },
          groups: sheet("start and optional end in seconds or timecode, key, layer (default picture), track, voice, sha256, src (media ID), from and span (source seconds), action, recipe. Additional fields retained. Also accepts Edit map or credits CSV."),
          music: sheet("Cue rows with start/end or In/Out, title, src, source_in and optional notes."),
          effects: sheet("Cue rows with start or Seconds, duration, sound and other details."),
          outputs: sheet("One row per dependency: output (e.g. short name), key and optional layer matching an input (default picture, specify music or effects for cues). Give sha256 of the input actually used or CT records the unique group hash available at attachment. Repeat the output for each input."),
          responses: sheet("comment_id with optional at (change time here), key (destination group), text, evidence and any other fields. Does not resolve comments."),
          append: { type: "boolean", description: "Append responses instead of replacing the response list." },
        },
      },
    },
    {
      name: "production_history",
      description: "List Review versions and attached production records. Add version for raw maps and filed shots, compare_to for another version and per-layer changes, output impact and excerpt ranges.",
      inputSchema: { type: "object", required: ["link"], properties: { link, version, compare_to: version, map_revision: { ...version, description: "Read one archived production map revision for version. Approval is always current." },
        handles_s: { type: "number", minimum: 0, description: "Extra seconds before and after each changed range, for scene_inspect or editor_render." },
      } },
    },
    {
      name: "feedback_trace",
      description: "Trace original Review comments through other versions, including untimed requests, replies, editor responses, possible source and beat matches. Filter by original version, comment_id or destination versions.",
      inputSchema: { type: "object", required: ["link"], properties: { link, version, comment_id: str, versions: { type: "array", items: version } } },
    },
  ],
  handlers: {
    production_attach: ({ link, ...body }, ctx) => ctx.json(route(ctx, link), "POST", body),
    production_history: (a, ctx) => read(a, ctx),
    feedback_trace: (a, ctx) => read(a, ctx, true),
  },
  steps: {
    production_attach: "Attaching production records",
    production_history: "Reading production history",
    feedback_trace: "Tracing feedback across versions",
  },
};
