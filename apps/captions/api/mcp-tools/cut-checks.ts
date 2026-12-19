import { speechEdges, textCollisions, type TextBox, type VoiceCut } from "../editor/cut-boundaries";
import { compareRanges, pictureUse, type Picture } from "../editor/picture-use";
import { ToolError, type Args } from "./types";

const time = { type: "number", minimum: 0 };
const length = { type: "number", exclusiveMinimum: 0 };
const text = { type: "string" };
const source = { source: text, original: text, in_s: time, source_s: length };
const boxes = {
  type: "array",
  description: "Visible rectangles on the same canvas, in pixels. Split moving text into intervals as its bounds change. End time is exclusive.",
  items: { type: "object", properties: { id: text, start: time, end: time, x: { type: "number" }, y: { type: "number" }, width: length, height: length },
    required: ["id", "start", "end", "x", "y", "width", "height"] },
};
export const cutFields = {
  previous: {
    type: "array", description: "Earlier films or versions. Give every timed range in original seconds, including graphics, screen captures and re-exported material.",
    items: { type: "object", properties: { ...source, role: { type: "string", enum: ["picture", "voice"] } }, required: ["source", "in_s", "source_s", "role"] },
  },
  voice: {
    type: "array", description: "Voice clips after frame rounding. Include line ids, fades and untrimmed word times (s and e) in original source seconds.",
    items: { type: "object", properties: { ...source, line: text, at: time, duration_s: length, fade_in_s: time, fade_out_s: time,
      words: { type: "array", items: { type: "object", properties: { w: text, s: time, e: time }, required: ["w", "s", "e"] } },
    }, required: ["source", "at", "in_s", "duration_s"] },
  },
  fps: length, captions: boxes, labels: boxes,
};

const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const positive = (n: unknown): n is number => valid(n) && n > 0;

function readBoxes(value: unknown): TextBox[] {
  if (!Array.isArray(value) || value.some(b => !b || typeof b.id !== "string" || !b.id.trim() ||
    !valid(b.start) || !positive(b.end) || b.end <= b.start || !Number.isFinite(b.x) || !Number.isFinite(b.y) ||
    !positive(b.width) || !positive(b.height))) throw new ToolError("Give each text box an id, start, end, x, y, width and height.");
  return value;
}

function recording(clip: Args) {
  const id = clip?.original ?? clip?.source;
  if (typeof id !== "string" || !id.trim()) throw new ToolError("Give the original source for each range.");
  return id.trim();
}

export function cutChecks({ previous = [], voice, captions, labels, fps }: Args, pictures: Picture[]) {
  if (!Array.isArray(previous)) throw new ToolError("Give previous as a list of time ranges.");
  const archive: Picture[] = [], readings: Picture[] = [];
  for (const clip of previous) {
    if (!valid(clip?.in_s) || !positive(clip.source_s) || !["picture", "voice"].includes(clip.role))
      throw new ToolError("Each previous range needs a role (picture or voice), in_s and source_s.");
    (clip.role === "voice" ? readings : archive).push({ src: recording(clip), at: 0, from: clip.in_s, span: clip.source_s });
  }
  const clips: VoiceCut[] = [];
  if (voice !== undefined) {
    if (!Array.isArray(voice)) throw new ToolError("Give voice clips as a list.");
    for (const c of voice) {
      if (!valid(c?.at) || !valid(c.in_s) || !positive(c.duration_s) || !positive(c.source_s ?? c.duration_s) ||
          !valid(c.fade_in_s ?? 0) || !valid(c.fade_out_s ?? 0)) throw new ToolError("Check voice at, in_s, duration_s, source_s and fades.");
      if (c.words !== undefined && (!Array.isArray(c.words) || c.words.some((w: Args) =>
          typeof w?.w !== "string" || !valid(w.s) || !positive(w.e) || w.e <= w.s)))
        throw new ToolError("Give original words with w, s and e in source seconds.");
      clips.push({ src: recording(c), at: c.at, from: c.in_s, span: c.source_s ?? c.duration_s, duration: c.duration_s,
        line: typeof c.line === "string" ? c.line : undefined, fadeIn: c.fade_in_s, fadeOut: c.fade_out_s, words: c.words });
    }
    clips.sort((a, b) => a.at - b.at);
  }
  let text;
  if (captions !== undefined || labels !== undefined) {
    if (!positive(fps)) throw new ToolError("Give the export fps for the caption and label check.");
    text = textCollisions(readBoxes(captions), readBoxes(labels), fps);
  }
  return {
    previous_pictures: compareRanges(pictures, archive),
    ...(voice !== undefined ? { voice: { within: pictureUse(clips), previous: compareRanges(clips, readings), edges: speechEdges(clips) } } : {}),
    ...(text ? { text } : {}),
  };
}
