/**
 * Context-aware editing policy chosen by the AI orchestrator (or inferred from media + brief).
 * Replaces hardcoded short-form vertical talking-head Reels assumptions across cut, broll, framing,
 * lookaway, qa, rhythm, house/director, and critique.
 */

export const EDIT_FORMATS = [
  "short_talking",
  "vlog_pov",
  "youtube_long",
  "documentary",
  "podcast_interview",
  "screen_demo",
  "montage_music",
  "visualizer_graphic",
  "slideshow",
  "custom",
] as const;

export type EditFormat = (typeof EDIT_FORMATS)[number];

export const EDIT_MODES = ["auto", "direct", "script", "plan", "moments", "agent"] as const;
export type EditMode = (typeof EDIT_MODES)[number];

export type EditChronology = "preserve" | "reorder_script" | "beat_synced";
export type FramingMode = "fill" | "fit" | "blur_bg" | "letterbox";
export type BrollPolicy = "none" | "ai_sparse" | "talking_head_cadence" | "full_cover";
export type GraphicsStyle = "none" | "minimal_meme" | "lower_thirds" | "multi_beat_motion" | "visualizer";
export type SfxStyle = "none" | "subtle" | "cinematic" | "punchy_shortform";

export interface EditPolicy {
  format: EditFormat;
  chronology: EditChronology;
  silenceCut: { enabled: boolean; minSilenceS: number; keepHeadS: number; keepTailS: number };
  punchIn: { enabled: boolean; scale: number; minHoldS: number; splitS: number };
  framingMode: FramingMode;
  brollPolicy: BrollPolicy;
  brollCadence?: { hookHoldS: number; ctaHoldS: number; minS: number; maxS: number; faceHoldS: number };
  /** True only for direct-to-camera talking-head formats; false for POV vlogs, interviews, documentaries, screen demos. */
  lookawayCover: boolean;
  graphicsStyle: GraphicsStyle;
  sfxStyle: SfxStyle;
  qaRules: {
    minClipS: number;
    minOverlayS: number;
    allowAudioGaps: boolean;
    allowLongHolds: boolean;
    allowFadeToBlack: boolean;
    allowBeatMetronome: boolean;
    targetLufs: number;
  };
}

export type EditPolicyPatch = {
  [K in keyof EditPolicy]?: NonNullable<EditPolicy[K]> extends object ? Partial<NonNullable<EditPolicy[K]>> : EditPolicy[K];
};

const FORMAT_DEFAULTS: Record<EditFormat, EditPolicy> = {
  short_talking: {
    format: "short_talking",
    chronology: "reorder_script",
    silenceCut: { enabled: true, minSilenceS: 0.35, keepHeadS: 0.08, keepTailS: 0.1 },
    punchIn: { enabled: true, scale: 1.08, minHoldS: 3, splitS: 8 },
    framingMode: "fill",
    brollPolicy: "talking_head_cadence",
    brollCadence: { hookHoldS: 1.5, ctaHoldS: 4, minS: 1.2, maxS: 2.4, faceHoldS: 1.6 },
    lookawayCover: true,
    graphicsStyle: "multi_beat_motion",
    sfxStyle: "punchy_shortform",
    qaRules: {
      minClipS: 0.4,
      minOverlayS: 0.6,
      allowAudioGaps: false,
      allowLongHolds: false,
      allowFadeToBlack: false,
      allowBeatMetronome: false,
      targetLufs: -14,
    },
  },
  vlog_pov: {
    format: "vlog_pov",
    chronology: "preserve",
    silenceCut: { enabled: false, minSilenceS: 2.5, keepHeadS: 0.25, keepTailS: 0.35 },
    punchIn: { enabled: false, scale: 1.0, minHoldS: 8, splitS: 30 },
    framingMode: "fill",
    brollPolicy: "none",
    lookawayCover: false,
    graphicsStyle: "minimal_meme",
    sfxStyle: "subtle",
    qaRules: {
      minClipS: 0.5,
      minOverlayS: 0.5,
      allowAudioGaps: true,
      allowLongHolds: true,
      allowFadeToBlack: true,
      allowBeatMetronome: false,
      targetLufs: -14,
    },
  },
  youtube_long: {
    format: "youtube_long",
    chronology: "preserve",
    silenceCut: { enabled: true, minSilenceS: 1.2, keepHeadS: 0.15, keepTailS: 0.2 },
    punchIn: { enabled: false, scale: 1.05, minHoldS: 8, splitS: 25 },
    framingMode: "fill",
    brollPolicy: "ai_sparse",
    lookawayCover: false,
    graphicsStyle: "lower_thirds",
    sfxStyle: "subtle",
    qaRules: {
      minClipS: 0.5,
      minOverlayS: 0.8,
      allowAudioGaps: true,
      allowLongHolds: true,
      allowFadeToBlack: true,
      allowBeatMetronome: false,
      targetLufs: -14,
    },
  },
  documentary: {
    format: "documentary",
    chronology: "preserve",
    silenceCut: { enabled: false, minSilenceS: 3.0, keepHeadS: 0.3, keepTailS: 0.4 },
    punchIn: { enabled: false, scale: 1.0, minHoldS: 12, splitS: 45 },
    framingMode: "fill",
    brollPolicy: "ai_sparse",
    lookawayCover: false,
    graphicsStyle: "lower_thirds",
    sfxStyle: "cinematic",
    qaRules: {
      minClipS: 0.8,
      minOverlayS: 1.2,
      allowAudioGaps: true,
      allowLongHolds: true,
      allowFadeToBlack: true,
      allowBeatMetronome: false,
      targetLufs: -16,
    },
  },
  podcast_interview: {
    format: "podcast_interview",
    chronology: "preserve",
    silenceCut: { enabled: true, minSilenceS: 1.8, keepHeadS: 0.2, keepTailS: 0.25 },
    punchIn: { enabled: false, scale: 1.0, minHoldS: 10, splitS: 40 },
    framingMode: "fill",
    brollPolicy: "none",
    lookawayCover: false,
    graphicsStyle: "lower_thirds",
    sfxStyle: "none",
    qaRules: {
      minClipS: 0.8,
      minOverlayS: 1.0,
      allowAudioGaps: true,
      allowLongHolds: true,
      allowFadeToBlack: true,
      allowBeatMetronome: false,
      targetLufs: -16,
    },
  },
  screen_demo: {
    format: "screen_demo",
    chronology: "preserve",
    silenceCut: { enabled: true, minSilenceS: 1.5, keepHeadS: 0.2, keepTailS: 0.25 },
    punchIn: { enabled: false, scale: 1.0, minHoldS: 10, splitS: 30 },
    framingMode: "fit",
    brollPolicy: "none",
    lookawayCover: false,
    graphicsStyle: "lower_thirds",
    sfxStyle: "subtle",
    qaRules: {
      minClipS: 0.5,
      minOverlayS: 0.5,
      allowAudioGaps: true,
      allowLongHolds: true,
      allowFadeToBlack: true,
      allowBeatMetronome: false,
      targetLufs: -14,
    },
  },
  montage_music: {
    format: "montage_music",
    chronology: "beat_synced",
    silenceCut: { enabled: false, minSilenceS: 99, keepHeadS: 0, keepTailS: 0 },
    punchIn: { enabled: false, scale: 1.0, minHoldS: 2, splitS: 20 },
    framingMode: "fill",
    brollPolicy: "full_cover",
    lookawayCover: false,
    graphicsStyle: "none",
    sfxStyle: "cinematic",
    qaRules: {
      minClipS: 0.2,
      minOverlayS: 0.2,
      allowAudioGaps: true,
      allowLongHolds: false,
      allowFadeToBlack: true,
      allowBeatMetronome: true,
      targetLufs: -14,
    },
  },
  visualizer_graphic: {
    format: "visualizer_graphic",
    chronology: "preserve",
    silenceCut: { enabled: false, minSilenceS: 99, keepHeadS: 0, keepTailS: 0 },
    punchIn: { enabled: false, scale: 1.0, minHoldS: 10, splitS: 60 },
    framingMode: "fill",
    brollPolicy: "none",
    lookawayCover: false,
    graphicsStyle: "visualizer",
    sfxStyle: "none",
    qaRules: {
      minClipS: 0.2,
      minOverlayS: 0.2,
      allowAudioGaps: true,
      allowLongHolds: true,
      allowFadeToBlack: true,
      allowBeatMetronome: true,
      targetLufs: -14,
    },
  },
  slideshow: {
    format: "slideshow",
    chronology: "preserve",
    silenceCut: { enabled: false, minSilenceS: 99, keepHeadS: 0, keepTailS: 0 },
    punchIn: { enabled: false, scale: 1.0, minHoldS: 3, splitS: 30 },
    framingMode: "blur_bg",
    brollPolicy: "none",
    lookawayCover: false,
    graphicsStyle: "lower_thirds",
    sfxStyle: "subtle",
    qaRules: {
      minClipS: 0.5,
      minOverlayS: 0.5,
      allowAudioGaps: true,
      allowLongHolds: true,
      allowFadeToBlack: true,
      allowBeatMetronome: true,
      targetLufs: -14,
    },
  },
  custom: {
    format: "custom",
    chronology: "preserve",
    silenceCut: { enabled: false, minSilenceS: 1.5, keepHeadS: 0.15, keepTailS: 0.2 },
    punchIn: { enabled: false, scale: 1.0, minHoldS: 6, splitS: 20 },
    framingMode: "fill",
    brollPolicy: "ai_sparse",
    lookawayCover: false,
    graphicsStyle: "none",
    sfxStyle: "subtle",
    qaRules: {
      minClipS: 0.3,
      minOverlayS: 0.3,
      allowAudioGaps: true,
      allowLongHolds: true,
      allowFadeToBlack: true,
      allowBeatMetronome: true,
      targetLufs: -14,
    },
  },
};

export function defaultPolicyFor(format: EditFormat): EditPolicy {
  const base = FORMAT_DEFAULTS[format] ?? FORMAT_DEFAULTS.custom;
  return {
    ...base,
    silenceCut: { ...base.silenceCut },
    punchIn: { ...base.punchIn },
    ...(base.brollCadence ? { brollCadence: { ...base.brollCadence } } : {}),
    qaRules: { ...base.qaRules },
  };
}

export function mergeEditPolicy(base: EditPolicy, patch?: EditPolicyPatch | null): EditPolicy {
  const cloneBase = (): EditPolicy => ({
    ...base,
    silenceCut: { ...base.silenceCut },
    punchIn: { ...base.punchIn },
    ...(base.brollCadence ? { brollCadence: { ...base.brollCadence } } : {}),
    qaRules: { ...base.qaRules },
  });
  if (!patch) return cloneBase();
  const start = patch.format && patch.format !== base.format ? defaultPolicyFor(patch.format) : cloneBase();
  const { silenceCut, punchIn, brollCadence, qaRules, ...rest } = patch;
  return {
    ...start,
    ...rest,
    silenceCut: { ...start.silenceCut, ...(silenceCut ?? {}) },
    punchIn: { ...start.punchIn, ...(punchIn ?? {}) },
    ...(start.brollCadence || brollCadence
      ? { brollCadence: { ...(start.brollCadence ?? FORMAT_DEFAULTS.short_talking.brollCadence!), ...(brollCadence ?? {}) } }
      : {}),
    qaRules: { ...start.qaRules, ...(qaRules ?? {}) },
  };
}

export interface PolicyInferenceInput {
  brief?: string;
  name?: string;
  targetS?: number;
  totalSourceDurationS?: number;
  sourceCount?: number;
  hasSeparateBrollFolder?: boolean;
  plan?: boolean;
  hasSong?: boolean;
  stillRatio?: number;
  screenUiRatio?: number;
  speechShare?: number;
  portrait?: boolean;
  framingPunch?: number;
}

function namedFormat(text: string): EditFormat | undefined {
  if (/\b(documentary|mini[- ]?doc|docuseries|docu|short film|non[- ]?fiction (?:film|video)|(?:youtube|online|faceless|feature|short|video|long[- ]form) doc)\b/.test(text)) return "documentary";
  if (/\b(visualizer|audio[- ]?reactive|waveform|spectrum|background video)\b/.test(text)) return "visualizer_graphic";
  if (/\b(slideshow|photo essay|photo montage|gallery)\b/.test(text)) return "slideshow";
  if (/\b(montage|recap|music video|hype|sizzle|beat[- ]?sync)\b/.test(text)) return "montage_music";
  if (/\b(reels?|tiktok|shorts|youtube short)\b/.test(text)) return "short_talking";
  if (/\b(video essay|deep dive)\b/.test(text)) return "youtube_long";
  if (/\b(vlog|pov|day in the life|shopping trip|meta glasses)\b/.test(text)) return "vlog_pov";
  if (/\b(screen ?record(?:ing)?s?|demo|walkthrough|tutorial|saas|screencast|product tour)\b/.test(text)) return "screen_demo";
  if (/\b(podcast|interview|q&a|panel|fireside|conversation)\b/.test(text)) return "podcast_interview";
}

/** Prefer a named output over the source ("a reel from a documentary",
 * "turn this interview into a tutorial"). Leave unclear briefs undecided
 * for planning, even though the renderer needs a fallback. */
export function suggestEditFormat(input: PolicyInferenceInput): EditFormat | undefined {
  const brief = (input.brief ?? "").toLowerCase();
  const name = (input.name ?? "").toLowerCase();
  const output = brief.split(/\binto\b/).at(-1)!.split(/\b(?:from|using|with)\b/)[0]!;
  const named = namedFormat(output) ?? namedFormat(brief) ?? namedFormat(name);
  if (named) return named;

  const text = `${brief} ${name}`;
  if (/\b(?:true story|oral history|history of|untold story|rise and fall)\b/.test(text) ||
      (/\b(?:narration|narrated|voice[ -]?over)\b/.test(text) && /\b(?:archiv(?:e|al)|old|historic(?:al)?|period|found) (?:footage|film|photos?|recordings?|gameplay|images?|clips?)\b/.test(text))) return "documentary";
  if (/\btravel\b/.test(text)) return "vlog_pov";
  if (input.stillRatio !== undefined && input.stillRatio >= 0.7) return "slideshow";
  if (input.screenUiRatio !== undefined && input.screenUiRatio >= 0.5) return "screen_demo";
  if (input.plan || (input.speechShare !== undefined && input.speechShare < 0.12 && input.hasSong)) return "montage_music";
  if ((input.targetS && input.targetS >= 180) || /\b(youtube|long[- ]?form|essay)\b/.test(text)) return "youtube_long";
  if ((input.targetS && input.targetS > 0 && input.targetS <= 95) || /\b(short|talking[- ]?head|hook)\b/.test(text)) return "short_talking";
  if (input.portrait && (input.totalSourceDurationS ?? 0) <= 240) return "short_talking";
  if (input.totalSourceDurationS && input.totalSourceDurationS >= 300) return "youtube_long";
}

export function inferEditPolicy(input: PolicyInferenceInput): EditPolicy {
  const format = suggestEditFormat(input) ?? "youtube_long";
  const policy = defaultPolicyFor(format);
  if (format === "vlog_pov" && input.hasSeparateBrollFolder) {
    policy.brollPolicy = "ai_sparse";
  }
  if (input.framingPunch !== undefined && input.framingPunch > 1.01 && format === "short_talking") {
    policy.punchIn.enabled = true;
    policy.punchIn.scale = input.framingPunch;
  }
  return policy;
}

/** Resolve an edit's effective policy: explicit `edit.policy` merged over its format defaults, else inferred from context. */
export function resolveEditPolicy(
  edit?: {
    policy?: EditPolicy | EditPolicyPatch;
    brief?: string;
    name?: string;
    targetS?: number;
    brollCollectionId?: string | null;
    plan?: boolean;
    song?: string | null;
    framing?: { punch?: number };
    sources?: unknown[];
  } | null,
  extra?: Partial<PolicyInferenceInput>,
): EditPolicy {
  const inferred = inferEditPolicy({
    brief: edit?.brief,
    name: edit?.name,
    targetS: edit?.targetS,
    sourceCount: edit?.sources?.length,
    hasSeparateBrollFolder: !!edit?.brollCollectionId,
    plan: edit?.plan,
    hasSong: !!edit?.song,
    framingPunch: edit?.framing?.punch,
    ...extra,
  });
  if (!edit?.policy) return inferred;
  const base = edit.policy.format ? defaultPolicyFor(edit.policy.format) : inferred;
  return mergeEditPolicy(base, edit.policy);
}
