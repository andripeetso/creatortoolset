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
    start: "Find the question the viewer wants answered and the hardest claim to illustrate. Identify a moment that makes the stakes visible. Test it against the title and the available evidence.",
    prepare: [
      "With a topic, investigate competing answers. With interviews, log timecoded quotes in context before outlining. With a script, preserve its position and chapter order. Mark what changes the viewer’s understanding in each chapter and where the opening question gets answered.",
      "For each consequential claim, keep the original source, author, date, link or file, page or time range, credit and what it establishes. Check disputed details independently. Show uncertainty where it remains. A sequence of events alone cannot establish cause.",
      "For a narrated film, read the script aloud. Let the pictures carry visible details and the voice explain why they matter. Separate spoken copy from headings, pronunciation and delivery notes. Track the exact script version and agreed changes.",
      "Search existing recordings and source notes first. When sourcing online, trace reposts to originals and check the subject, period and version. For a web claim, locate the exact passage and hold it legibly in context. Inspect the actual movement and sound around each candidate.",
      "Try the hardest sequence with the intended sound. Keep a shot list with timeline cues, original IDs and ranges, visible action, sound onset and evidence gaps. Separate reconstructions and illustrations from records of the event.",
    ],
    narration: [
      "Use these steps only for narration. Reuse an approved recording first. For script review, show the complete versioned spoken text and proposed changes before recording. Keep script approval, sample scope and paid work separate. A picture-only revision keeps the approved read.",
      "Direct each change of thought. Note the intent, stressed word, words to keep together, pace, pronunciation and purpose of a pause outside the spoken text. Keep headings and stage directions out of speech.",
      "For new narration, check the destination computer, storage and budget. Enable editor_admin with tools_enable if needed. Use voice_plan with audition=true throughout for a reusable opening. Within approval, test a difficult passage dry and against picture. Send voice_make only spoken words with timestamps=true, reuse=true, previous_text and next_text. Save the returned voice_id and use it as voice on later calls. Check pending saves and existing takes before a paid pickup.",
      "For an automatic full read, pass editor_create the approved spoken script, format=documentary and narration version IDs in sources in playback order, once per occurrence including intentional repeats. On a directed timeline keep the same order on A1. Verify the first and last words and the total duration.",
      "Use media_get with timing=words for [start seconds, end seconds, text]. Check the timing basis and follow next_timing_offset. Align the actual action and sound to the words. Never estimate cuts from character counts.",
      "Use voice_check in order with the actual source ranges and padding_s (negative for overlap). Compare to a deliberate target_s for this moment. For missing waveforms use voice_prepare on those IDs, then check again after processing. Listen to each flagged pause and every join. Account for silence already in both takes before adding time. Preserve motivated breaths and recut or remake only the weak passage.",
    ],
    visual_direction: "If there is a last cut, compare the opening and main reveal. Retain agreed elements. For a fresh treatment, change how the evidence is revealed. Follow a requested match. Show the setup, action and visible result in sequence. Run editor_coverage with documentary=true and label page recordings as site. Compare look and previous_look when available. Log must_show, seen and inspected_s from actual frames in original source time, including for crops. Flag staged shots. Review repeated actions, close returns to one recording and long holds. Label staged reconstructions and keep them separate from evidence.",
    delivery: "Resume from the latest script, approved decisions, shot list and review notes. Keep alternate cuts separate. Rejoin existing jobs before retrying. When waiting for review, use handoff=false in work_checkpoint if available. Verify the actual master with picture and sound. For a requested Review copy, confirm the delivered version and link. Report any parts only measured or sampled.",
    cut: "Keep the approved read in order, including intentional repeats. For alternate takes, choose complete thoughts with clear delivery. Keep qualifications with claims, numbers with units and corrections with the statements they change. Time pictures to recorded words and pauses. For a process, show the action, response and result.",
    check: "Trace the opening promise to its payoff. Check the evidence behind each claim, the context of quotes and the labels on staged scenes. Listen across joins and match important sounds to the visible event. Verify credits and any requested captions or chapters against the delivered cut.",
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
    check: "Watch once without the longer recording for context. Check speech joins, captions and important details at the intended viewing size.",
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
