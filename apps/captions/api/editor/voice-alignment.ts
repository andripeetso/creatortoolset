import { libraryDb } from "../library/db";
import { saveTranscript, wordsToSegments, type TimedWord } from "../library/transcribe";

/** Preserve the provider's clock. Missing or corrupt alignment must never trigger another paid read. */
export function alignedWords(raw: unknown): TimedWord[] | undefined {
  if (!raw || typeof raw !== "object") return;
  const { characters, character_start_times_seconds: starts, character_end_times_seconds: ends } = raw as Record<string, unknown>;
  if (!Array.isArray(characters) || !Array.isArray(starts) || !Array.isArray(ends) ||
      characters.length !== starts.length || starts.length !== ends.length) return;
  // Segmenter offsets count UTF-16 units. Keep a provider timestamp for each unit, including surrogate pairs.
  const offsets: number[] = [];
  for (const [i, ch] of characters.entries()) {
    const s = starts[i], e = ends[i];
    if (typeof ch !== "string" || !ch || !Number.isFinite(s) || !Number.isFinite(e) ||
        s < 0 || e < s || (i && (s < starts[i - 1] || e < ends[i - 1]))) return;
    for (let j = 0; j < ch.length; j++) offsets.push(i);
  }

  const words: TimedWord[] = [];
  const text = characters.join("");
  const breaks = new Set<number>();
  // Whitespace alone leaves an entire Japanese, Chinese or Thai passage as one word.
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u.test(text)) {
    for (const part of new Intl.Segmenter(undefined, { granularity: "word" }).segment(text)) {
      if (part.isWordLike) breaks.add(part.index);
    }
  }
  let word: TimedWord | undefined;
  for (let pos = 0; pos < text.length;) {
    const ch = String.fromCodePoint(text.codePointAt(pos)!);
    const i = offsets[pos]!;
    const s = starts[i], e = ends[offsets[pos + ch.length - 1]!];
    if (!ch.trim()) {
      word = undefined;
    } else if (!word || s - word.e >= 0.7 || (breaks.has(pos) && offsets[pos - 1] !== i && /[\p{L}\p{N}]/u.test(word.w))) {
      word = { w: ch, s, e, ...(word ? { joined: true } : {}) };
      words.push(word);
    } else {
      word.w += ch;
      word.e = e;
    }
    pos += ch.length;
  }
  return words.length && words.every(w => w.e > w.s) ? words : undefined;
}

export function saveAlignment(versionId: string, words: TimedWord[]) {
  const db = libraryDb();
  if (db.prepare("SELECT 1 FROM transcripts WHERE version_id = ?").get(versionId)) return;
  const segments = wordsToSegments(words.map(({ w, s, e, joined }) => ({ text: w, start: s, end: e, joined })));
  saveTranscript(db, versionId, "elevenlabs", null, segments, words);
}
