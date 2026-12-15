import { splitSlideAreas, type SlideRole } from "./carousel-visualize";
import { parseInlineMarkdown, type InlinePart } from "./inline-markdown";
import { splitPictures } from "./workshop-markdown";

export const arrangements = ["poster", "center", "split", "steps"] as const;
export type Arrangement = (typeof arrangements)[number];
export type LayoutHint = { layout: Arrangement; phrase: string };

/** A suggestion can point into the author's words, never supply replacement copy. */
export function layoutHints(result: unknown, texts: string[]): LayoutHint[] {
  if (!Array.isArray(result) || result.length !== texts.length) throw new Error("Missing slide layouts");
  return texts.map((text, i) => {
    const row = result[i];
    if (!Array.isArray(row) || !arrangements.includes(row[0])) throw new Error("Unknown slide layout");
    const phrase = typeof row[1] === "string" ? row[1].trim() : "";
    return { layout: row[0], phrase: text.includes(phrase) ? phrase : "" };
  });
}

interface Paragraph {
  kind: "text";
  parts: InlinePart[];
  text: string;
}
type Area = Paragraph | { kind: "picture"; id: string; alt: string };

/** A question at the end of a single paragraph often carries the slide. Keep
 * explicit paragraph breaks and never split inside a markdown mark. */
function paragraphs(source: string): Paragraph[] {
  const lines = source.trim().split(/\r?\n/);
  const areas = lines.length >= 3 && lines.every((s) => s.trim() && s.length < 46)
    ? lines.map((s) => s.trim())
    : splitSlideAreas(source);
  if (areas.length === 1 && !/[*_\[\]]/.test(source)) {
    const question = /^(.+[.!?])\s+([^.!?]+[?])$/u.exec(areas[0]!);
    if (question) areas.splice(0, 1, question[1]!, question[2]!);
  }
  return areas.map((area) => {
    const parts = parseInlineMarkdown(area);
    return { kind: "text", parts, text: parts.map((p) => p.text).join("") };
  });
}

export function previewCopy(source: string) {
  const areas = splitPictures(source).flatMap<Area>((part) =>
    part.kind === "picture" ? [part] : paragraphs(part.text),
  );
  const words = areas.filter((a): a is Paragraph => a.kind === "text");
  // Every break replaces at least one source character. Keep the model's
  // input within the editor limit even when a space became a paragraph.
  return { areas, words, text: words.map((p) => p.text).join("\n") };
}

export type PreviewCopy = ReturnType<typeof previewCopy>;

export function previewLayout(copy: PreviewCopy, role: SlideRole, hint?: LayoutHint) {
  const { words, text } = copy;
  const last = words.at(-1);
  const first = words[0];
  const bookend = role === "cover" || role === "close";
  const paired = role === "choice" || role === "replace" || role === "myth";
  const bold = words.find((p) => p.parts.some((part) => part.kind === "strong" || part.kind === "strongem"));
  const focus = hint?.phrase && words.find((p) => p.text.includes(hint.phrase));
  const question = last && /[?？]$/.test(last.text);
  const lead = bold || focus || (question || (last && first && last.text.length * 2 < first.text.length) ? last : first);
  const multi = words.length > 1;
  const list = words.length >= 3 && (words.every((p) => p.text.length < 46) || words.slice(1).every((p) => /^([-•]|\d+[.)])\s/.test(p.text)));
  const fallback = list ? "steps" : multi && (paired || question || lead === last) ? "split"
    : role === "close" || (!multi && !bookend && text.length < 56) ? "center" : "poster";
  const layout = hint && (multi || hint.layout === "poster" || hint.layout === "center") ? hint.layout : fallback;
  // Only highlight a short run. On a long paragraph, lifting the last couple
  // of words can give undue weight to a throwaway ending.
  const tail = lead && lead.text.length <= 85 && lead.text.match(/\S+(?:[ \t]+\S+)?$/u)?.[0];
  const phrase = bold ? "" : focus ? hint!.phrase : tail && tail !== lead?.text ? tail : "";
  return { layout, lead, phrase, bookend };
}
