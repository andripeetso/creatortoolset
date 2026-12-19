import { configuredVideoSkill, type VideoSettings } from "../../contracts/video-skills";
import type { EditFormat } from "../../contracts/editor-policy";

/** Available in chat and to external clients. The full guide is fetched only when useful. */
export const EDIT_START = `Use editor_guide for a requested video skill or when format guidance would help. Pass the creator's brief and the intended output (a reel from a podcast is a reel). Set passes=true for optional production planning. Follow the brief directly when the skill is off. When resuming on another computer or after a summary, refresh editor_guide with edit and matching skills. Prefer server revisions over old copies. On series work include history=true and read prior feedback with get_review. Leave finished work alone when feedback is for next time.`;

/** Advice for productions spanning several passes. A guide never grants permission to spend or record. */
export const LARGE_EDIT_GUIDE = `Use the parts that fit the job. Keep the supplied story, chapter order and creator's position intact. Compare recorded duration with the target and explain any gap. Settle proposed changes to text, pace or length before scaling up. Respect an uninterrupted run and previously approved work.
- Check named references, front matter, links and attachments. Inspect the opening and a difficult later scene with sound when available. Distinguish observed choices from suggestions.
- If the creator asks to review a plan or sample, present_edit_plan can show the choices and ends the turn. Include target_s and covered_s when known. Count only distinct usable pictures already in hand. For a sample, use one representative sequence, compare visual treatments for the same moment if useful, and stay within the agreed scope. Otherwise continue the requested work without adding approval stops. Keep recording and spending permissions separate.
- Keep agreed series choices separate from episode notes. For work that spans turns, work_checkpoint can record the script, sources, cue times, gaps and next action. Use waiting for requested review and complete for verified delivery.
- Match claims to the right subject, era and version. Inspect the original action and its result. Preserve source IDs and offsets, and label reconstructions. Use editor_coverage or a local shot list to check actual coverage, repeated_actions and missing material. Where coverage falls short, name the missing scene, look for originals and suggest a specific shot or shorter cut. Avoid unrequested AI imagery. Keep working on supported sections.
- For narration pauses, check what becomes visible and whether there is time to read it (read_s). Inspect cut_checks where a framing reset may look like a stutter. Keep framing steady while people read. In screen recordings, remove retries and detours only if the steps stay accurate.
- For a camera move spanning cuts, check that it reads as one continuous move. Check sound around risky joins, pauses and the ending for accidental drops to silence or competing embedded music. Preserve deliberate silence. For visible events compare the audio onset to the action.
- Keep visual look boards separate from video graphics. Check native pixel dimensions before enlargement. For motion, inspect the actual entrance and transition (for example with anim_build or a custom render).
- Check the delivery file with render_check or equivalent measurements. Compare suspected repeats and preserve purposeful callbacks. Verify changes in context. Distinguish what you actually saw and heard from sampled frames, transcripts and meter readings. Report remaining gaps and unverified sections.`;

export const CUT_REVIEW = "For distinct versions, map each line to usable original takes. Compare the entire voice and picture tracks with earlier versions in editor_delivery or editor_coverage (voice, previous). Report any shortfalls or exceptions by line. Check the exported sound across every changed join and through the final word. Compare caption and label bounds throughout each transition, including the first and last frames. Follow a recurring correction through every occurrence and every requested copy. Report exactly which versions, comments and intervals you checked. Samples and transcripts alone cannot establish full playback.";

const TECHNICAL_REVIEW = "Check the requested result for unintended gaps, flash frames, cropping and audio problems. Preserve intentional choices.";

/** Creative guidance comes exclusively from the account's editable skill. */
export function directorChecklistFor(format?: EditFormat, settings: VideoSettings = {}): string {
  const check = format && configuredVideoSkill(format, settings)?.check;
  return check ? `${TECHNICAL_REVIEW} Where relevant to the brief, consider the creator's review guidance. ${check} ${CUT_REVIEW}` : TECHNICAL_REVIEW;
}
