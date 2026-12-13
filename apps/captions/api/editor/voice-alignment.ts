import { libraryDb } from "../library/db";
import { saveTranscript, wordsToSegments, type TimedWord } from "../library/transcribe";

/** Preserve the provider's clock. Missing or corrupt alignment must never trigger another paid read. */
export function alignedWords(raw: unknown): TimedWord[] | undefined {
  if (!raw || typeof raw !== "object") return;
  const { characters, character_start_times_seconds: starts, character_end_times_seconds: ends } = raw as Record<string, unknown>;
  if (!Array.isArray(characters) || !Array.isArray(starts) || !Array.isArray(ends) ||
      characters.length !== starts.length || starts.length !== ends.length) return;
  const words: TimedWord[] = [];
  let word: TimedWord | undefined;
  for (const [i, ch] of characters.entries()) {
    const s = starts[i], e = ends[i];
    if (typeof ch !== "string" || !ch || !Number.isFinite(s) || !Number.isFinite(e) ||
        s < 0 || e < s || (i && (s < starts[i - 1] || e < ends[i - 1]))) return;
    if (!ch.trim()) {
      word = undefined;
    } else if (word) {
      word.w += ch;
      word.e = e;
    } else {
      word = { w: ch, s, e };
      words.push(word);
    }
  }
  return words.length && words.every(w => w.e > w.s) ? words : undefined;
}

export function saveAlignment(versionId: string, words: TimedWord[]) {
  const db = libraryDb();
  if (db.prepare("SELECT 1 FROM transcripts WHERE version_id = ?").get(versionId)) return;
  const segments = wordsToSegments(words.map(({ w, s, e }) => ({ text: w, start: s, end: e })));
  saveTranscript(db, versionId, "elevenlabs", null, segments, words);
}
