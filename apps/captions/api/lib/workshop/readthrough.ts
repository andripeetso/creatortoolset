import type { Document } from "./types";
import { INSTAGRAM_CAPTION_MAX } from "./doc";

/**
 * The read-through: after a turn edits a piece, code reads
 * the whole of it for what the model never checks: the same opening on two
 * sentences in a row (across slides too), a phrase said twice on different
 * slides, slides far longer than the author's posted carousels' slides, and more
 * clipped fragments than the author writes. Measurements, not rules: the notes go
 * under the turn and the writer reads them next turn.
 */

/** The author's posted carousels' slides (on-screen text) and the author's posted captions: the yardstick for length and rhythm. */
export interface HisSlides {
  slides: string[];
  captions?: string[];
}

const STOP = new Set(
  "a about all also am an and are as at be been being but by can could did do does doing don't down for from get go going got had has have he her his how i i'm if in into is it it's its just like make may me more most much must my need no not now of on one only or our out over really said say see she should so some still such than that that's the their them then there they they're this to up us very want was we we're were what when where which who will with would you you're your".split(" "),
);
const words = (s: string) => s.toLowerCase().match(/[a-z0-9']+/g) ?? [];
const sentences = (s: string) => s.split(/(?<=[.!?…])\s+|\n+/).map((x) => x.trim()).filter((x) => words(x).length);
/** A sentence this short, twice in a row, reads clipped ("Fine for the bus. Not the whole trip.", "Reaching for a cup and missing."). */
const CLIPPED = 6;
/** Clipped: very short, or an -ing fragment with no subject ("Leaning on one arm and tipping over."). */
const clipped = (s: string) => words(s).length <= CLIPPED || (/^[A-Z][a-z]+ing\b/.test(s.trim()) && !/\b(i|you|we|they|he|she|it|is|are|was|were)\b/i.test(s));
const opening = (s: string) => words(s).slice(0, 2).join(" ");
const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? 0;
};

const CTA_LINE = /^(?:save|share|follow|subscribe|comment|dm|click|tap|book|join|grab|download|read|watch|try|check|learn|sign|link|drop|send|hit|turn|tag|repost|bookmark)\b/i;
const LABEL_LINE = /^(?:[-•*→]|\d+[.)]|(?:slide|part|step|day|week|tip|rule|point|option|take|hook|scene)\s+\w+)/i;
const QUOTED_LINE = /^["'“‘]|["'”’]$/;
const FRAGMENT_STARTER = /^(?:not|but|and|yet|still|never|just|even|only|no|zero|none|nothing|always|every|full|pure|total|real|true|same|wrong|nope|hardly|barely)\b/i;

function isStaccatoSentence(s: string): boolean {
  const t = s.trim();
  if (!/[.!…]$/.test(t)) return false;
  if (QUOTED_LINE.test(t) || CTA_LINE.test(t) || LABEL_LINE.test(t) || t.includes("→")) return false;
  const w = words(t);
  if (w.length === 0 || w.length > 3) return false;
  if (/^[A-Z0-9\s.!…]+$/.test(t) && /[A-Z]{2,}/.test(t)) return false;
  return true;
}

function isStandaloneStaccatoParagraph(p: string): boolean {
  if (!isStaccatoSentence(p)) return false;
  const w = words(p);
  return w.length <= 2 || (w.length === 3 && FRAGMENT_STARTER.test(p.trim()));
}

export function readThrough(doc: Pick<Document, "kind" | "blocks"> & Partial<Pick<Document, "caption">>, his?: HisSlides): string[] {
  if (doc.kind === "notes" || !doc.blocks.length) return [];
  const unit = doc.kind === "carousel" ? "slide" : "part";
  const label = (i: number) => (doc.blocks.length > 1 ? `${unit} ${i + 1}` : "the script");
  const notes: string[] = [];

  // the same two opening words on two sentences in a row, wherever they fall
  const seq = doc.blocks.flatMap((b, i) => sentences(b.text).map((text) => ({ text, at: i })));
  for (let k = 1; k < seq.length; k++) {
    const a = seq[k - 1]!;
    const b = seq[k]!;
    const o = opening(b.text);
    if (o.split(" ").length === 2 && o === opening(a.text)) {
      const where = a.at === b.at ? label(a.at) : `the end of ${label(a.at)} and the start of ${label(b.at)}`;
      notes.push(`Two sentences in a row open with "${o}" (${where}).`);
    }
  }

  // two clipped sentences in a row ("Fine for the bus. Not the whole trip."): the author lets sentences run
  doc.blocks.forEach((b, i) => {
    const ss = sentences(b.text);
    for (let k = 1; k < ss.length; k++) {
      if (clipped(ss[k - 1]!) && clipped(ss[k]!) && /[.!?…]$/.test(ss[k - 1]!.trim())) {
        notes.push(`Two clipped sentences in a row on ${label(i)}: "${ss[k - 1]} ${ss[k]}"`);
        break;
      }
    }
  });

  // standalone or repeated staccato fragments ("Not us.", "Full meltdown.", "Every time.", "But not really.")
  if (seq.some((s) => words(s.text).length >= 6)) {
    const staccato = seq.filter((s) => isStaccatoSentence(s.text));
    const standalone: Array<{ text: string; at: number }> = [];
    doc.blocks.forEach((b, i) => {
      const paragraphs = b.text.split(/\n+/).map((p) => p.trim()).filter(Boolean);
      if (doc.blocks.length === 1 && paragraphs.length <= 1) return;
      if (doc.kind === "carousel" && i === 0 && paragraphs.length === 1) return;
      for (const p of paragraphs) {
        if (sentences(p).length === 1 && isStandaloneStaccatoParagraph(p)) standalone.push({ text: p, at: i });
      }
    });
    if (staccato.length >= 2) {
      notes.push(`Staccato fragments (${staccato.length} short lines): ${staccato.slice(0, 3).map((x) => `"${x.text}"`).join(", ")}.`);
    } else if (standalone.length >= 1) {
      notes.push(`Standalone staccato fragment on ${label(standalone[0]!.at)}: "${standalone[0]!.text}"`);
    }
  }

  // a four-word phrase said again on another slide, or in another sentence of a single-block script
  const repeats: string[] = [];
  if (doc.blocks.length === 1) {
    const ss = sentences(doc.blocks[0]!.text);
    const seenSent = new Map<string, number>();
    const reported = new Set<string>();
    for (let si = 0; si < ss.length; si++) {
      const w = words(ss[si]!);
      const mine = new Set<string>();
      let lastHitEnd = -1;
      for (let k = 0; k + 4 <= w.length; k++) {
        const g = w.slice(k, k + 4);
        if (g.every((x) => STOP.has(x))) continue;
        const key = g.join(" ");
        if (mine.has(key)) continue;
        mine.add(key);
        const first = seenSent.get(key);
        if (first === undefined) seenSent.set(key, si);
        else if (first !== si && k >= lastHitEnd && repeats.length < 3 && !reported.has(key)) {
          reported.add(key);
          lastHitEnd = k + 4;
          repeats.push(`"${key}" (in ${label(0)})`);
        }
      }
    }
  } else {
    const seen = new Map<string, number>();
    doc.blocks.forEach((b, i) => {
      const w = words(b.text);
      const mine = new Set<string>();
      for (let k = 0; k + 4 <= w.length; k++) {
        const g = w.slice(k, k + 4);
        if (g.every((x) => STOP.has(x))) continue;
        const key = g.join(" ");
        if (mine.has(key)) continue;
        mine.add(key);
        const first = seen.get(key);
        if (first === undefined) seen.set(key, i);
        else if (first !== i && repeats.length < 3 && !repeats.some((r) => r.includes(key))) repeats.push(`"${key}" (${label(first)} and ${label(i)})`);
      }
    });
  }
  if (repeats.length) notes.push(`Said twice: ${repeats.join(", ")}.`);

  // against the author's own posted carousels
  const hisSlides = (his?.slides ?? []).filter((s) => words(s).length);
  if (doc.kind === "carousel" && hisSlides.length >= 8) {
    const lengths = hisSlides.map((s) => words(s).length);
    const long = quantile(lengths, 0.9);
    const over = doc.blocks.map((b, i) => ({ i, n: words(b.text).length })).filter((x) => x.n > long * 1.25);
    if (over.length) {
      notes.push(`Longer than your posted slides (most run ${quantile(lengths, 0.25)}–${quantile(lengths, 0.75)} words, ${long} at most): ${over.map((x) => `${label(x.i)} has ${x.n}`).join(", ")}.`);
    }
    const short = (texts: string[]) => {
      const s = texts.flatMap(sentences);
      return s.length ? s.filter((x) => words(x).length <= 4).length / s.length : 0;
    };
    const mineShare = short(hisSlides);
    const pieceShare = short(doc.blocks.map((b) => b.text));
    if (pieceShare >= 0.25 && pieceShare >= mineShare * 2) {
      notes.push(`${Math.round(pieceShare * 100)}% of the sentences are four words or fewer; in your posted carousels it's ${Math.round(mineShare * 100)}%.`);
    }
  }
  const caption = doc.caption?.text ?? "";
  if (caption.length > INSTAGRAM_CAPTION_MAX) {
    notes.push(`The post description is ${caption.length.toLocaleString("en-US")} characters; Instagram cuts captions at ${INSTAGRAM_CAPTION_MAX.toLocaleString("en-US")}.`);
  } else {
    const theirs = (his?.captions ?? []).map((c) => c.length).filter((n) => n > 0);
    if (theirs.length >= 20 && caption.length > quantile(theirs, 0.9)) {
      notes.push(`The post description is ${caption.length.toLocaleString("en-US")} characters; your posted captions run about ${quantile(theirs, 0.5).toLocaleString("en-US")}, and 9 in 10 are under ${quantile(theirs, 0.9).toLocaleString("en-US")}.`);
    }
  }
  if (caption) {
    // a recap: the description retelling the slides in their own words
    const grams = (t: string) => {
      const w = words(t);
      const out = new Set<string>();
      for (let k = 0; k + 4 <= w.length; k++) if (!w.slice(k, k + 4).every((x) => STOP.has(x))) out.add(w.slice(k, k + 4).join(" "));
      return out;
    };
    const mineG = grams(caption);
    const slideG = grams(doc.blocks.map((b) => b.text).join("\n"));
    const shared = [...mineG].filter((g) => slideG.has(g)).length;
    if (mineG.size >= 10 && shared / mineG.size >= 0.25) notes.push(`About ${Math.round((shared / mineG.size) * 100)}% of the post description repeats the slides' own wording.`);
    const cs = sentences(caption);
    for (let k = 1; k < cs.length; k++) {
      if (clipped(cs[k - 1]!) && clipped(cs[k]!) && /[.!?…]$/.test(cs[k - 1]!.trim())) {
        notes.push(`Two clipped sentences in a row in the post description: "${cs[k - 1]} ${cs[k]}"`);
        break;
      }
    }
  }
  return notes;
}

