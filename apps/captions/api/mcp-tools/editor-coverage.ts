import { pictureUse, type Picture } from "../editor/picture-use";
import { ToolError, type Args, type ToolDef } from "./types";

const kinds = ["video", "still", "graphic", "gap"];
const seconds = { type: "number", exclusiveMinimum: 0 };
export const coverageTool: ToolDef = {
  name: "editor_coverage",
  description: "Check a proposed picture sequence before cutting, even without an edit. Reports missing visuals, generated material, returning sources and replayed source seconds. Inspect actual content separately.",
  inputSchema: {
    type: "object",
    properties: {
      target_s: { ...seconds, description: "Length to cover, including pauses." },
      shots: {
        type: "array",
        description: "One sequence in playback order. Use gap for missing or unsuitable pictures.",
        items: {
          type: "object",
          properties: {
            kind: { type: "string", enum: kinds },
            duration_s: seconds,
            source: { type: "string", description: "Same original ID across crops and exports. For gaps, describe the missing shot." },
            in_s: { type: "number", minimum: 0, description: "Required for video, in the original file." },
            source_s: { ...seconds, description: "Source time consumed if retimed." },
            generated: { type: "boolean", description: "Flag known AI imagery." },
          },
          required: ["kind", "duration_s", "source"],
        },
      },
    },
    required: ["target_s", "shots"],
  },
};

const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
const round = (s: number) => +s.toFixed(3);

export function coverageOfPlan({ target_s, shots }: Args) {
  if (!positive(target_s) || !Array.isArray(shots)) throw new ToolError("Give a positive target_s and the shots in playback order.");
  const pictures: Picture[] = [];
  const gaps: { at: number; need: string; duration_s: number }[] = [];
  const generated: number[] = [];
  let at = 0, generatedS = 0, graphicS = 0;
  for (const [i, shot] of shots.entries()) {
    const { kind, duration_s, source, in_s, source_s, generated: ai } = (shot ?? {}) as Args;
    if (typeof kind !== "string" || !kinds.includes(kind) || !positive(duration_s) || typeof source !== "string" || !source.trim())
      throw new ToolError(`Shot ${i + 1} needs a kind, positive duration_s and source or missing picture description.`);
    const src = source.trim();
    if (kind === "gap") {
      gaps.push({ at: round(at), need: src, duration_s });
    } else {
      if (ai === true) {
        generated.push(round(at));
        generatedS += duration_s;
      }
      if (kind === "graphic") graphicS += duration_s;
      else if (kind === "still") pictures.push({ at, src });
      else {
        if (typeof in_s !== "number" || !Number.isFinite(in_s) || in_s < 0 || (source_s !== undefined && !positive(source_s)))
          throw new ToolError(`Video shot ${i + 1} needs a nonnegative in_s and, if retimed, a positive source_s.`);
        pictures.push({ at, src, from: in_s, span: source_s ?? duration_s });
      }
    }
    at += duration_s;
  }
  if (target_s - at > 1e-6) gaps.push({ at: round(at), need: "Unplanned ending", duration_s: round(target_s - at) });
  return {
    planned_s: round(at), gaps, graphic_s: round(graphicS), generated_s: round(generatedS), generated_at: generated,
    ...pictureUse(pictures),
  };
}
