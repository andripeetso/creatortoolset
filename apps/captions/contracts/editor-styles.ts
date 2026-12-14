import type { EditStepChoice } from "./editor-steps";

/**
 * Editing styles: a named, saved set of New edit's choices plus a short note in the person's own words. One is made
 * on the AI Editor's Editing styles tab or saved from an edit, and picked on New edit. An edit keeps its own copy of
 * what it was made with (Edit.style), so a later change to the style never changes an edit.
 *
 * Routes (api/editor/routes.ts, inside /api/editor):
 *   GET    /api/editor/styles          → EditingStylesView
 *   POST   /api/editor/styles          EditingStyleInput, or { fromEdit: <edit id>, name } → EditingStyle
 *   PUT    /api/editor/styles/:id      EditingStyleInput (the fields sent change), or `addNotes`: a line added under its notes → EditingStyle
 *   DELETE /api/editor/styles/:id      → { ok: true }
 *   GET    /api/editor/styles/:id/finished            → FinishedEdit[] (newest first)
 *   DELETE /api/editor/styles/:id/finished/:editId    → { ok: true }; that edit is never kept for the style again
 *   DELETE /api/editor/styles/:id/learned/:editId     → { ok: true }; what that approved edit taught the style goes
 * A `playbook` sent with POST or PUT is marked by the route: an AI's tool or key writes `by: "ai"`, the person's own screen
 * `by: "person"`, and an AI can't replace or take off one that is the person's. null takes it off.
 *   POST   /api/editor/styles/asked    New edit's "How do you like to work?" was answered: it is not shown again → { ok: true }
 * POST /api/editor and PATCH /api/editor/:id take `style`: a style's id, or null for none.
 * A POST /api/editor/styles with `first: true` (that screen's button) also makes the style the one New edit opens on.
 * A style made in a workspace is listed in that workspace only (`projectId`); one from before has none and is listed in all.
 *   PUT    /api/editor/styles/default     { id } or { id: null } → { ok: true }: the style New edit opens on in this workspace
 *
 * Proposals: the AI reads a reference and proposes a style (StyleProposal). A proposal is never a style and nothing
 * uses it until the person presses Keep on its sheet; the assistant cannot keep one.
 *   POST   /api/editor/styles/propose     { clip } (a library video's version id; 202 with `waiting` while a computer makes
 *                                         its stills: ask again), multipart `file` once or more (stills), { finished: true }
 *                                         (the person's own finished edits), or { chat: n } (the newest n pictures sent in the
 *                                         assistant's chat, its own call) → StyleProposal
 *   GET    /api/editor/styles/proposals/:id/stills/:n   one of the stills it read (JPEG)
 *   POST   /api/editor/styles/proposals/:id/keep        EditingStyleInput and `animationBrief` (a string makes an animation
 *                                                       style of the stills with it; null or absent: none) → EditingStyle
 *   DELETE /api/editor/styles/proposals/:id             → { ok: true }
 */

/** How many editing styles one account keeps. */
export const MAX_EDITING_STYLES = 40;
export const STYLE_NAME_MAX = 60;
/** The notes are the only part of a style an AI reads (the script step), so this is the most a style adds to a prompt. */
export const STYLE_NOTES_MAX = 2000;

/** How pauses are cut: `tight` is the editor's own cut, `natural` leaves short pauses in and more air around a line. */
export const PACES = ["tight", "natural"] as const;
export type Pace = (typeof PACES)[number];
export const PACE_NAME: Record<Pace, string> = { tight: "Tight", natural: "Natural" };

/** The punch-in on every other shot: the scale it is zoomed to. */
export const PUNCHES = [
  { value: 1, name: "None" },
  { value: 1.15, name: "Light" },
  { value: 1.3, name: "Strong" },
] as const;

/**
 * The working sizes a style can name: the frame the cut's sources are fitted into. None named (null / "footage") =
 * match the primary source footage's own size. Supports landscape (16:9), vertical (9:16), square (1:1), and 4:5 portrait.
 */
export const WORKING_SIZES = [
  { w: 1080, h: 1920, name: "1080×1920 (9:16 HD)" },
  { w: 2160, h: 3840, name: "2160×3840 (9:16 4K)" },
  { w: 1920, h: 1080, name: "1920×1080 (16:9 HD)" },
  { w: 3840, h: 2160, name: "3840×2160 (16:9 4K)" },
  { w: 1080, h: 1080, name: "1080×1080 (1:1 square)" },
  { w: 1080, h: 1350, name: "1080×1350 (4:5 portrait)" },
] as const;

export const WORKING_SIZE_KEYS = [
  "footage",
  "1080x1920",
  "2160x3840",
  "1920x1080",
  "3840x2160",
  "1080x1080",
  "1080x1350",
] as const;
export type WorkingSizeKey = (typeof WORKING_SIZE_KEYS)[number];
export const DEFAULT_WORKING_SIZE_KEY: WorkingSizeKey = "footage";

export interface WorkingSize {
  w: number;
  h: number;
}

/** Matches a WorkingSize object or "WxH" / "footage" key against WORKING_SIZES. Returns null for "footage"/null, undefined if invalid. */
export function matchWorkingSize(raw: unknown): WorkingSize | null | undefined {
  if (raw === null || raw === "footage") return null;
  if (typeof raw === "string") {
    const m = /^(\d+)x(\d+)$/i.exec(raw.trim());
    if (!m) return undefined;
    const w = Number(m[1]);
    const h = Number(m[2]);
    const hit = WORKING_SIZES.find((s) => s.w === w && s.h === h);
    return hit ? { w: hit.w, h: hit.h } : undefined;
  }
  if (raw && typeof raw === "object") {
    const z = raw as { w?: unknown; h?: unknown };
    const hit = WORKING_SIZES.find((s) => s.w === z.w && s.h === z.h);
    return hit ? { w: hit.w, h: hit.h } : undefined;
  }
  return undefined;
}

export interface EditingStyle {
  id: string;
  name: string;
  /** how it should be cut, in the person's own words */
  notes: string;
  /** 1-20 */
  versions: number;
  /** target length in seconds, 0 = none */
  targetS: number;
  pace: Pace;
  /** one of PUNCHES' values */
  punch: number;
  /** a grade item's id (EditorDefaults.items.grade); null = the account's default when the edit is made */
  grade: string | null;
  /** a Media Library folder to take B-roll from, or none */
  brollCollectionId: string | null;
  /** the post-processing steps and their values, as an edit keeps them; null = the ones Settings → AI Editor has in use when the edit is made */
  steps: EditStepChoice[] | null;
  /** an animation style of theirs: an edit made with this style gets cards in it; absent or null = no cards */
  animation?: string | null;
  /** one of the person's own skills (contracts/skills.ts), by id, for the script step; absent or null = none */
  skill?: string | null;
  /** the working size, one of WORKING_SIZES; absent or null = the footage's own */
  size?: WorkingSize | null;
  /** edit in passes: the first cut, then the B-roll, then the cards, each waits in Review for Carry on (POST /api/editor/:id/pass) */
  passes?: boolean;
  /** what this kind of edit is, researched by the AI before the first edit in the style; marked as researched, the person's to edit or delete */
  playbook?: StylePlaybook | null;
  /** the workspace it was made in: listed there only. Absent (a style from before workspaces kept styles apart): listed in every one */
  projectId?: string;
  /** what finished edits in the style taught, newest first, at most LEARNED_MAX */
  learned?: StyleLearned[];
  /** edits whose learned entry the person removed: approving one of them again teaches the style nothing */
  unlearned?: string[];
  createdAt: number;
  updatedAt: number;
}

/** What a style is made or changed with: any of its own fields. */
export type EditingStyleInput = Partial<Omit<EditingStyle, "id" | "createdAt" | "updatedAt">>;

export interface EditingStylesView {
  styles: EditingStyle[];
  /** the style the last new edit was made with, if it is still there */
  last: string | null;
  /** New edit's "How do you like to work?" was answered (or put off with Not now) */
  asked?: true;
  /** the style New edit opens on in this workspace, set by the person (else `last`) */
  default?: string | null;
  /** what the AI proposed and the person has neither kept nor dismissed, newest first */
  proposals?: StyleProposal[];
}

/** Proposals one account keeps; the oldest goes when one more arrives. */
export const MAX_PROPOSALS = 6;
/** Stills a proposal reads of a reference video, and the most it reads of pictures sent. */
export const PROPOSAL_STILLS = 6;
/** What the AI read for a proposal: a reference video, stills, or the person's own finished edits. */
export type ProposalSource = "video" | "pictures" | "finished";
export interface StyleProposal {
  id: string;
  from: ProposalSource;
  /** what was read, for the card: the video's title, "3 pictures", "5 finished edits" */
  fromLabel: string;
  /** what the AI saw, a few plain sentences */
  seen: string;
  /** the settings it would use; the notes are its words until the person keeps them */
  style: Pick<EditingStyle, "name" | "notes" | "pace" | "punch" | "versions" | "targetS"> & { size?: WorkingSize | null };
  /** the look of the cards it read in the stills: a brief, and how many stills it keeps (GET …/stills/:n). Absent: no pictures read */
  animation?: { brief: string; stills: number };
  /** the workspace it was made in; listed there only */
  projectId?: string;
  at: number;
}

/** The copy an edit keeps of the style it was made with: what later steps read (the notes: the script; the pace: the cut). */
export interface EditStyleCopy {
  id: string;
  name: string;
  notes: string;
  pace: Pace;
  /** the animation style the edit's cards are made in (its id); absent = no cards */
  animation?: string;
  /** the skill the style named, by id: its text is read when the script step runs; absent = none */
  skill?: string;
  /** edit in passes (api/editor/passes.ts); absent = the whole chain at once */
  passes?: true;
}

/**
 * Animation styles: a collection the AI makes an edit's cards from. A short brief in the person's own words,
 * inspirations they dropped in, and stills of cards they liked. It holds no rules, no tokens and no drawing code.
 *
 * Routes (api/editor/animation-styles.ts, inside /api/editor):
 *   GET    /api/editor/animation-styles                     → AnimationStylesView
 *   POST   /api/editor/animation-styles                     { name, brief? } → AnimationStyle
 *   PUT    /api/editor/animation-styles/:id                 { name?, brief? }, or `addBrief`: a line added under its brief → AnimationStyle
 *   DELETE /api/editor/animation-styles/:id                 → { ok: true }
 *   POST   /api/editor/animation-styles/:id/pictures        multipart, `file` once or more → AnimationStyle (each one an inspiration; a carousel style's with `made`: 1, made & liked)
 *   POST   /api/editor/animation-styles/:id/pictures/chat   { newest: n } → { style, added }: the assistant's own call, from a reply it is
 *                                                           writing. The newest n pictures the person sent in that chat become inspirations
 * A brief saved from a reply the assistant is writing is kept only when the person typed it in that chat (api/editor/own-words.ts).
 *   POST   /api/editor/animation-styles/:id/pictures/video  { clip, count? } → { style, added } (202 with `waiting` while a computer makes
 *                                                           the stills: ask again): stills spread over a library video become inspirations
 *   POST   /api/editor/animation-styles/:id/restore         { at } → AnimationStyle: an earlier brief (AnimationStyle.earlier) is the brief again
 *   GET    /api/editor/animation-styles/:id/pictures/:pid   the picture (JPEG)
 *   GET    /api/editor/animation-styles/:id/preview         best looping clip (MP4/WebM) or still preview for the style
 *   DELETE /api/editor/animation-styles/:id/pictures/:pid   → AnimationStyle
 */

/**
 * Carousel styles: the same kind of collection, for the Designer's slides, kept in a list of their own (an animation
 * style is how a video's cards look; a carousel is made and read differently). The same routes at /api/designs/styles,
 * and the Designer's AI designs in one (api/designs.ts). Its brief is read whole by the Designer's AI, so it may run
 * to a pasted guide.
 */
export const MAX_CAROUSEL_STYLES = 20;
export const CAROUSEL_BRIEF_MAX = 6000;

/** How many animation styles one account keeps. */
export const MAX_ANIMATION_STYLES = 20;
/** The brief is the only text of a style an AI reads (the card step), so this is the most a style adds to a prompt. */
export const ANIMATION_BRIEF_MAX = 600;
/** Stills of cards the person liked: the oldest goes when one more arrives. */
export const MAX_MADE = 12;
/** Pictures the person dropped in: one more than this is refused. */
export const MAX_INSPIRATIONS = 12;
/** A picture is kept as a JPEG no longer than this on its long side, and no bigger than this. */
export const PICTURE_MAX_SIDE = 1024;
export const PICTURE_MAX_BYTES = 300_000;

export interface StylePicture {
  id: string;
  /** `made`: a still of a card this account's Mac drew and the person liked, or of a carousel style's, a Designer frame they liked. `inspiration`: a picture they added. */
  kind: "made" | "inspiration";
  at: number;
  /** the picture of an assistant chat it was added from: that one is never added to the style twice */
  chat?: string;
  /** the moment of a reference video it was taken from, "<library version id>@<ms>": that one is never added twice */
  video?: string;
}

/** Visual preview resolved for an animation style from its saved sample clip, rendered animations/cards, or filed Review videos. */
export interface StylePreview {
  /** `"clip"` when a looping video (MP4/WebM) is available; `"image"` when only a still image is available. */
  kind: "clip" | "image";
  /** True when the clip is a transparent WebM overlay (rendered over a checkerboard backdrop). */
  alpha?: boolean;
  /** Cache-busting revision (file mtime in ms). */
  rev: number;
}

/** Earlier briefs a style keeps, newest first: each change of the brief keeps the one before, so it can be put back. */
export const MAX_EARLIER_BRIEFS = 10;
/** Stills a reference video gives a style when the request names no number. */
export const VIDEO_STILLS = 6;

export interface AnimationStyle {
  id: string;
  name: string;
  /** the look, in the person's own words */
  brief: string;
  /** its briefs before this one, newest first (MAX_EARLIER_BRIEFS), each as the person wrote it and when it was replaced */
  earlier?: { brief: string; at: number }[];
  pictures: StylePicture[];
  /** Looping clip or still preview discovered on read (not persisted in JSON). */
  preview?: StylePreview;
  /** where it was installed from; absent for a style the person made. Only a style without it makes cards. */
  from?: string;
  /** a carousel style's workspace (the brand it was made in); absent on an animation style and one from before workspaces */
  projectId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface AnimationStylesView {
  styles: AnimationStyle[];
}

/**
 * What an editing style learns from: the edits made with it that their maker finished (approved its Review video, or
 * sent it to Finals), each kept as it was then (api/editor/finished.ts). Every word in one is the person's own: the
 * brief they typed and what is spoken in the footage. Nothing here is written, summed up or changed by an AI.
 * The next edit in the style shows its script step the FINISHED_EXAMPLES closest ones. All of it is fixed in size:
 */
/** Finished edits one style keeps, newest first; the oldest goes when one more arrives. */
export const FINISHED_MAX = 20;
/** Finished edits the script step of an edit in the style is shown. */
export const FINISHED_EXAMPLES = 2;
/** Characters one of them takes in that prompt, its labels included. */
export const FINISHED_EXAMPLE_MAX = 1200;
export const FINISHED_BRIEF_MAX = 600;
export const FINISHED_SAID_MAX = 900;
/** Lines planned and taken out that one keeps, and the characters of each. */
export const FINISHED_CUT_LINES = 5;
export const FINISHED_CUT_MAX = 160;

export interface FinishedEdit {
  editId: string;
  /** the version that was finished: "v1".."v5" */
  variant: string;
  /** the edit's name, for the style's list; never part of a prompt. Empty when an AI's tool named the edit */
  name: string;
  at: number;
  /** what the person said the video was, as they typed it; empty when the brief came through an AI's tool */
  brief: string;
  /** the length asked for in seconds, 0 = none */
  targetS: number;
  /** how long the cut came out */
  seconds: number;
  /** the words spoken in the final takes, one line of the cut on each line, in order */
  said: string;
  /** the spoken words of lines the script step planned for this version and the person took out */
  cut: string[];
  /** the workspace the edit was made in (its own `projectId`): only an edit of the same workspace reads it. One kept
   *  before examples had this, or of an edit with none, is read as its edit's, else the maker's first brand's (finished.ts) */
  workspaceId?: string;
}

// ── a style that learns (tasks/flywheel/PLAN.md stage 5) ───────────────────────────────────────────────────────────

/** Characters of a researched playbook. */
export const PLAYBOOK_MAX = 6000;
/** Finished edits a style keeps what they taught from. */
export const LEARNED_MAX = 12;
/** Characters of the person's own lines from finished edits that one prompt gets (newest first, the edit's own workspace only). */
export const LEARNED_PROMPT_MAX = 2000;

/**
 * What a kind of edit is, written by the AI from research (the web, example videos) the first time the style is used:
 * its structure, its pace in numbers, its effects in the renderer's own names, what makes it fail, and where that came
 * from. Shown as "Researched"; once the person edits it, it is theirs (`by: "person"`). Kept apart from `notes`, which
 * stay the person's own words.
 */
export interface StylePlaybook {
  text: string;
  sources: { title: string; url: string }[];
  at: number;
  by: "ai" | "person";
}

/**
 * What one finished edit in the style taught, kept when its maker approved it: their feedback on its versions word for
 * word (EditFeedback.text), numbers measured by code from the approved cut, and how many rounds it took. Read as
 * examples of their taste, never as rules; a planner reads only the entries from the edit's own workspace.
 */
export interface StyleLearned {
  editId: string;
  workspaceId: string;
  at: number;
  /** versions made after the first before the approval */
  rounds: number;
  notes: string[];
  cut: { seconds: number; shots: number; avgShotS: number; fxPerShot: number; sourcesUsed: number };
}

const many = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** One approved cut's numbers, as the style's page shows them and a prompt reads them: "25 s, 38 shots, 0.66 s a shot, 9 sources". */
export const cutLine = (c: StyleLearned["cut"]): string =>
  [`${c.seconds} s`, many(c.shots, "shot"), `${c.avgShotS} s a shot`, c.fxPerShot > 0 && `${c.fxPerShot} effects a shot`, many(c.sourcesUsed, "source")].filter(Boolean).join(", ");
