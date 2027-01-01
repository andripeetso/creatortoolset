import { configuredVideoSkill, type VideoSettings } from "../../contracts/video-skills";
import type { EditFormat } from "../../contracts/editor-policy";

/** Available in chat and to external clients. The full guide is fetched only when useful. */
export const EDIT_START = `Use editor_guide for a requested video skill or when format guidance would help. Pass the creator's brief and the intended output (a reel from a podcast is a reel). Set passes=true for optional production planning. Follow the brief directly when the skill is off. When resuming on another computer or after a summary, refresh editor_guide with edit and matching skills. Prefer server revisions over old copies. On series work include history=true and read prior feedback with get_review. Leave finished work alone when feedback is for next time.
When editing, add fitting effects automatically where they help the scene. For custom Foley or ambience use sfx_add with sounds: [{at, prompt, provider: 'chatgpt', seconds}]. If your client has ChatGPT Sound, you can generate there, save the WAV and import it with use_file (to: library, sound: effect, using upload_file first for an external client on a different computer). Place that exact version with sounds: [{at, version_id}]. Check sync and levels under dialogue. For a local render you can mix the WAV directly.`;

/** Advice for productions spanning several passes. A guide never grants permission to spend or record. */
export const LARGE_EDIT_GUIDE = `Use the parts that fit the job. Keep the supplied story, chapter order and creator's position intact. Compare recorded duration with the target and explain any gap. Settle proposed changes to text, pace or length before scaling up. Respect an uninterrupted run and previously approved work.
- Check named references, front matter, links and attachments. Inspect the opening and a difficult later scene with sound when available. Distinguish observed choices from suggestions.
- If the creator asks to review a plan or sample, present_edit_plan can show the choices and ends the turn. Include target_s and covered_s when known. Count only distinct usable pictures already in hand. For a sample, use one representative sequence, compare visual treatments for the same moment if useful, and stay within the agreed scope. Otherwise continue the requested work without adding approval stops. Keep recording and spending permissions separate.
- Keep agreed series choices separate from episode notes. For work that spans turns, work_checkpoint can record the script, sources, cue times, gaps and next action. Use waiting for requested review and complete for verified delivery.
- Match claims to the right subject, era and version. Inspect the original action and its result. Preserve source IDs and offsets, and label reconstructions. Use editor_coverage or a local shot list to check actual coverage, repeated_actions and missing material. Where coverage falls short, name the missing scene, look for originals and suggest a specific shot or shorter cut. Avoid unrequested AI imagery. Keep working on supported sections.
- On a revision, list every note from the latest review first. Group notes that share a cause, then look for that cause through the whole cut, including places the creator stopped marking. A note repeated from an earlier round means the last fix missed its cause. Answer each note with its new time or why it remains.
- For narration pauses, check what becomes visible and whether there is time to read it (read_s). Inspect cut_checks where a framing reset may look like a stutter. Keep framing steady while people read. In screen recordings, remove retries and detours only if the steps stay accurate.
- For a camera move spanning cuts, check that it reads as one continuous move. Check sound around risky joins, pauses and the ending for accidental drops to silence or competing embedded music. Preserve deliberate silence. For visible events compare the audio onset to the action.
- Keep visual look boards separate from video graphics. Check native pixel dimensions before enlargement. For motion, inspect the actual entrance and transition (for example with anim_build or a custom render).
- For distinct versions, compare voice and picture reuse with editor_delivery or editor_coverage. Flag lines without alternate takes and check recurring corrections across requested copies.
- Check the delivery file with render_check or equivalent measurements. Compare suspected repeats and preserve purposeful callbacks. Verify changes in context. Distinguish what you actually saw and heard from sampled frames, transcripts and meter readings. Report remaining gaps and unverified sections.`;

const TECHNICAL_REVIEW = "Check the requested result for unintended gaps, flash frames, cropping and audio problems. Preserve intentional choices.";

/** Creative guidance comes exclusively from the account's editable skill. */
export function directorChecklistFor(format?: EditFormat, settings: VideoSettings = {}): string {
  const check = format && configuredVideoSkill(format, settings)?.check;
  return check ? `${TECHNICAL_REVIEW} Where relevant to the brief, consider the creator's review guidance. ${check}` : TECHNICAL_REVIEW;
}
