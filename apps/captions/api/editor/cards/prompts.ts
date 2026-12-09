import vm from "node:vm";
import { isVertical, REEL_BAND } from "../../../contracts/design";
import { resolveEditPolicy, type EditPolicy } from "../../../contracts/editor-policy";
import { wordBudget, wordCount } from "../../../contracts/reading";
import { parseJsonObject } from "../../lib/instagram/vision";
import { KEEP_PRIVATE } from "../../lib/workshop/prompt";
import { CARD_TEXT_MAX, ERROR_MAX, MAX_CARD_SECONDS, MIN_CARD_SECONDS, MAX_CARDS, SCRIPT_MAX, type PlannedCard } from "./state";

/**
 * The questions the card step asks the person's AI (plan, make, look, and a fix when a script threw), and how each
 * answer is read. They are the task and the answer's shape: the look comes only from the person's own brief and
 * pictures, adapted to the edit's resolved `EditPolicy` rather than assuming short-form vertical Reels. Each is asked
 * to answer and nothing else: a call carries no tool, no folder beyond its own pictures and no web (step.ts, answer-only.test.ts).
 */

export const CARD_VISUAL_STYLES = [
  "meme_squiggle",
  "editorial_lower_third",
  "data_chart",
  "clean_kinetic",
  "visualizer",
] as const;

export type CardVisualStyle = (typeof CARD_VISUAL_STYLES)[number];

/** Format-appropriate visual style guidance (non-Reels-biased). */
const STYLE_GUIDE: Record<CardVisualStyle, string> = {
  meme_squiggle:
    "Style focus (meme_squiggle): snappy reaction graphics, hand-drawn squiggles, arrows, underlines, or punchy meme pop-ups; may be very brief (down to 0.2 s) and text-free when card.text is empty.",
  editorial_lower_third:
    "Style focus (editorial_lower_third): clean editorial lower-thirds, speaker titles, chapter bars, or subtle callouts framed cleanly near the lower or corner thirds without cluttering the subject.",
  data_chart:
    "Style focus (data_chart): crisp animated charts, bar/line metrics, step callouts, and diagram overlays with clean typography and legible labels.",
  clean_kinetic:
    "Style focus (clean_kinetic): clean kinetic typography and graphic title cards with purposeful motion timed to speech or music.",
  visualizer:
    "Style focus (visualizer): audio-reactive graphics and visualizers driven by card.audio ({ rms, bass, beats, fps }) and t; card.text may be empty for pure motion graphics.",
};

export function cardStyleFor(policy: EditPolicy, override?: CardVisualStyle): CardVisualStyle {
  if (override) return override;
  if (policy.graphicsStyle === "visualizer" || policy.format === "visualizer_graphic") return "visualizer";
  if (policy.graphicsStyle === "minimal_meme" || policy.format === "vlog_pov") return "meme_squiggle";
  if (policy.format === "screen_demo") return "data_chart";
  if (
    policy.graphicsStyle === "lower_thirds" ||
    policy.format === "youtube_long" ||
    policy.format === "documentary" ||
    policy.format === "podcast_interview"
  ) {
    return "editorial_lower_third";
  }
  return "clean_kinetic";
}

function resolvePromptPolicy(i: { policy?: EditPolicy; brief?: string; width?: number; height?: number }): EditPolicy {
  if (i.policy) return i.policy;
  const portrait = i.width && i.height ? i.height > i.width : undefined;
  return resolveEditPolicy({ brief: i.brief }, { ...(portrait !== undefined ? { portrait } : {}) });
}

const isReelSafeBand = (w: number, h: number, policy: EditPolicy) =>
  isVertical(w, h) && policy.format === "short_talking";

/** One line of the version, as spoken; `ok`: a card fits over it, for `seconds` (cardWindow; 0 when it does not). */
export interface PlanLine {
  n: number;
  text: string;
  ok: boolean;
  seconds: number;
  /** the line's whole shot, in seconds: room for a card a note asks to cover the whole line */
  whole: number;
}

const PLAN = (policy: EditPolicy, style: CardVisualStyle) => {
  const kind = policy.format === "short_talking" ? "a short video" : `a ${policy.format.replace(/_/g, " ")} video`;
  return `You pick the moments of ${kind} that get an animated graphic or card: words or visual emphasis on screen while the speaker's voice or audio goes on. You are given the video's lines as spoken, in order, and the look the author wants, in the author's own words.
${STYLE_GUIDE[style]}

Pick the lines marked * where on-screen graphics or words help a viewer most: as many as the video needs, up to the ${MAX_CARDS} one version can carry, and none is fine. For each, write the card's words: no more words than its line allows (a viewer reads them while the card holds), at most ${CARD_TEXT_MAX} characters, the speaker's own point in the speaker's own words. ${KEEP_PRIVATE}

Answer with JSON only, in this shape:
{"cards":[{"line":2,"text":"the card's words"}]}`;
};

/** Added when the person sent notes on the edit: they come first, and may ask for a line covered whole (cardWindow `whole`). */
const NOTES = `The person's notes on the versions so far come before everything above. When a note asks for a line covered whole (for example the last line, where they read from a phone), give that line a card with "whole":true, whether or not it is marked *: it fills the frame for the whole line, in no more words than the whole line allows. Only a note asks for that, as in {"line":5,"text":"the card's words","whole":true}.`;

const look = (brief: string) => `The look, in the author's own words:\n${brief.trim() || "(none)"}`;

/** `packText`: the installed packs' instructions for editor.cards (api/lib/packs.ts), added after the app's own text, as the script step adds its own. */
/** `notes`: the person's notes on the edit's versions (plan.ts notesPrompt), when there are any. */
export function planPrompt(i: {
  lines: PlanLine[];
  brief: string;
  packText?: string;
  notes?: string;
  policy?: EditPolicy;
  cardStyle?: CardVisualStyle;
  width?: number;
  height?: number;
}): { system: string; user: string } {
  const policy = resolvePromptPolicy(i);
  const style = cardStyleFor(policy, i.cardStyle);
  const lines = i.lines.map((l) => `${l.n}${l.ok ? `* (${wordBudget(Math.min(MAX_CARD_SECONDS, l.seconds))} words at most)` : ""}${i.notes && l.whole ? ` [whole line: ${wordBudget(Math.min(MAX_CARD_SECONDS, l.whole))} words at most]` : ""} ${l.text}`).join("\n");
  const base = PLAN(policy, style);
  const system = i.notes ? `${base}\n\n${NOTES}` : base;
  return {
    system: i.packText ? `${system}\n\n${i.packText}` : system,
    user: `${look(i.brief)}${i.notes ? `\n\n${i.notes}` : ""}\n\nThe lines (a line marked * can carry a card, in the words it allows):\n${lines}`,
  };
}

/** The plan's cards, checked: a line that can carry one, in no more words than its seconds can be read in, each line once, words cut to the cap, at most MAX_CARDS. */
export function parsePlan(text: string, lines: PlanLine[]): { line: number; text: string; whole?: true }[] {
  let o: Record<string, unknown> = {};
  try {
    o = parseJsonObject(text);
  } catch {
    /* no JSON in it: the same as no list */
  }
  if (!Array.isArray(o.cards)) throw new Error("the AI's answer was not a list of cards");
  const out: { line: number; text: string; whole?: true }[] = [];
  for (const c of o.cards as { line?: unknown; text?: unknown; whole?: unknown }[]) {
    const line = Number(c?.line);
    const whole = c?.whole === true;
    const said = typeof c?.text === "string" ? c.text.replace(/\s+/g, " ").trim() : "";
    const words = said.slice(0, CARD_TEXT_MAX).trim();
    const l = lines.find((x) => x.n === line && (whole ? x.whole > 0 : x.ok));
    if (!words || !l || wordCount(said) > wordBudget(Math.min(MAX_CARD_SECONDS, whole ? l.whole : l.seconds)) || out.some((x) => x.line === line)) continue;
    if (out.push({ line, text: words, ...(whole ? { whole: true as const } : {}) }) === MAX_CARDS) break;
  }
  return out;
}

/** Only on vertical short-form Reels (`short_talking`), keep words clear of Reels UI buttons and caption. */
const band = (w: number, h: number, policy: EditPolicy) =>
  isReelSafeBand(w, h, policy)
    ? ` Words stay between y ${Math.round(h * REEL_BAND.top)} and ${Math.round(h * (1 - REEL_BAND.bottom))} and left of x ${Math.round(w * (1 - REEL_BAND.right))}; the rest is under the reel's buttons and caption.`
    : "";

/** What a card's script is and what it has: the drawing page of the Mac/server renderer, said once for the make, the fix and the look call. */
const stage = (w: number, h: number, policy: EditPolicy, style: CardVisualStyle, hasOverlay = false, hasCutaway = true) => {
  const reel = isReelSafeBand(w, h, policy);
  const surface = !hasOverlay
    ? `The stage is ${w} by ${h} CSS pixels, black, with white text until the script says otherwise; what the script leaves unpainted is black in the video.`
    : hasCutaway
      ? `The stage is ${w} by ${h} CSS pixels, with white text until the script says otherwise. For cutaway cards, #stage starts black and unpainted pixels are black in the video. For cards with mode: "overlay" (card.mode === "overlay"), #stage starts transparent — leave unpainted pixels transparent so the speaker/footage underneath shows through (do not paint a solid full-frame background unless the style asks for a card/pill behind the text).`
      : `The stage is ${w} by ${h} CSS pixels and starts transparent, with white text until the script says otherwise. For cards with mode: "overlay" (card.mode === "overlay"), #stage starts transparent — leave unpainted pixels transparent so the speaker/footage underneath shows through (do not paint a solid full-frame background unless the style asks for a card/pill behind the text).`;
  const shape = hasOverlay
    ? `{"id":"c1","text":"the words on the card (may be empty for pure graphics)","line":"what the speaker says under it","seconds":2.4,"width":${w},"height":${h},"fps":30,"words":[{"w":"word","at":0.12,"end":0.42}],"audio":{"rms":[0.2],"bass":[0.3],"beats":[0.8],"fps":30},"mode":"overlay","note":"optional direction"}`
    : `{"id":"c1","text":"the words on the card (may be empty for pure graphics)","line":"what the speaker says under it","seconds":2.4,"width":${w},"height":${h},"fps":30,"words":[{"w":"word","at":0.12,"end":0.42}],"audio":{"rms":[0.2],"bass":[0.3],"beats":[0.8],"fps":30}}`;
  const readability = reel ? "long enough to read on a phone" : "clearly legible at target resolution";
  const timing = !hasOverlay
    ? `A card fills the frame for that long and is cut in and out with the video: it arrives fast, holds ${readability}, and is never empty at its first, middle or last frame.`
    : hasCutaway
      ? `Cutaway cards fill the frame and are never empty at their first, middle or last frame. Overlay cards may fade or ease in/out cleanly from 0 opacity, as long as the main hold around the middle frame is clearly visible and readable (never leave all frames blank).`
      : `Each overlay card may fade or ease in/out cleanly from 0 opacity, as long as the main hold around the middle frame is clearly visible and readable (never leave all frames blank).`;
  return `The script runs alone in an empty web page. It must define one function, kitFrame(t, card), which paints the whole frame for time t (seconds from the card's start) into the element with the id "stage", a <div> (not a canvas: a canvas the script wants, it makes inside the stage). A picture of the stage is taken right after each call returns, so nothing may wait: no timers, no CSS transitions or animations, nothing still loading. Work every position, size and opacity out from t.

${surface}${band(w, h, policy)} ${STYLE_GUIDE[style]} The script has the DOM, CSS, SVG, a 2D canvas and the system's fonts. Pictures only as data: addresses written into the script. Nothing can be loaded by address, and there is no WebGL, WebAssembly or audio playback (when card.audio is provided, use its precomputed 0..1 rms, bass, and beats arrays indexed by Math.round(t * card.audio.fps) for audio-reactive graphics and beat pulses). Keep per-frame drawing lightweight so all frames finish within the scaled draw limit (20 s minimum, up to 3–5 min for long scenes).

card is ${shape} (words lists spoken words during this card with at/end in seconds from card start, when available; audio holds per-frame rms/bass/beats when active audio is present); how long each card shows is in card.seconds and the list of cards, by its id. To mark exact visual impact moments for sound effects, scripts may call optional \`card.cue?.(atSeconds, kind, label)\` using optional chaining \`?.\` so older runners never throw (for example \`card.cue?.(0.45, "pop", "badge lands")\`; kinds include \`"pop"\`, \`"whoosh"\`, \`"tear"\`, \`"impact"\`, \`"chime"\`, \`"click"\`, \`"swipe"\`, \`"riser"\`, \`"glitch"\`). ${timing} The script is at most ${SCRIPT_MAX} characters.`;
};

const modesOf = (cards: PlannedCard[]) => {
  const hasOverlay = cards.some((c) => c.mode === "overlay");
  const hasCutaway = !hasOverlay || cards.some((c) => c.mode !== "overlay");
  return { hasOverlay, hasCutaway };
};

const MAKE = (policy: EditPolicy) =>
  `You write the drawing code for the animated graphics and cards of one ${policy.format === "short_talking" ? "short video" : `${policy.format.replace(/_/g, " ")} video`}: one script that draws every card, in the look the author describes and shows.`;
const CODE_ONLY = `Answer with the script only: plain JavaScript, no Markdown and no explanation.`;

export interface FrameInput {
  brief: string;
  width: number;
  height: number;
  fps: number;
  cards: PlannedCard[];
  policy?: EditPolicy;
  cardStyle?: CardVisualStyle;
}

const frame = (i: FrameInput) => {
  const { hasOverlay, hasCutaway } = modesOf(i.cards);
  const mixed = hasOverlay && hasCutaway;
  return `The frame: ${i.width} by ${i.height} pixels, ${i.fps} frames a second.\n\nThe cards:\n${i.cards
    .map((c) => {
      const tag = c.mode === "overlay" ? " [overlay]" : mixed ? " [cutaway]" : "";
      const dir = c.note ? ` (direction: ${c.note})` : "";
      const over = c.line === undefined ? "" : ` over the line ${JSON.stringify(c.line)}`;
      return `${c.id} (${Math.min(MAX_CARD_SECONDS, Math.max(MIN_CARD_SECONDS, c.seconds)).toFixed(1)} s)${tag}: ${JSON.stringify(c.text)}${over}${dir}`;
    })
    .join("\n")}`;
};

/** `made` and `inspirations`: how many of each the call carries as pictures, the made ones first. */
export function makePrompt(i: FrameInput & { made: number; inspirations: number }): { system: string; user: string } {
  const policy = resolvePromptPolicy(i);
  const style = cardStyleFor(policy, i.cardStyle);
  const range = (from: number, n: number) => (n === 1 ? `Picture ${from}` : `Pictures ${from} to ${from + n - 1}`);
  const pictures = [
    i.made ? `${range(1, i.made)}: stills of cards the author liked in earlier videos.` : "",
    i.inspirations ? `${range(i.made + 1, i.inspirations)}: inspirations the author collected.` : "",
  ].filter(Boolean);
  const shown = pictures.length ? `\n\n${pictures.join(" ")} They show the look, not the words.` : "";
  const { hasOverlay, hasCutaway } = modesOf(i.cards);
  return {
    system: `${MAKE(policy)}\n\n${stage(i.width, i.height, policy, style, hasOverlay, hasCutaway)}\n\n${CODE_ONLY}`,
    user: `${look(i.brief)}${shown}\n\n${frame(i)}`,
  };
}

const FIX = (policy: EditPolicy) =>
  `You fix the drawing code for the animated graphics and cards of one ${policy.format === "short_talking" ? "short video" : `${policy.format.replace(/_/g, " ")} video`}. The script threw an error while drawing, and a card it throws on is not drawn. You are given the script and the error message about it: change what makes it throw, and keep its look. If a card timed out, simplify its per-frame drawing so it finishes faster.`;

/** The fix of a script that threw while drawing, in words alone: the make call's stage and frame, the script, and the error up to ERROR_MAX. */
export function fixPrompt(i: FrameInput & { script: string; error: string }): { system: string; user: string } {
  const policy = resolvePromptPolicy(i);
  const style = cardStyleFor(policy, i.cardStyle);
  const { hasOverlay, hasCutaway } = modesOf(i.cards);
  return {
    system: `${FIX(policy)}\n\n${stage(i.width, i.height, policy, style, hasOverlay, hasCutaway)}\n\n${CODE_ONLY}`,
    user: `${look(i.brief)}\n\n${frame(i)}\n\nThe script:\n${i.script}\n\nWhat the Mac said:\n${i.error.slice(0, ERROR_MAX)}`,
  };
}

const KIT_FRAME_DEF = /(?:function\s+kitFrame\b|(?:const|let|var)\s+kitFrame\b|(?:window|globalThis|self)\.kitFrame\s*=|\bkitFrame\s*=)/;

/** The script out of an answer: a code fence around it is dropped. Throws when it is no card script, has a JS syntax error, or is over the cap. */
export function parseScript(text: string): string {
  const script = text.trim().replace(/^```[a-z]*\s*\n/i, "").replace(/\n```$/, "").trim();
  if (!KIT_FRAME_DEF.test(script)) throw new Error("the AI's answer was not a card script");
  if (script.length > SCRIPT_MAX) throw new Error(`the AI's card script is over ${SCRIPT_MAX.toLocaleString("en-US")} characters`);
  try {
    // compile-only syntax check (never executes the script on the server)
    new vm.Script(script, { filename: "card.js" });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const lineMatch = err instanceof Error && err.stack ? /card\.js:(\d+)/.exec(err.stack) : null;
    throw new Error(`Invalid card script syntax${lineMatch ? ` (line ${lineMatch[1]})` : ""}: ${msg}`);
  }
  return script;
}

const LOOK = (reel: boolean, policy: EditPolicy) => {
  const kind = policy.format === "short_talking" ? "short video" : `${policy.format.replace(/_/g, " ")} video`;
  const legibility = reel ? "words too small to read on a phone, words under the reel's buttons, " : "text or graphics too small to read cleanly, ";
  return `You check the animated graphics and cards of one ${kind}. You are given the script that drew them, one sheet with three stills of every card (its first, middle and last frame) and pictures of the look the author wants.

Look for what a viewer would see as broken: words or graphics cut off or outside the frame, ${legibility}an empty frame, text over text, a look far from the author's words and pictures. Taste alone is no reason to change a card.

If the cards are fine, answer with the two letters OK and nothing else. If not, answer with the whole corrected script only: plain JavaScript, no Markdown and no explanation.`;
};

/** `columns`: the sheet has one card in each column (first, middle and last frame from the top); else one card in each row. `pictures`: how many of the author's follow the sheet. */
export function lookPrompt(i: FrameInput & { script: string; columns: boolean; pictures: number }): { system: string; user: string } {
  const policy = resolvePromptPolicy(i);
  const style = cardStyleFor(policy, i.cardStyle);
  const reel = isReelSafeBand(i.width, i.height, policy);
  const { hasOverlay, hasCutaway } = modesOf(i.cards);
  const sheet = `The first picture is the sheet: one card in each ${i.columns ? "column, in the cards' order from the left, its first, middle and last frame from the top" : "row, in the cards' order from the top, its first, middle and last frame from the left"}.${hasOverlay ? " Transparent areas of overlay cards appear black on this JPEG sheet." : ""}`;
  const theirs = i.pictures ? ` The ${i.pictures === 1 ? "other picture is" : `other ${i.pictures} are`} the author's: the look.` : "";
  return {
    system: `${LOOK(reel, policy)}\n\n${stage(i.width, i.height, policy, style, hasOverlay, hasCutaway)}`,
    user: `${look(i.brief)}\n\n${sheet}${theirs}\n\n${frame(i)}\n\nThe script:\n${i.script}`,
  };
}

/** Null: the cards are fine. Else the corrected script. An answer that is neither counts as fine. */
export function parseLook(text: string): string | null {
  if (!/\bkitFrame\b/.test(text)) return null;
  return parseScript(text);
}

