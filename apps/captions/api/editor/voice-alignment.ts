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

const normToken = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/**
 * Remaps canonical display spelling (`displayText`, e.g. `"In 1994 NVIDIA launched"`) onto ElevenLabs spoken word
 * timestamps (`aligned`, e.g. from phonetic `tts_text: "In nineteen ninety four en vid ee uh launched"`).
 * Exact anchor matches keep their exact spoken timings; non-matching spans between anchors distribute their
 * spoken duration across the canonical display tokens by character weight.
 */
export function remapDisplayWords(aligned: TimedWord[], displayText: string): TimedWord[] {
  const displayTokens = displayText.trim().split(/\s+/).filter(Boolean);
  if (!aligned.length || !displayTokens.length) return aligned;

  const dNorm = displayTokens.map(normToken);
  const aNorm = aligned.map((w) => normToken(w.w));
  const m = displayTokens.length;
  const n = aligned.length;

  // Compute LCS anchors on normalized word tokens (bounded to keep O(m*n) fast on 5000-char passages).
  const anchors: Array<[number, number]> = [];
  if (m * n <= 1_000_000) {
    const stride = n + 1;
    const dp = new Uint16Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (dNorm[i] && dNorm[i] === aNorm[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1;
        } else {
          const down = dp[(i + 1) * stride + j]!;
          const right = dp[i * stride + (j + 1)]!;
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (dNorm[i] && dNorm[i] === aNorm[j]) {
        anchors.push([i, j]);
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        i++;
      } else {
        j++;
      }
    }
  }

  const out: TimedWord[] = [];
  const distribute = (dStart: number, dEnd: number, spanStart: number, spanEnd: number, maxEnd?: number) => {
    const count = dEnd - dStart;
    if (count <= 0) return;
    const start = maxEnd !== undefined ? Math.min(spanStart, maxEnd) : spanStart;
    const desiredEnd = Math.max(spanEnd, start + 0.02 * count);
    const safeEnd = maxEnd !== undefined ? Math.min(maxEnd, desiredEnd) : desiredEnd;
    const weights: number[] = [];
    let total = 0;
    for (let k = dStart; k < dEnd; k++) {
      const wt = Math.max(1, dNorm[k]!.length || displayTokens[k]!.length);
      weights.push(wt);
      total += wt;
    }
    let at = start;
    for (let idx = 0; idx < count; idx++) {
      const s = at;
      const e = idx === count - 1 ? safeEnd : Math.min(safeEnd, s + ((safeEnd - start) * weights[idx]!) / total);
      at = e;
      out.push({ w: displayTokens[dStart + idx]!, s, e });
    }
  };

  let prevD = 0;
  let prevA = 0;
  for (const [di, ai] of anchors) {
    if (di > prevD) {
      const spanStart = prevA < ai ? aligned[prevA]!.s : (out.at(-1)?.e ?? aligned[ai]!.s);
      const spanEnd = prevA < ai ? aligned[ai - 1]!.e : aligned[ai]!.s;
      distribute(prevD, di, spanStart, spanEnd, aligned[ai]!.s);
    }
    out.push({ ...aligned[ai]!, w: displayTokens[di]! });
    prevD = di + 1;
    prevA = ai + 1;
  }
  if (prevD < m) {
    const spanStart = prevA < n ? aligned[prevA]!.s : (out.at(-1)?.e ?? aligned[n - 1]!.e);
    const spanEnd = aligned[n - 1]!.e;
    distribute(prevD, m, spanStart, spanEnd);
  }
  return out.length ? out : aligned;
}

export function saveAlignment(versionId: string, words: TimedWord[]) {
  const db = libraryDb();
  if (db.prepare("SELECT 1 FROM transcripts WHERE version_id = ?").get(versionId)) return;
  const segments = wordsToSegments(words.map(({ w, s, e, joined }) => ({ text: w, start: s, end: e, joined })));
  saveTranscript(db, versionId, "elevenlabs", null, segments, words);
}
