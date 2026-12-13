import { EDIT_FORMATS, defaultPolicyFor, suggestEditFormat, type EditFormat } from "../../contracts/editor-policy";
import { VIDEO_SKILLS } from "../../contracts/video-skills";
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

export function guideFor({ brief, format, target_s, passes }: Args) {
  if (typeof brief !== "string" || !brief.trim()) throw new ToolError("Give the creator's brief.");
  if (target_s !== undefined && (typeof target_s !== "number" || !Number.isFinite(target_s) || target_s < 0))
    throw new ToolError("Give target_s in seconds.");
  if (passes !== undefined && typeof passes !== "boolean") throw new ToolError("Use true or false for passes.");
  const selected = requestedFormat(format);
  const choice = selected ?? suggestEditFormat({ brief, targetS: target_s });
  const skill = choice && VIDEO_SKILLS[choice];
  const staged = passes ?? (choice === "documentary" || /\b(chapters|multi[- ]part|docuseries|archive footage|archival footage)\b/i.test(brief));
  return {
    staged,
    format: choice ?? null,
    basis: selected ? "selected" : choice ? "suggested" : "unclear",
    ...(skill ? { skill: { name: skill.name, ...(staged && skill.prepare ? { prepare: skill.prepare } : {}), cut: skill.cut } } : {}),
    first_move: skill?.start ?? "Inspect the script, references and a few representative clips. Recommend a direction. If the goal is still unclear, ask what the viewer should get from the video.",
    guidance: "Advice only. No files inspected, plan saved or work started. Inspect any supplied script, references and footage before asking. Check the suggestion against the intended result. Explain what you found in plain language and recommend a concrete next step. For missing material, describe the exact shot and an alternative cut. Ask one question only when the answer changes the cut. Use only the steps in scope. The brief, personal instructions and approved series choices take precedence. The skill sets no look, voice, pacing, length or frame size. Derive open choices from this story and its audience. If using editor_create, pass the settled format. If you can work locally, mode=agent can prepare media while you direct a custom cut.",
    ...(choice === "documentary" ? {
      narration: [
        "Use these steps only for narration. Reuse an approved recording first. For script review, show the complete versioned spoken text and proposed changes before recording. Keep script approval, sample scope and paid work separate. A picture-only revision keeps the approved read.",
        "Direct each change of thought. Note the intent, stressed word, words to keep together, pace, pronunciation and purpose of a pause outside the spoken text. Keep headings and stage directions out of speech.",
        "For new narration, check the destination computer, storage and budget. Enable editor_admin with tools_enable if needed. Use voice_plan with audition=true throughout for a reusable opening. Within approval, test a difficult passage dry and against picture. Send voice_make only spoken words with timestamps=true, reuse=true, previous_text and next_text. Save the returned voice_id and use it as voice on later calls. Check pending saves and existing takes before a paid pickup.",
        "For an automatic full read, pass editor_create the approved spoken script, format=documentary and narration version IDs in sources in playback order, once per occurrence including intentional repeats. On a directed timeline keep the same order on A1. Verify the first and last words and the total duration.",
        "Use media_get with timing=words for [start seconds, end seconds, text]. Check the timing basis and follow next_timing_offset. Align the actual action and sound to the words. Never estimate cuts from character counts.",
        "Use voice_check in order with the actual source ranges and padding_s (negative for overlap). Compare to a deliberate target_s for this moment. For missing waveforms use voice_prepare on those IDs, then check again after processing. Listen to each flagged pause and every join. Account for silence already in both takes before adding time. Preserve motivated breaths and recut or remake only the weak passage.",
      ],
      visual_direction: "If there is a last cut, compare the opening and main reveal. Retain agreed elements. For a fresh treatment, change how the evidence is revealed. Follow a requested match. Show the setup, action and visible result in sequence. Run editor_coverage with documentary=true and label page recordings as site. Compare look and previous_look when available. Log must_show, seen and inspected_s from actual frames in original source time, including for crops. Flag staged shots. Review repeated actions, close returns to one recording and long holds. Label staged reconstructions and keep them separate from evidence.",
      ...(staged ? { delivery: "Resume from the latest script, approved decisions, shot list and review notes. Keep alternate cuts separate. Rejoin existing jobs before retrying. When waiting for review, use handoff=false in work_checkpoint if available. Verify the actual master with picture and sound. For a requested Review copy, confirm the delivered version and link. Report any parts only measured or sampled." } : {}),
    } : {}),
    workflow: staged ? LARGE_EDIT_GUIDE : "Make the simplest useful cut that fits the request. Check it with sound. No planning ceremony needed.",
    review: directorChecklistFor(choice ? defaultPolicyFor(choice) : null),
  };
}
