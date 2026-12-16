import { EDIT_FORMATS, defaultPolicyFor, suggestEditFormat, type EditFormat } from "../../contracts/editor-policy";
import { configuredVideoSkill, type VideoSettings } from "../../contracts/video-skills";
import { directorChecklistFor, formatRulesFor, LARGE_EDIT_GUIDE } from "../editor/house";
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
  description: "Open the built-in production skill for the requested format. Start here on every new video, before asking for footage, or when the creator requests a video skill. Reads no files and starts no jobs.",
  inputSchema: {
    type: "object",
    properties: {
      brief: { type: "string", description: "The original request in the creator’s own words, including constraints." },
      format: editFormatArg,
      target_s: { type: "number", minimum: 0 },
      passes: { type: "boolean", description: "Use for multiple chapters, substantial sourcing or establishing a series look. False for a straightforward cut." },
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
      workflow: "Work within the requested scope.", review: directorChecklistFor(null),
    };
  }
  const staged = passes ?? (choice === "documentary" || /\b(chapters|multi[- ]part|docuseries|archive footage|archival footage)\b/i.test(brief));
  return {
    staged,
    format: choice ?? null,
    basis: selected ? "selected" : choice ? "suggested" : "unclear",
    ...(skill ? { skill: { name: skill.name, ...(staged && skill.prepare ? { prepare: skill.prepare } : {}), cut: skill.cut } } : {}),
    ...(choice && skill ? { craft: formatRulesFor(choice) } : {}),
    first_move: skill?.start ?? "Inspect the script, references and a few representative clips. Recommend a direction. If the goal is still unclear, ask what the viewer should get from the video.",
    guidance: "Advice only. No files inspected, plan saved or work started. Inspect any supplied script, references and footage before asking. Check the suggestion against the intended result. Explain what you found in plain language and recommend a concrete next step. For missing material, describe the exact shot and an alternative cut. Ask one question only when the answer changes the cut. Use only the steps in scope. Format craft defaults are starting points only — the brief, personal instructions and approved series choices always take precedence, and the skill locks in no look, voice, length or frame size. Derive open choices from this story and its audience. If using editor_create, pass the settled format. If you can work locally, mode=agent can prepare media while you direct a custom cut.",
    ...(skill?.narration ? { narration: skill.narration, visual_direction: skill.visual_direction } : {}),
    ...(staged && skill?.delivery ? { delivery: skill.delivery } : {}),
    workflow: staged ? LARGE_EDIT_GUIDE : "Make the simplest useful cut that fits the request. Check it with sound. No planning ceremony needed.",
    review: directorChecklistFor(choice ? defaultPolicyFor(choice) : null, settings),
  };
}
