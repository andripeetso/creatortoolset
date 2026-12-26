/** One request speaks only text. Neighbouring words help a new take continue the same thought. */
export interface VoiceDirection {
  stability?: number;
  clone_strength?: number;
  previous_text?: string;
  next_text?: string;
}

export const MAX_VOICE_CHARS = 5000;
export const MAX_SCRIPT_CHARS = 100_000;
export const VOICE_LIMITS = { stability: [0, 1], clone_strength: [0, 1] } as const;

export function directionError(input: VoiceDirection): string | undefined {
  for (const key of ["stability", "clone_strength"] as const) {
    const n = input[key];
    const [min, max] = VOICE_LIMITS[key];
    if (n !== undefined && (!Number.isFinite(n) || n < min || n > max))
      return `Give ${key === "stability" ? key : "clone strength"} between ${min} and ${max}.`;
  }
  for (const key of ["previous_text", "next_text"] as const) {
    const value = input[key];
    if (value !== undefined && (typeof value !== "string" || value.length > MAX_VOICE_CHARS))
      return `Give ${key} as up to 5,000 characters of neighbouring speech.`;
  }
}

/** Prefer a paragraph, then a whole sentence, then a space. Never split a surrogate pair. */
function boundary(text: string, limit: number) {
  const window = text.slice(0, limit + 1);
  const paragraph = window.lastIndexOf("\n");
  if (paragraph > 0) return paragraph;
  let end = 0;
  for (const s of new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(window)) {
    if (s.index > 0) end = s.index;
  }
  if (end) return end;
  const space = window.search(/\s\S*$/u);
  if (space > 0) return space;
  const last = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text).containing(limit);
  // Even an unusually long run of combining marks must make progress.
  return last?.index || (/[\ud800-\udbff]/.test(text[limit - 1]!) ? limit - 1 : limit);
}

export type VoicePart = { text: string; previous_text?: string; next_text?: string };

/** Plan without billing or rewriting a word. Leave a little room for pronunciation changes in long scripts. */
export function voicePlan(script: string, audition = false): VoicePart[] {
  let rest = script.trim();
  const texts: string[] = [];
  // An audition becomes the opening take. Prefer a short paragraph or complete sentence over a mid-line cut.
  if (audition && rest.length > 350) {
    const first = rest.slice(0, 351);
    const paragraph = first.indexOf("\n");
    let end = paragraph;
    if (end < 1) {
      for (const part of new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(first)) {
        if (part.index > 0) end = part.index;
        if (end >= 180) break;
      }
    }
    if (end < 1) end = boundary(rest, 350);
    texts.push(rest.slice(0, end).trimEnd());
    rest = rest.slice(end).trimStart();
  }
  while (rest.length > MAX_VOICE_CHARS) {
    const end = boundary(rest, 4500);
    texts.push(rest.slice(0, end).trimEnd());
    rest = rest.slice(end).trimStart();
  }
  if (rest) texts.push(rest);
  return texts.map((text, i) => ({
    text,
    ...(i ? { previous_text: Array.from(texts[i - 1]!).slice(-300).join("") } : {}),
    ...(i + 1 < texts.length ? { next_text: Array.from(texts[i + 1]!).slice(0, 300).join("") } : {}),
  }));
}

/** Call out likely notes for review. A chapter title can be intentional speech. */
export function voiceWarnings(script: string): string[] {
  const warnings: string[] = [];
  if (/^\s*(?:#+\s|(?:chapter|section)\s+\d+\s*[:.\-]|front matter\b|(?:working title|script id|target language|estimated spoken runtime)\s*:)/im.test(script))
    warnings.push("Check headings and production notes. The voice reads everything in the script box.");
  if (/\[[^\]\n]+\]|<\/?(?:break|prosody|emphasis)\b/i.test(script))
    warnings.push("Check delivery notes and tags. They may be spoken aloud.");
  return warnings;
}

/** A preview only. Keep ambiguous lines and inline cues for the author to review. */
export function spokenCopy(script: string) {
  const removed: string[] = [];
  let front = false;
  const lines = script.trimStart().split(/\r?\n/).filter((line, i) => {
    const trimmed = line.trim();
    const heading = /^(?:#{1,6}\s*)?(?:section|chapter)\s+\d+\s*:/i.test(trimmed);
    if (i === 0 && /^(?:#{1,6}\s*)?front matter:?$/i.test(trimmed)) front = true;
    else if (!(front && /^(?:script id|working title|target language|estimated spoken runtime|target promo|original reference video)\s*:/i.test(trimmed))) {
      if (trimmed) front = false;
      if (!heading && !/^\[[^\]\n]+\]$/.test(trimmed)) return true;
    }
    removed.push(line);
    return false;
  });
  return { text: lines.join("\n").trim(), removed };
}
