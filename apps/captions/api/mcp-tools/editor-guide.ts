import { EDIT_FORMATS, suggestEditFormat, type EditFormat } from "../../contracts/editor-policy";
import { configuredVideoSkill, type VideoSettings } from "../../contracts/video-skills";
import { directorChecklistFor, LARGE_EDIT_GUIDE } from "../editor/house";
import { ToolError, type Args, type ToolDef } from "./types";

export const editFormatArg = {
  type: "string", enum: [...EDIT_FORMATS], description: "Intended output, independent of source and platform. Use documentary for nonfiction storytelling and youtube_long for general long videos. Omit if unsure.",
};

export function requestedFormat(value: unknown): EditFormat | undefined {
  if (value === undefined) return;
  const format = EDIT_FORMATS.find(f => f === value);
  if (!format) throw new ToolError("Choose a listed video format or omit format to infer it.");
  return format;
}

export const guideTool: ToolDef = {
  name: "editor_guide",
  description: "Optional production guidance for the intended output. Use when the creator requests a skill or when its advice would help.",
  inputSchema: {
    type: "object",
    properties: {
      brief: { type: "string", description: "The original request in the creator’s own words, including constraints." },
      format: editFormatArg,
      target_s: { type: "number", minimum: 0 },
      passes: { type: "boolean", description: "Opt into detailed guidance for multi-pass work. Defaults to false. Does not request approval or start work." },
    },
    required: ["brief"],
  },
};

export function guideFor({ brief, format, target_s, passes }: Args, settings: VideoSettings = {}) {
  if (typeof brief !== "string" || !brief.trim()) throw new ToolError("Give the creator's brief.");
  if (target_s !== undefined && (typeof target_s !== "number" || !Number.isFinite(target_s) || target_s < 0))
    throw new ToolError("Give target_s in seconds.");
  if (passes !== undefined && typeof passes !== "boolean") throw new ToolError("Use true or false for passes.");
  const selected = requestedFormat(format);
  const choice = selected ?? suggestEditFormat({ brief, targetS: target_s });
  const skill = choice && configuredVideoSkill(choice, settings);
  if (choice && !skill) {
    return {
      format: choice, basis: selected ? "selected" : "suggested", staged: false,
      first_move: "Follow the creator’s brief and supplied material.",
      guidance: "The built-in skill for this format is off. Follow the creator’s instructions without applying that process.",
      workflow: "Work within the requested scope.", review: directorChecklistFor(),
    };
  }
  const staged = passes === true;
  return {
    staged,
    format: choice ?? null,
    basis: selected ? "selected" : choice ? "suggested" : "unclear",
    ...(skill ? { skill: { name: skill.name, ...(staged && skill.prepare ? { prepare: skill.prepare } : {}), cut: skill.cut } } : {}),
    first_move: skill?.start ?? "Inspect the script, references and a few representative clips. Recommend a direction. If the goal is still unclear, ask what the viewer should get from the video.",
    guidance: "The brief, chosen style and revision notes take precedence. Use only relevant suggestions. Pass the settled format to editor_create if used. With mode=agent you can direct your own cut.",
    ...(staged && skill?.narration ? { narration: skill.narration, visual_direction: skill.visual_direction } : {}),
    ...(staged && skill?.delivery ? { delivery: skill.delivery } : {}),
    workflow: staged ? LARGE_EDIT_GUIDE : "Follow the brief and verify the requested result.",
    review: directorChecklistFor(choice, settings),
  };
}
