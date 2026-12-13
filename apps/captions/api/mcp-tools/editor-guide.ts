import { EDIT_FORMATS, defaultPolicyFor, suggestEditFormat, type EditFormat } from "../../contracts/editor-policy";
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
  description: "Start here on every new video, even before asking for footage. Get the first creative decision and review criteria. Reads no files and starts no jobs.",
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

// Direct the first creative decision. Rendering rules already live in the edit policy.
const firstMove: Record<EditFormat, string> = {
  documentary: "Find the story question and the hardest claim to illustrate. Test the opening with the actual voice and a sequence that proves something. For a process, show the action, response and result. Compare the reference with this sequence.",
  youtube_long: "Identify what the title promises. Start with the strongest demonstration or question, outline where it pays off and check what keeps the middle moving.",
  short_talking: "Find one self-contained point in the transcript. Try the strongest complete line first and keep the payoff. Check the face and captions together at phone size.",
  podcast_interview: "Sync speakers and microphones. Try one question, answer and reaction. Check meaning, overlaps and who is listening before removing a pause.",
  screen_demo: "Find the finished result. Trace one complete path to it, showing the pointer, the click and the changed state. Remove retries and check the smallest important text.",
  vlog_pov: "Find the moment the day changes. Keep the lead-in, real sound and reaction together. Preserve orientation when moving between places.",
  montage_music: "Map the song's phrases and strongest change. Build toward it with different actions and shot sizes. Test one passage across the change before repeating its rhythm.",
  visualizer_graphic: "Test one quiet passage and a peak with the actual audio. Check that graphics respond to the music and that any text remains readable.",
  slideshow: "Find the ordering principle and anchor photos. Test the widest and tallest images together, protecting faces and giving captions time to read.",
  custom: "Use the creator's reference or constraints to define success. Show the smallest example that resolves the biggest uncertainty.",
};

export function guideFor({ brief, format, target_s, passes }: Args) {
  if (typeof brief !== "string" || !brief.trim()) throw new ToolError("Give the creator's brief.");
  if (target_s !== undefined && (typeof target_s !== "number" || !Number.isFinite(target_s) || target_s < 0))
    throw new ToolError("Give target_s in seconds.");
  if (passes !== undefined && typeof passes !== "boolean") throw new ToolError("Use true or false for passes.");
  const selected = requestedFormat(format);
  const choice = selected ?? suggestEditFormat({ brief, targetS: target_s });
  const staged = passes ?? (choice === "documentary" || /\b(chapters|multi[- ]part|docuseries|archive footage|archival footage)\b/i.test(brief));
  return {
    staged,
    format: choice ?? null,
    basis: selected ? "selected" : choice ? "suggested" : "unclear",
    first_move: choice ? firstMove[choice] : "Inspect the script, references and a few representative clips. Recommend a direction. If the goal is still unclear, ask what the viewer should get from the video.",
    guidance: "Advice only. No files inspected, plan saved or work started. Inspect any supplied script, references and footage before asking. Check the suggestion against the intended result. Explain what you found in plain language and recommend a concrete next step. For missing material, describe the exact shot and an alternative cut. Ask one question only when the answer changes the cut. Respect a precise brief or an approved look. If using editor_create, pass the settled format. If you can work locally, mode=agent can prepare media while you direct a custom cut.",
    ...(choice === "documentary" ? {
      narration: [
        "Respect requested script review before production. Mark each beat’s intent, stressed word, pace, pronunciation and reason for a pause separately from the spoken copy. Keep headings and stage directions out of speech.",
        "Enable editor_admin with tools_enable if needed. Run voice_plan with audition=true throughout for a reusable short opening. Use voice_make with timestamps=true and reuse=true from the first request. Once approved, audition a short passage with a handoff, a name and a reveal. Listen for rushed words, odd breaths and unwanted stops. Keep voice_id consistent and use previous_text and next_text for continuity. Adjust speed or stability only as needed.",
        "Use media_get with timing=words for [start seconds, end seconds, text]. Check the timing basis and follow next_timing_offset. Align the actual action and sound to the words. Never estimate cuts from character counts.",
        "Use voice_check in order with the actual source ranges and padding_s (negative for overlap). Compare to a deliberate target_s for this moment. For missing waveforms use voice_prepare on those IDs, then check again after processing. Listen to each flagged pause and every join. Account for silence already in both takes before adding time. Preserve motivated breaths and recut or remake only the weak passage.",
      ],
      visual_direction: "Compare with the last cut. Keep agreed series elements and choose a distinct visual idea, palette and shot rhythm for this story. Show the setup, action and visible result in sequence. Run editor_coverage with documentary=true and label page recordings as site. Compare look and previous_look. Log must_show, seen and inspected_s from actual frames and flag staged shots. Review repeated actions, close returns to one recording and long holds. Label staged reconstructions and keep them separate from evidence.",
    } : {}),
    workflow: staged ? LARGE_EDIT_GUIDE : "Make the simplest useful cut that fits the request. Check it with sound. No planning ceremony needed.",
    review: directorChecklistFor(choice ? defaultPolicyFor(choice) : null),
  };
}
