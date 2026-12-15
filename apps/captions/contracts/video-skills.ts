import type { EditFormat } from "./editor-policy";

/** Shipped editorial guidance, keyed by the intended output. No account records, style settings or tool access. */
interface VideoSkill {
  name: string;
  when: string;
  start: string;
  prepare?: string[];
  narration?: string[];
  visual_direction?: string;
  delivery?: string;
  /** Also used alone by the Editor's transcript and shot planners, which can only select supplied material. */
  cut: string;
  check: string;
}

export const VIDEO_SKILLS: Record<EditFormat, VideoSkill> = {
  documentary: {
    name: "Online documentary",
    when: "Tell a true story through narration, interviews, observation or archive material, including faceless films.",
    start: "What will viewers discover or feel? Find the moment that earns it. Test the opening and any title against what the material supports.",
    prepare: [
      "Explore competing explanations. Log timecoded quotes in context. Preserve a supplied script’s position, wording and order unless asked to revise it. Look for what changes the viewer’s understanding.",
      "Separate evidence, illustration and atmosphere. A crowded platform can convey urgency. A claim that ridership grew needs a comparison. Verify disputed details independently, distinguish sequence from cause and acknowledge uncertainty. Label reconstructions.",
      "Search existing material first. Trace reposts to originals. Check subject, period and version. Keep the source, author, date, credit, link or file, exact passage or range and what it establishes. Inspect the surrounding action and sound.",
      "Try a costly or widely repeated choice on one representative scene while changes are easy. Keep layers editable where useful. Keep inputs and recipes for custom renders so a local change can stay local.",
    ],
    narration: [
      "Keep approved recordings through picture changes. For script review, show the full versioned spoken text and proposed changes. Separate script approval, sample scope and spending. Check the computer, storage and budget before recording.",
      "Direct whole thoughts. Keep performance notes out of speech. Listen to a difficult passage dry and in the mix. If it drags, check for ideas the picture already conveys before changing the pace.",
      "For a reusable opening keep audition=true on voice_plan calls. With voice_make keep display spelling in text and pronunciation in tts_text. Pass timestamps=true, reuse=true and neighboring speech in previous_text and next_text. Reuse the returned voice_id as voice. Check pending saves and existing takes before a pickup. For saved scripts, documentary_sources with take_plan previews possible charges.",
      "For an automatic cut, give editor_create the approved script, format=documentary and take IDs in sources in playback order, including repeats. Keep that order on A1 for directed edits. Verify endpoints and duration. Check media_get timing=words, its time basis and next_timing_offset before aligning cues.",
      "Use voice_check with actual trims and padding_s. Count pauses already in both takes. For missing waveforms use voice_prepare and recheck. Listen across joins and flagged pauses. Keep time for an action or thought to land.",
    ],
    visual_direction: "Compare the last cut if available. Preserve agreed choices. For a new treatment, vary how the story unfolds. Where a detail is decisive, what distinguishes the intended reading from another plausible one? Follow the viewer’s attention across the cut. If the source lacks the detail, find evidence or flag the gap. In documentary_sources, moment records must_show and timed observations in local source seconds. Check credits for evidence lost to trims. In editor_coverage use documentary=true, must_show, seen and inspected_s in original recording time.",
    delivery: "Resume approved work and rejoin pending jobs. Keep source IDs and ranges tied to timeline cues. For linked Review notes, documentary_sources with changes suggests matches after retiming. Verify the intended occurrence. Check requested captions, chapters, credits and Review links against the delivered master. Report what was only sampled or measured. Use work_checkpoint with handoff=false when awaiting review.",
    cut: "Keep approved narration in order, including intentional repeats. Choose complete thoughts. Keep qualifications and corrections with claims and units with numbers. Time pictures to recorded words and pauses. Allow time to see the change and its result. A new angle can repeat a point. A familiar image can take on new meaning.",
    check: "Watch the export with sound at viewing size. What might a viewer infer from the sequence? Check that the sources support that reading and the opening pays off. Recheck quote context, key details under crops and overlays, and the timing of sound against action.",
  },
  youtube_long: {
    name: "Long-form video",
    when: "Build an essay, explainer or other extended video around a question or demonstration.",
    start: "Name the promise of the title and find the moment that fulfills it. Map what the viewer needs to understand before that moment.",
    cut: "Group related examples around the point they explain. Keep the strongest demonstration and remove repeated setup unless it changes the conclusion. Leave time to see the result before moving on.",
    check: "Start at each chapter boundary and check what question it advances. Verify the ending delivers what the opening offered and any chapter times match the export.",
  },
  short_talking: {
    name: "Talking short",
    when: "Turn a spoken idea or a longer recording into a self-contained short or reel.",
    start: "Find one complete point and the line that makes it worth hearing. Identify what a viewer coming in cold needs to know.",
    cut: "Keep the setup, essential context and payoff together. Remove duplicate starts without clipping a word or changing the speaker’s meaning. Find a clean exit after the idea lands.",
    check: "Watch as someone who has never seen the longer piece. Does the excerpt preserve the speaker’s meaning? At viewing size, check speech joins and follow the key detail throughout each shot with the final framing and captions in place.",
  },
  podcast_interview: {
    name: "Podcast interview",
    when: "Edit a conversation, interview, panel or podcast with one or more speakers.",
    start: "Match each speaker to the right microphone and camera. Check sync at both ends of the recording, then test an exchange with overlap.",
    cut: "Build the conversation from the audio. Keep questions with their answers, preserve meaningful hesitation and use reactions from the exchange they belong to. Keep the room sound continuous through trims.",
    check: "Listen through interruptions and speaker changes for lost words, doubled audio and level shifts. Check lip sync again near the end and verify the meaning of shortened answers.",
  },
  screen_demo: {
    name: "Screen demo",
    when: "Show how to complete a task in a tutorial, walkthrough or product demonstration.",
    start: "Identify the starting state and finished result. Trace one reproducible path between them on the version shown.",
    cut: "Keep the control, action and resulting change visible in order. Remove retries only if the state remains consistent. Match spoken instructions to the step on screen.",
    check: "Follow the steps from the export alone. Check that labels, pointer actions and confirmation states remain legible at delivery size.",
  },
  vlog_pov: {
    name: "Vlog",
    when: "Shape a day, trip or first-person recording into a story.",
    start: "Find where the day changes and what the person filming expected beforehand. Log the places and sounds that orient the viewer.",
    cut: "Keep the lead-in, event and real reaction together. Compress repeated travel while preserving enough landmarks and ambient sound to follow changes of place and time.",
    check: "Check that each arrival makes sense and that a reaction still belongs to the right event. Listen for abrupt changes in background sound.",
  },
  montage_music: {
    name: "Music montage",
    when: "Arrange recorded action around musical phrases for a montage, recap or music video.",
    start: "Map the musical sections and find the strongest change. Choose an action that can carry it and inspect the lead-in and follow-through.",
    cut: "Place the important actions against the chosen musical cues, then shape the approach and release. Preserve complete motion where the viewer needs to see the outcome.",
    check: "Play across phrase changes and the ending. Check the sync of visible accents, repeated actions, clipped motion and the last sound tail.",
  },
  visualizer_graphic: {
    name: "Audio visualizer",
    when: "Create a graphic or audio-reactive sequence for a recording.",
    start: "Test a quiet passage and a peak using the actual audio. Decide what visual change should follow each sound.",
    cut: "Align changes with the intended audio cues. Preserve quiet sections and leave enough time to read any titles. Keep loops continuous where requested.",
    check: "Compare the first and last cues for drift. Check peaks, quiet passages, loop joins and text in the rendered file.",
  },
  slideshow: {
    name: "Photo slideshow",
    when: "Sequence still images for a photo essay, gallery or slideshow.",
    start: "Establish the order and identify the anchor photos. Test the widest and tallest images together before framing the rest.",
    cut: "Use the supplied sequence or group photos by the story they tell. Protect faces and important details. Give complex images and captions enough viewing time.",
    check: "Verify names, dates, image order and crops against the originals. Check the shortest reading time and the final hold with sound if present.",
  },
  custom: {
    name: "Custom video",
    when: "Follow a specific brief or combine formats when no single process fits.",
    start: "Turn the brief into observable results. Test the smallest passage that resolves the biggest uncertainty.",
    cut: "Keep the constraints of each section clear. Choose material that demonstrates the intended change and preserve continuity where formats meet.",
    check: "Compare the result with each requested outcome and inspect the transitions between sections at playback speed.",
  },
};

export const videoSkills = (Object.keys(VIDEO_SKILLS) as EditFormat[]).map((format) => ({
  id: `video:${format}`, format, ...VIDEO_SKILLS[format],
}));

export const videoSkillById = (id: string) => videoSkills.find((s) => s.id === id);

/** Only overridden fields are stored, so a new release can improve untouched steps. */
export const VIDEO_FIELDS = {
  start: "First step", prepare: "Preparation", cut: "Editing", narration: "Narration",
  visual_direction: "Visual direction", check: "Review", delivery: "Delivery",
} as const;
export type VideoField = keyof typeof VIDEO_FIELDS;
export const videoFields = Object.keys(VIDEO_FIELDS) as VideoField[];
export type VideoOverrides = Partial<Record<VideoField, string>> & { on?: boolean };
export type VideoSettings = Partial<Record<EditFormat, VideoOverrides>>;

export function videoFieldText(format: EditFormat, field: VideoField): string | undefined {
  const text = VIDEO_SKILLS[format][field];
  return Array.isArray(text) ? text.join("\n\n") : text;
}

export function configuredVideoSkill(format: EditFormat, settings: VideoSettings): VideoSkill | undefined {
  const changes = settings[format];
  if (changes?.on === false) return;
  const skill = { ...VIDEO_SKILLS[format] };
  for (const field of videoFields) {
    const value = changes?.[field];
    if (value === undefined || skill[field] === undefined) continue;
    if (field === "prepare" || field === "narration") skill[field] = value.split(/\n\n+/);
    else skill[field] = value;
  }
  return skill;
}

export function cutGuidance(format: EditFormat, settings: VideoSettings = {}): string {
  const skill = configuredVideoSkill(format, settings);
  if (!skill) return "";
  return `${skill.name} editing guidance. Apply only where relevant to the supplied material and requested output. The brief, chosen style and revision notes take precedence. ${skill.cut}`;
}
