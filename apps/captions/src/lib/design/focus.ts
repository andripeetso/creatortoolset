export type DesignFocus = { styles: number[]; slide?: number; frame?: number };

const GROUP = "(?:style|version)";
const SEP = "(?:\\s*[,:\\-/–—·|]\\s*|\\s+)";
const STYLE_SLIDE = new RegExp(`^${GROUP}\\s+(\\d+)(?:${SEP}slide\\s+(\\d+)|\\s*\\(\\s*slide\\s+(\\d+)\\s*\\))$`, "i");
const SLIDE_STYLE = new RegExp(`^slide\\s+(\\d+)(?:(?:\\s+(?:of|in)\\s+|${SEP})${GROUP}\\s+(\\d+)|\\s*\\(\\s*${GROUP}\\s+(\\d+)\\s*\\))$`, "i");
const STYLES_ONLY = /^(?:styles?|versions?)\s+\d+(?:\s*(?:,|&|and)\s*(?:(?:style|version)\s+)?\d+)*$/i;
const SLIDE_ONLY = /^slide\s+(\d+)$/i;
const STYLE_PREFIX = /^(?:style|version)\s+(\d+)\b/i;
const SLIDE_PART = /\bslide\s+(\d+)\b/i;

/** Replies often link a named style, version, or slide to the bare design path. */
export function styleLink(href: string, label: string): string {
  if (!/^\/design\/[\w-]+$/.test(href)) return href;
  const text = label.trim();
  const styledSlide = text.match(STYLE_SLIDE);
  if (styledSlide) return `${href}?styles=${styledSlide[1]}&slide=${styledSlide[2] ?? styledSlide[3]}`;
  const slideStyled = text.match(SLIDE_STYLE);
  if (slideStyled) return `${href}?styles=${slideStyled[2] ?? slideStyled[3]}&slide=${slideStyled[1]}`;
  if (STYLES_ONLY.test(text)) return href + "?styles=" + text.match(/\d+/g)!.join(",");
  const slideOnly = text.match(SLIDE_ONLY);
  if (slideOnly) return `${href}?slide=${slideOnly[1]}`;
  return href;
}

export function designFocus(search: string): DesignFocus | undefined {
  const params = new URLSearchParams(search);
  const frame = params.get("frame");
  if (frame && /^\d+$/.test(frame) && Number.isSafeInteger(Number(frame))) return { styles: [], frame: Number(frame) };
  const styles = params.get("styles");
  const slide = params.get("slide");
  if (styles !== null && !/^\d+(,\d+)*$/.test(styles)) return;
  if (slide !== null && !/^\d+$/.test(slide)) return;
  if (styles === null && slide === null) return;
  return { styles: styles ? styles.split(",").map(Number) : [], slide: slide === null ? undefined : Number(slide) };
}

/** Frames on different rows can be interleaved in the saved document. */
export function matchesFocus(name: string | undefined, focus: DesignFocus, frame?: number, section?: string): boolean {
  if (focus.frame !== undefined) return focus.frame === frame;
  if (!focus.styles.length && focus.slide === undefined) return false;
  const trimmed = name?.trim() ?? "";
  const styleMatch = trimmed.match(STYLE_PREFIX) ?? section?.trim().match(STYLE_PREFIX);
  if (focus.styles.length && (!styleMatch || !focus.styles.includes(Number(styleMatch[1])))) return false;
  if (focus.slide === undefined) return true;
  const slideMatch = trimmed.match(SLIDE_PART);
  return !!slideMatch && focus.slide === Number(slideMatch[1]);
}
