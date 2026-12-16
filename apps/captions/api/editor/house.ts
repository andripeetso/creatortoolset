import { configuredVideoSkill, type VideoSettings } from "../../contracts/video-skills";
import type { EditFormat, EditPolicy } from "../../contracts/editor-policy";

/**
 * Policy-driven house guidance for the AI Editor's chat tools and Director's pass.
 * Its own module so chat.ts (imported by the assistant) and mcp-tools/editor-agent.ts share one source without a cycle.
 */

/** Keep only the routing decision in the two general prompts. */
export const EDIT_START = `For a new video or an explicit video skill, call editor_guide first to open the matching built-in process, before media_search, ask_folder or editor_create. Pass the creator's own words. Infer the intended result, even if unnamed. A reel from a podcast is a reel. A real story told through narration and archive is a documentary, even on YouTube. For chapters, sourcing or a new series look, set passes=true. Follow the returned workflow and the creator’s choices. If the skill is off, follow the brief directly. Skip this for routine revisions, feedback, titles and captions unless a skill was requested. Leave finished work alone when feedback is for next time.`;

/** Returned on demand for substantial productions, across formats. */
export const LARGE_EDIT_GUIDE = `Guide the creator in passes. Follow explicit instructions for an uninterrupted run or an already approved workflow. Pick up at the current pass.
- Enter planning before production on a new large brief. Research and inspect first. Keep the supplied story, chapter order and creator's position intact. Compare recorded duration with the target. Put alternative premises or script changes up for a separate decision.
- Look for a named original or reference in the brief, front matter, links and attachments. Inspect the opening closely and sample later scenes with sound. Cite moments that show pacing, typography, archive treatment, camera or cursor moves and transitions. Distinguish what you observed from new ideas. If missing, offer to analyze a reference. Never claim to have watched what you could not access.
- Present a short plan for comment and approval before recording narration, generating assets, cutting or rendering. Use present_edit_plan when available. Give target_s and covered_s when known, or state the gap in words. Count only distinct usable pictures. A shot seen in a reference is not in hand. Build one representative sequence from verified material, with extra care for the opening. If it needs a new shot, say so and show how the sample works without it. If the look is open, offer distinct visual treatments for the same moment and recommend one. Show the actual process or event when possible.
- A request for the whole video is not approval of the plan. Comments alone mean revise and show the plan again. A clear choice of a look in the creator's own words can include refinements. Inspect their supplied footage, overlays and sound folders first. Follow their directions on intensity and exclusions even when the reference uses a stronger effect.
- Once the plan is approved, make just the agreed sample. Show it after watching and listening through it. Ask one concrete question about the result before expanding it. Record confirmed choices with an example, pacing, sources, intensity and exclusions in the project's notes. Carry only agreed series choices into later episodes. Keep episode choices and pending ideas separate.
- Find the series direction in workspace_files, memory or the creator’s named reference folder. Keep an editable production log with the script path, agreed look, actual source ranges, cue times, missing shots, stage and requested deliverables. Carry it in work_checkpoint evidence. Track the remaining work until the creator’s requested outputs are verified. Use status=working for unfinished passes, status=waiting at sample review and status=complete on final delivery.
- For a narrated documentary, use editor_guide's narration pass. Review script changes separately. Keep delivery marks out of speech, audition the difficult line and check measured pauses before adding any space at a join.
- Let the material lead. A sequence can grow from an action, a voice, an image or a sound. Test how they work together. Keep an editable shot list with source, in/out, purpose and sound cue. For a recognizable event, find its actual sound and time the onset to the visible result. Let it be heard over the score.
- Map each claim or beat to inspected material of the right subject, era and version. For an interaction, show people acting and responding. A control or menu alone cannot establish that it happened. Check visible text in the footage against the requested language. Check spoken length against usable, distinct source ranges across the whole film. Use editor_coverage on the planned sequence (tools_enable editor_admin if needed), or track sources, in/out times and gaps locally. Give the same visible action the same short action label across takes. Review repeated_actions, unlabeled_at and origin_unknown_at against originals. Keep original IDs and offsets through crops and exports. Mark generated true or false from provenance. A thumbnail cannot verify a moment. Inspect the original at the intended time, including what happens before and after. Vary what happens on screen, the setting and shot size. A fresh timecode or crop can still repeat the same scene. A filled timeline or a clean render does not establish that the pictures tell the story.
- Give every narration pause a visual purpose. Mark the pauses from the recorded voice in editor_coverage or the local shot list. Say what the viewer will notice and when. If a reveal needs time before the next words, give its read_s from the moment it becomes legible. Bring it forward if it lands too late. A reaction, an action completing or a deliberate hold can carry a pause. Trim unmotivated gaps where the brief allows.
- Review cut_checks and other jump cuts at playback speed with sound. Compare the last frame before each cut with the first after it. On the same page, face or scene, a tiny shift or restarting a push looks like a stutter. Hold the page and move the highlight, keep one continuous move, or punch in clearly on the next detail. Keep framing steady while people read. Avoid a dead stretch followed by rushed cuts. In screen recordings, remove retries and detours while keeping the process truthful.
- Listen to the full mix across pauses, chapter joins and the ending. Catch accidental drops to silence separately from pauses in speech. Carry natural ambience or a sound tail across the cut where useful. Preserve deliberate silence. Check source audio for embedded music and avoid competing tracks.
- If coverage falls short, name the missing scene and where it belongs. Search the library, original recordings and earlier shot logs. Where available and authorized, source archive, capture a real process or direct a new take. Give a concrete shot brief with action, angle, result and hold. Verify the take. Otherwise request specific material or recommend a shorter cut. Keep working on supported sections. Never pad with loops, unrelated shots, generic cards or unrequested AI imagery. Label reconstructions and distinguish them from archival evidence.
- Keep visual look boards separate from video graphics. Concept stills help the creator pick a direction — never paste static browser screenshots into a video on a slow zoompan or snap overlays on/off in a single frame. When a video uses graphic cards, callouts, diagrams, or highlights, render genuine eased/keyframed motion (Animator via tools_enable("animator") and anim_build, card_make, ct-designer animate, Remotion, or frame-rendered Playwright/Canvas) and inspect multiple frames across each entrance and transition to verify it actually moves.
- Check native pixel dimensions of sourced stills, archive plates, and overlays before placing them in a 1080p/4K frame. Avoid upscaling tiny web thumbnails (< 600 px) across the screen when higher-resolution originals, clean inset framing, or vector/HTML diagrams work better. Address measured dead-air gaps and unintended frozen or near-static stretches surfaced by render_check or film-check.mjs before delivery.
- Run a decoded picture check on the final master even for a custom cut. Inspect both time ranges of possible repeats. Preserve purposeful callbacks and replace filler. Distinguish what you saw and heard from sampled frames, transcripts and meter readings.
- Watch the delivery file with sound, especially the opening, risky joins and ending. Report unverified sections, remaining gaps and staged material honestly. When requested, derive subtitles, chapters, credits and packaging from the final cut.`;

const TOOL_STAGING_GUIDANCE =
  "The user's brief and notes always override defaults and never get blocked by them. When combining several timeline tools in one pass (editor_patch, sfx_add, card_make), pass render: false on the earlier calls to stage the edits, then finish with editor_render once. Use editor_history and editor_restore to inspect or roll back to an earlier saved revision or Review version.";

const TECHNICAL_CLEANLINESS =
  "Always verify what the user actually asked for first, plus technical cleanliness: full visual coverage with zero unintended black gaps or blank frames (audio-only/graphic timelines MUST cover the whole duration with card_make, visual_generate, or footage — an all-black render is rejected before Review), consistent canvas aspect ratio and framing (no unintended cropping or black bars), no flash frames, clean audible mix, cuts landing cleanly on natural boundaries, and visual verification with editor_look after rendering before calling a draft done.";

/**
 * Format-neutral, brief-first baseline used when no explicit EditPolicy is attached.
 * Never forces Reels/TikTok dogma unless the brief or active format asks for it.
 */
export const HOUSE_RULES = [
  "Brief-first editing defaults (when the brief and the person's notes say nothing else):",
  TECHNICAL_CLEANLINESS,
  "Match the edit's format and the user's intent — do NOT force short-form Reels/TikTok conventions (first-1.5 s face hook, alternating punch-ins, dense B-roll, multi-beat motion cards, whoosh SFX, CTA, or end card) unless the brief or format calls for them.",
  TOOL_STAGING_GUIDANCE,
].join(" ");

const FORMAT_RULES: Record<EditFormat, string> = {
  short_talking:
    "Format defaults (short_talking — short-form talking-head): open with the face on camera in the first 1.5 s (when there is A-roll) and land the call to action on camera; edit for rhythm and contrast — vary cut pacing across the arc (snappy 0.8–1.6 s beats in the hook and rapid lists, expressive 3–5 s holds on core points, never flat identical-length cuts in a row) and cut cleanly on word or breath-pause boundaries, never mid-word; use alternating punch-ins where helpful; when animating with card_make, prefer cohesive multi-beat scenes (5–12 s) choreographed to exact word timestamps and transparent overlays (V3..V9) over disconnected 2 s slides; place sound effects intentionally on visual transitions, pop-ins, and emphasis beats (around -12 dB, pre-lapping whooshes ~0.12 s before cuts) rather than blindly on a timer.",
  vlog_pov:
    "Format defaults (vlog_pov — POV / story vlog): preserve chronological story flow and natural or comedic pauses (do NOT chop out reactions, reveals, or visual beat pauses); keep primary POV footage uncovered instead of carpet-bombing with B-roll; add minimal meme/callout graphics and subtle SFX only where the brief or comedic moment asks for them; zero forced first-1.5 s face-hook, punch-ins, CTA, or end card.",
  youtube_long:
    "Format defaults (youtube_long — long-form YouTube): preserve narrative arc and chronological structure; trim only dead air while keeping natural breathing room and long expressive holds; place B-roll sparsely only where it adds genuine visual evidence (never cover visual reveals); use clean lower-thirds/chapter titles and subtle SFX where helpful; zero forced Reels/TikTok rapid jump-cuts, punch-ins, or hype CTA/end-card dogma unless asked.",
  documentary:
    "Format defaults (documentary): preserve the story and meaningful holds. Cover narration with specific evidence, action and places. Let interviews breathe. Use graphics to explain what footage cannot show. Match sound to the world on screen (target ~-16 LUFS).",
  podcast_interview:
    "Format defaults (podcast_interview): preserve natural conversational flow and speaker turns; keep shots steady on the active speaker (no forced punch-ins and no B-roll carpet-bombing); maintain a clean, audible dialogue mix (target ~-16 LUFS); use simple speaker lower-thirds only if requested; zero forced face-hook, whoosh SFX, CTA, or end card.",
  screen_demo:
    "Format defaults (screen_demo — screen recording / product demo): preserve step-by-step chronological clarity; keep framing in fit mode so UI text, menus, and cursor actions are never cropped off; allow long holds while viewers read the interface; do NOT cover the screen with unsolicited B-roll; use crisp callouts/lower-thirds and subtle UI SFX only where helpful; zero forced face-hook, punch-ins, CTA, or end card.",
  montage_music:
    "Format defaults (montage_music — beat-synced montage / music piece): cut to musical beats and energy arc (regular beat-synced shot durations are intentional here); maintain full visual coverage with strong shot and motion variety plus cinematic transitions/SFX; zero forced talking-head face-hook, spoken CTA, or end card.",
  visualizer_graphic:
    "Format defaults (visualizer_graphic): keep focus on the audio-reactive or graphic canvas and clean audio track; sustained holds and regular rhythmic motion are intentional; zero forced B-roll, face-hook, punch-ins, CTA, or end card.",
  slideshow:
    "Format defaults (slideshow): preserve photo order and clean framing (blur_bg or clean fit with no awkward cropping); allow comfortable hold durations to view each photo; use subtle transitions and captions/lower-thirds only as requested; zero forced face-hook, B-roll, punch-ins, CTA, or end card.",
  custom:
    "Format defaults (custom): follow the user's brief and explicit policy settings strictly; do NOT impose short-form Reels/TikTok conventions unless the brief asks for them.",
};

const FORMAT_CHECKLIST: Record<EditFormat, string> = {
  short_talking:
    "brief requirements, technical cleanliness (aspect consistency, no flash frames, clean audible mix), pacing & rhythm (first-1.5 s face hook when A-roll is present, fix flat metronomic stretches or mid-word visual cuts, vary tempo across hook, lists, and holds, punch-ins where appropriate), cohesive multi-beat motion cards / transparent overlays synced to spoken beats (if requested or styled), fitting B-roll on visual lines, intentional transition/accent SFX (whooshes/pops via find_sound_effects / sfx_add), on-camera CTA, and end card (if asked).",
  vlog_pov:
    "brief requirements, technical cleanliness (aspect consistency, no flash frames, audible mix), chronological story flow & comedic/natural pauses preserved (no over-chopped gaps), primary POV footage left uncovered on visual jokes/reveals (no unsolicited B-roll), minimal meme/callout graphics and subtle SFX only if the brief or moment calls for them (do NOT force a face-hook, punch-ins, CTA, or end card).",
  youtube_long:
    "brief requirements, technical cleanliness (aspect consistency, no flash frames, clean audible mix), chronological/narrative pacing with natural breathing room, sparse B-roll only where it adds visual context (never covering visual reveals), clean lower-thirds/chapter titles and subtle SFX if asked (do NOT force TikTok jump-cuts, punch-ins, or short-form CTA/end-card).",
  documentary:
    "brief requirements, technical cleanliness (aspect consistency, no flash frames, clean ~-16 LUFS mix), evidence matched to each claim and period, unexplained replays and generated stand-ins flagged across chapters, narrative pacing and reflective holds preserved, a clear change of focus at cuts, purposeful pauses and sound timed to visible events.",
  podcast_interview:
    "brief requirements, technical cleanliness (aspect consistency, no flash frames, clean ~-16 LUFS dialogue mix), natural conversational pacing and clean speaker turns, steady framing without unsolicited B-roll or punch-ins, speaker lower-thirds only if asked (do NOT force face-hook, whoosh SFX, CTA, or end card).",
  screen_demo:
    "brief requirements, technical cleanliness (aspect consistency, UI never cropped — fit framing, no flash frames, clear audible narration), step-by-step chronological clarity with comfortable reading holds, no unsolicited B-roll covering the UI, crisp callouts/lower-thirds and subtle SFX only if helpful (do NOT force face-hook, CTA, or end card).",
  montage_music:
    "brief requirements, technical cleanliness (aspect consistency, no flash frames, clean audio mix), beat alignment and energy arc across the music, full visual coverage with varied shots/motion, cinematic transitions & SFX if asked (do NOT force talking-head face-hook, spoken CTA, or end card).",
  visualizer_graphic:
    "brief requirements, technical cleanliness (aspect consistency, clean graphic rendering, clean audio mix), audio-visual sync and visual continuity (do NOT force B-roll, face-hook, punch-ins, CTA, or end card).",
  slideshow:
    "brief requirements, technical cleanliness (aspect consistency, clean photo framing with no awkward crops, clean audio mix), photo sequence and comfortable viewing holds, subtle transitions and titles/captions only if asked (do NOT force face-hook, B-roll, CTA, or end card).",
  custom:
    "every item the user's brief actually asked for, technical cleanliness (aspect consistency, no flash frames, clean audible mix, clean pacing on natural boundaries), and strict adherence to the edit's explicit policy (do NOT add unsolicited Reels/TikTok conventions).",
};

/** Format-specific craft defaults, exposed directly to editor_guide so custom/local builds get the same craft bar as server-side timelines. */
export function formatRulesFor(format: EditFormat): string {
  return FORMAT_RULES[format] ?? FORMAT_RULES.custom;
}

/** Policy-aware house rules text: brief-first and tailored to `policy.format` (only applying Reels/talking-head defaults for `short_talking`). */
export function houseRulesFor(policy?: EditPolicy | null): string {
  if (!policy) return HOUSE_RULES;
  return [TECHNICAL_CLEANLINESS, formatRulesFor(policy.format), TOOL_STAGING_GUIDANCE].join(" ");
}

/** Policy-aware checklist for the Director's pass. */
export function directorChecklistFor(policy?: EditPolicy | null, settings: VideoSettings = {}): string {
  if (!policy) return FORMAT_CHECKLIST.custom;
  const format = policy.format;
  const skill = configuredVideoSkill(format, settings);
  return skill ? [FORMAT_CHECKLIST[format], skill.check].join(" ") : FORMAT_CHECKLIST.custom;
}
