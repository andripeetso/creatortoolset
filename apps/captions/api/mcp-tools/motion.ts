import { slideFiles, type Design } from "../../contracts/design";
import { ToolError, str, type Args, type ToolContext, type ToolModule } from "./types";

const integer = { type: "integer", minimum: 0 };
const ids = { type: "array", items: integer };
const schema = (properties: Args, ...required: string[]) => ({
  type: "object", properties: { id: str, view: str, ...properties }, required: ["id", ...required],
});

async function ask(ctx: ToolContext, a: Args, payload: Args) {
  if (!a.id) throw new ToolError("Give the design id.");
  const result = await ctx.json<Args>(`/api/designs/${encodeURIComponent(String(a.id))}/motion/request`, "POST", { view: a.view, ...payload });
  if (result.error && !result.views) throw new ToolError(String(result.error));
  return result;
}

export const motionTools: ToolModule = {
  defs: [
    {
      name: "design_motion",
      description: "Inspect a Designer window including unsaved changes. Returns view, document, revision, selection, text range, layers, transforms, paths, anchors, tracks, clips and slide durations in ms. Optional frame scopes the read. audio with a page audio track ID returns peaks in bins of bin milliseconds. commands:true lists live commands and their parameters. The full native command catalogue is also available locally via ct-designer commands. For a closed document use design_get and ct-designer animate <file> <request.json> [--out <edited.figcraft>] [--font <file>] with the same frame, times, width or edits fields. Existing scripts and design_file work independently.",
      inputSchema: schema({ frame: integer, audio: integer, bin: integer, commands: { type: "boolean" } }),
    },
    {
      name: "design_apply",
      description: "Edit an open design in one undo step. Pass its view, document and revision. Each entry can be {command,params,as?} from the engine or a motion operation. All times in ms. {op:'set',node,values} merges duration, fps, poster, x, y, source (video time), from and to (stroke trim 0..1). Curves are arrays of {ms,value,ease?} with native easing including Hold and {CustomBezier:[x1,y1,x2,y2]}. Null removes a field. {op:'draw',node,path,keys?} draws any SVG path in slide coordinates. {op:'mark',node,kind,range?} follows a layer or character range [start,end) with Underline, Highlight, Arrow, Circle, Strike or Emphasis. Draw and mark accept colour, width, start, duration, opacity, name. Other ops: sync (ms and optional label move a layer to a transcript word or beat), move (kind Fade, Slide, Pop, Rotate, Zoom, Drift or Grow), reveal, erase, retime (rate is duration multiplier, shift is ms), bind (target, optional range), detach, track (point:[x,y],step?,start,duration), copy (source), link (node is the slide or an existing linked layer, animation is an exported Animator ID), clear. Helpers are optional. For arbitrary file operations use the local command catalogue.",
      inputSchema: schema({ document: integer, revision: integer, label: str, edits: { type: "array", items: { type: "object" } } }, "document", "revision", "view", "edits"),
    },
    {
      name: "design_look",
      description: "See an open slide at any requested times in milliseconds, with the current layers, playing video, drawings and animation. Optional width in pixels. Returns the revision and actual images.",
      inputSchema: schema({ frame: integer, width: { type: "integer", minimum: 1 }, times: { type: "array", items: { type: "number", minimum: 0 } } }, "frame", "times"),
    },
    {
      name: "design_export",
      description: "Save the open Designer page and draw its slides as PNGs and the moving ones as MP4s. Optional frames selects frame IDs. Returns ordered download links for this save; once exported, finals_add can send the whole page, a named section, or specific frame IDs straight to Finals as a carousel or finished piece.",
      inputSchema: schema({ frames: ids }),
    },
  ],
  handlers: {
    design_motion: (a, ctx) => ask(ctx, a, { frame: a.frame, commands: a.commands, audio: a.audio, bin: a.bin }),
    design_apply: (a, ctx) => {
      if (!a.view || !Array.isArray(a.edits) || !a.edits.length) throw new ToolError("Give the current view and the edits.");
      return ask(ctx, a, { edits: a.edits, label: a.label, uid: a.document, revision: a.revision });
    },
    design_look: async (a, ctx) => {
      const { images, ...result } = await ask(ctx, a, { frame: a.frame, times: a.times, width: a.width });
      if (!Array.isArray(images)) return result;
      return { ...result, _images: images.map(({ ms, png }) => ({ text: `Frame ${a.frame} at ${ms} ms`, jpeg: png, mimeType: "image/png" })) };
    },
    design_export: async (a, ctx) => {
      const reply = await ask(ctx, a, { export: true, frames: a.frames });
      if (reply.views) return reply;
      const url = `/api/designs/${encodeURIComponent(String(a.id))}`;
      const { native } = await ctx.json<Design>(url);
      if (!native || native.at !== reply.at) throw new ToolError("The design changed during export.");
      const requested = Array.isArray(a.frames) ? new Set(a.frames) : undefined;
      const frames = native.frames.flatMap((f, n) => {
        if (requested && !requested.has(f.id)) return [];
        if (!f.w || !f.h || (f.ms && !f.video)) throw new ToolError(`Slide ${n + 1} did not finish exporting.`);
        const files = slideFiles(String(a.id), native, n, !!requested);
        return [{ ...f, png: ctx.origin + files.png, mp4: f.video ? ctx.origin + files.mp4 : undefined }];
      });
      if (requested && frames.length !== requested.size) throw new ToolError("A requested slide is missing from this page.");
      if (!frames.length) throw new ToolError("No slides to export.");
      return { ...reply, frames };
    },
  },
  steps: { design_motion: "Reading motion", design_apply: "Editing the design", design_look: "Previewing slides", design_export: "Exporting slides" },
};
