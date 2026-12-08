import type { DatabaseSync } from "node:sqlite";
import type { SimilarMatch } from "../../contracts/library";
import type { SocialPlatform } from "../../contracts/connectors";
import { QA } from "../editor/qa";
import { readConnectors } from "../lib/connectors/store";
import { findUser, mayUse } from "../users";
import { homeOf, libraryRole } from "./access";
import { libraryDb } from "./db";
import type { Fingerprint } from "./fingerprint";
import type { TimedWord } from "./transcribe";
import { ensureBlobSigFn } from "./vector-store";

/**
 * The duplicate check (tasks/media-library-plan.md, section 10): which videos in the caller's libraries share
 * pictures with a clip, by the per-second pHashes of the `fingerprint` derivative. A second of the clip matches when
 * some second of the other video is within MAX_BITS of it; `overlap` is the share of the clip's seconds that match.
 * similarTo takes the hashes of a file that is not in the library (a plug-in's upload); similar(versionId) is the same
 * for a library version.
 */

const MAX_BITS = 10; // fingerprint.test.ts measured about 3 for a re-encode, about 31 for another video
export const MIN_OVERLAP = 0.3;
export const TOP = 10;

/** A hex pHash as two 32-bit halves, so a comparison is two XORs and two bit counts. */
const halves = (h: string): [number, number] => [parseInt(h.slice(0, 8), 16) >>> 0, parseInt(h.slice(8, 16), 16) >>> 0];
const bits = (x: number) => {
  let n = 0;
  for (; x; x &= x - 1) n++;
  return n;
};

/** The share of `query`'s seconds (0..1) that have a second within MAX_BITS somewhere in `theirs`. Shared with posted reels. */
export function overlapOf(query: string[], theirs: string[]): number {
  const t = theirs.map(halves);
  let hit = 0;
  for (const h of query) {
    const [qa, qb] = halves(h);
    if (t.some(([a, b]) => bits((qa ^ a) >>> 0) + bits((qb ^ b) >>> 0) <= MAX_BITS)) hit++;
  }
  return hit / query.length;
}

/**
 * 6-band Pigeonhole Multi-Index Hashing (MIH) over 64-bit pHashes with exact recall for MAX_BITS = 10.
 *
 * Partitioning 64 bits into 6 disjoint bands (widths 11, 11, 10, 11, 11, 10) guarantees by the pigeonhole principle
 * that any two hashes within Hamming distance <= 10 differ by <= 1 bit in at least one band (since 6 * 2 = 12 > 10).
 * Probing exact + 1-bit neighbors per band visits only matching buckets while preserving 100% exact recall after
 * verifying full 64-bit Hamming distance <= MAX_BITS.
 */
const BAND_WIDTHS = [11, 11, 10, 11, 11, 10] as const;
const BAND_SHIFTS = [0, 11, 22, 0, 11, 22] as const;
const BAND_MASKS = [0x7ff, 0x7ff, 0x3ff, 0x7ff, 0x7ff, 0x3ff] as const;
const BAND_IS_HI = [false, false, false, true, true, true] as const;
const SQL_IN_BATCH = 500;

interface IndexedVersion {
  slot: number;
  versionId: string;
  assetId: string;
  libraryId: string;
  title: string;
  fRowid: number;
  inlineLen: number;
  inlineSig?: string;
  jobDoneAt?: number;
  hi: Uint32Array;
  lo: Uint32Array;
}

interface BandPosting {
  slot: number;
  idx: number;
}

export class PhashIndex {
  private versions: (IndexedVersion | null)[] = [];
  private byVersionId = new Map<string, IndexedVersion>();
  private bands: BandPosting[][][] = BAND_WIDTHS.map((w) => Array.from({ length: 1 << w }, () => []));
  private tombstones = 0;
  private active = 0;

  private insertPostings(entry: IndexedVersion): void {
    const { slot, hi, lo } = entry;
    for (let idx = 0; idx < hi.length; idx++) {
      const a = hi[idx]!;
      const b = lo[idx]!;
      for (let band = 0; band < 6; band++) {
        const word = BAND_IS_HI[band] ? a : b;
        const code = (word >>> BAND_SHIFTS[band]!) & BAND_MASKS[band]!;
        this.bands[band]![code]!.push({ slot, idx });
      }
    }
  }

  private rebuildBands(): void {
    const live: IndexedVersion[] = [];
    for (const v of this.versions) if (v) live.push(v);
    this.versions = live;
    this.bands = BAND_WIDTHS.map((w) => Array.from({ length: 1 << w }, () => []));
    this.tombstones = 0;
    this.active = live.length;
    for (let slot = 0; slot < live.length; slot++) {
      const entry = live[slot]!;
      entry.slot = slot;
      this.insertPostings(entry);
    }
  }

  upsert(
    meta: {
      versionId: string;
      assetId: string;
      libraryId: string;
      title: string;
      fRowid: number;
      inlineLen: number;
      inlineSig?: string;
      jobDoneAt?: number;
    },
    phashes: string[],
  ): void {
    this.remove(meta.versionId);
    // Deduplicate identical pHashes within a version: overlapOf checks existence of any second within MAX_BITS.
    const seen = new Set<string>();
    const uniqueHi: number[] = [];
    const uniqueLo: number[] = [];
    for (const h of phashes) {
      if (seen.has(h)) continue;
      seen.add(h);
      const [a, b] = halves(h);
      uniqueHi.push(a);
      uniqueLo.push(b);
    }
    const slot = this.versions.length;
    const entry: IndexedVersion = {
      ...meta,
      slot,
      hi: Uint32Array.from(uniqueHi),
      lo: Uint32Array.from(uniqueLo),
    };
    this.versions.push(entry);
    this.byVersionId.set(meta.versionId, entry);
    this.active++;
    this.insertPostings(entry);
  }

  remove(versionId: string): void {
    const cur = this.byVersionId.get(versionId);
    if (!cur) return;
    this.byVersionId.delete(versionId);
    this.versions[cur.slot] = null;
    this.active--;
    this.tombstones++;
    if (this.tombstones > 64 && this.tombstones * 4 > this.versions.length) {
      this.rebuildBands();
    }
  }

  get(versionId: string): IndexedVersion | undefined {
    return this.byVersionId.get(versionId);
  }

  versionIds(): IterableIterator<string> {
    return this.byVersionId.keys();
  }

  query(phashes: string[], exclude?: string, libraries?: string[]): SimilarResult {
    const allowed = libraries ? new Set(libraries) : null;
    const totalSlots = this.versions.length;
    let checked = 0;
    for (let s = 0; s < totalSlots; s++) {
      const v = this.versions[s];
      if (!v || !v.hi.length || v.versionId === exclude || (allowed && !allowed.has(v.libraryId))) continue;
      checked++;
    }
    if (!checked || !phashes.length) return { matches: [], checked };

    const hits = new Uint32Array(totalSlots);
    const seenStamp = new Uint32Array(totalSlots);

    for (let qi = 0; qi < phashes.length; qi++) {
      const stamp = qi + 1;
      const [qa, qb] = halves(phashes[qi]!);
      for (let band = 0; band < 6; band++) {
        const table = this.bands[band]!;
        const word = BAND_IS_HI[band] ? qa : qb;
        const baseCode = (word >>> BAND_SHIFTS[band]!) & BAND_MASKS[band]!;
        const width = BAND_WIDTHS[band]!;
        // Probe exact band match (k = -1) and all 1-bit neighbors (k = 0..width-1).
        for (let bit = -1; bit < width; bit++) {
          const code = bit < 0 ? baseCode : baseCode ^ (1 << bit);
          const bucket = table[code]!;
          for (let p = 0; p < bucket.length; p++) {
            const { slot, idx } = bucket[p]!;
            if (seenStamp[slot] === stamp) continue;
            const v = this.versions[slot];
            if (!v || v.versionId === exclude || (allowed && !allowed.has(v.libraryId))) continue;
            if (bits((qa ^ v.hi[idx]!) >>> 0) + bits((qb ^ v.lo[idx]!) >>> 0) <= MAX_BITS) {
              seenStamp[slot] = stamp;
              hits[slot] = hits[slot]! + 1;
            }
          }
        }
      }
    }

    const matches: SimilarMatch[] = [];
    const qLen = phashes.length;
    for (let s = 0; s < totalSlots; s++) {
      const h = hits[s]!;
      if (!h) continue;
      const overlap = h / qLen;
      if (overlap >= MIN_OVERLAP) {
        const v = this.versions[s]!;
        matches.push({
          assetId: v.assetId,
          libraryId: v.libraryId,
          versionId: v.versionId,
          title: v.title,
          thumbUrl: `/api/library/media/${v.versionId}/thumb`,
          overlap,
        });
      }
    }
    matches.sort((a, b) => b.overlap - a.overlap);
    return { matches: matches.slice(0, TOP), checked };
  }
}

interface WorkspaceCache {
  dataVersion: number;
  indices: Map<string, PhashIndex>;
}

const workspaceIndices = new WeakMap<DatabaseSync, WorkspaceCache>();

function readDataVersion(d: DatabaseSync): number {
  return (d.prepare("PRAGMA data_version").get() as { data_version?: number } | undefined)?.data_version ?? 0;
}

/** Invalidates cached pHash index entries for `versionId` (or all workspaces) on `d`. */
export function invalidatePhashIndex(d: DatabaseSync, versionId?: string): void {
  const state = workspaceIndices.get(d);
  if (!state) return;
  if (!versionId) {
    state.indices.clear();
    return;
  }
  for (const idx of state.indices.values()) idx.remove(versionId);
}

function syncWorkspaceIndex(d: DatabaseSync, workspaceId: string): PhashIndex {
  ensureBlobSigFn(d);
  const dv = readDataVersion(d);
  let state = workspaceIndices.get(d);
  if (!state) {
    state = { dataVersion: dv, indices: new Map() };
    workspaceIndices.set(d, state);
  } else if (state.dataVersion !== dv) {
    state.dataVersion = dv;
    state.indices.clear();
  }
  let index = state.indices.get(workspaceId);
  if (!index) {
    index = new PhashIndex();
    state.indices.set(workspaceId, index);
  }

  const meta = d
    .prepare(
      `SELECT a.id AS asset_id, a.library_id, a.title, v.id AS version_id,
              f.rowid AS f_rowid, length(f.inline) AS inline_len, ct_blob_sig(f.inline) AS inline_sig,
              IFNULL(j.done_at, 0) AS job_done_at
       FROM assets a
       JOIN libraries l ON l.id = a.library_id
       JOIN asset_versions v ON v.id = a.current_version_id
       JOIN derivatives f ON f.version_id = v.id AND f.kind = 'fingerprint'
       LEFT JOIN jobs j ON j.version_id = v.id AND j.kind = 'fingerprint'
       WHERE l.workspace_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND a.kind = 'video' AND v.state = 'ready' AND f.inline IS NOT NULL`,
    )
    .all(workspaceId) as {
    asset_id: string;
    library_id: string;
    title: string;
    version_id: string;
    f_rowid: number;
    inline_len: number;
    inline_sig: string;
    job_done_at: number;
  }[];

  const activeIds = new Set<string>();
  const stale: typeof meta = [];
  for (const r of meta) {
    activeIds.add(r.version_id);
    const cur = index.get(r.version_id);
    if (
      !cur ||
      cur.fRowid !== r.f_rowid ||
      cur.inlineLen !== r.inline_len ||
      cur.inlineSig !== r.inline_sig ||
      cur.jobDoneAt !== r.job_done_at
    ) {
      stale.push(r);
    } else {
      cur.assetId = r.asset_id;
      cur.libraryId = r.library_id;
      cur.title = r.title;
    }
  }

  for (const vid of [...index.versionIds()]) {
    if (!activeIds.has(vid)) index.remove(vid);
  }

  if (stale.length) {
    const byId = new Map(stale.map((r) => [r.version_id, r]));
    for (let i = 0; i < stale.length; i += SQL_IN_BATCH) {
      const batch = stale.slice(i, i + SQL_IN_BATCH).map((r) => r.version_id);
      const rows = d
        .prepare(`SELECT version_id, inline FROM derivatives WHERE kind = 'fingerprint' AND inline IS NOT NULL AND version_id IN (${batch.map(() => "?").join(",")})`)
        .all(...batch) as { version_id: string; inline: string }[];
      for (const row of rows) {
        const m = byId.get(row.version_id);
        if (!m) continue;
        const theirs = (JSON.parse(row.inline) as Fingerprint).phash;
        index.upsert(
          {
            versionId: m.version_id,
            assetId: m.asset_id,
            libraryId: m.library_id,
            title: m.title,
            fRowid: m.f_rowid,
            inlineLen: m.inline_len,
            inlineSig: m.inline_sig,
            jobDoneAt: m.job_done_at,
          },
          theirs,
        );
      }
    }
  }

  return index;
}

export interface SimilarResult {
  matches: SimilarMatch[];
  checked: number; // versions compared
}

/** `phashes` (one per second) against every fingerprinted current version in the caller's libraries (`libraries`: only those). */
export function similarTo(username: string, phashes: string[], exclude?: string, libraries?: string[]): SimilarResult {
  const account = findUser(username);
  // as libraryRole: the Media Library switched off for the account means nothing of it, here too
  if (!phashes.length || (account && !mayUse(account, "media"))) return { matches: [], checked: 0 };
  const d = libraryDb();
  const index = syncWorkspaceIndex(d, homeOf(username));
  return index.query(phashes, exclude, libraries);
}

const plain = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
/** A posted reel's speech as the voice check keeps it: lower case words, nothing else. */
export const speechWords = (words: string[]): string[] => words.map(plain).filter(Boolean);

const SHINGLE = 5; // words in a run that counts as the same speech

/** The share of the clip's words (0..100) that sit in a run of SHINGLE words the reel also says, and the longest such run in seconds. */
export function voiceOverlap(clip: TimedWord[], reel: string[]): { pct: number; longestS: number } {
  const said = new Set<string>();
  for (let i = 0; i + SHINGLE <= reel.length; i++) said.add(reel.slice(i, i + SHINGLE).join(" "));
  const words = clip.map((w) => ({ t: plain(w.w), s: w.s, e: w.e })).filter((w) => w.t);
  const hit = words.map(() => false);
  for (let i = 0; i + SHINGLE <= words.length; i++) {
    if (said.has(words.slice(i, i + SHINGLE).map((w) => w.t).join(" "))) for (let k = i; k < i + SHINGLE; k++) hit[k] = true;
  }
  let shared = 0;
  let longestS = 0;
  let run = -1;
  for (let i = 0; i <= words.length; i++) {
    if (i < words.length && hit[i]) {
      shared++;
      if (run < 0) run = i;
    } else if (run >= 0) {
      longestS = Math.max(longestS, words[i - 1].e - words[run].s);
      run = -1;
    }
  }
  return { pct: words.length ? (shared / words.length) * 100 : 0, longestS };
}

export interface Voice {
  pct: number; // share of the clip's words said in the reel, 0..100
  longestS: number; // the longest run said in the reel, seconds of the clip
}

export interface PostedMatch {
  platform: SocialPlatform;
  handle: string;
  postId: string;
  url?: string;
  text: string;
  at: number;
  overlap: number;
  voice?: Voice;
}

export interface PostedResult {
  matches: PostedMatch[];
  checked: number; // posted videos compared by pictures
  pending: number; // posted videos with a media URL that are not fingerprinted yet
  voice: { on: boolean; checked: number; note: string }; // the voice check ran for the clip; posted reels compared by voice
}

/** The clip's speech for the voice check, or why there is none (shown as the note). */
export type ClipSpeech = { words: TimedWord[] } | { why: string };

/**
 * The caller's own posted videos (the connected accounts' posts whose login gave a media URL, see lib/connectors/prints.ts)
 * against a clip's pictures, with the library check's method and cutoffs. With the clip's speech, a reel is also
 * flagged when it shares more than QA.maxSharedPct of the clip's words or a run longer than QA.maxSharedRunS
 * (the editor's version limits). Only the caller's own accounts are read.
 */
export function similarToPosted(username: string, phashes: string[], speech?: ClipSpeech): PostedResult {
  const clip = speech && "words" in speech ? speech.words : undefined;
  const matches: PostedMatch[] = [];
  let checked = 0;
  let pending = 0;
  let voiced = 0;
  for (const a of readConnectors(username).accounts) {
    for (const p of a.posts ?? []) {
      const theirs = a.prints?.[p.id];
      if (!theirs && p.mediaUrl) pending++;
      const said = a.voices?.[p.id];
      const voice = clip && said?.length ? voiceOverlap(clip, said) : undefined;
      if (voice) voiced++;
      const pictures = !!theirs?.length && phashes.length > 0;
      if (pictures) checked++;
      const overlap = pictures ? overlapOf(phashes, theirs!) : 0;
      const voiceHit = !!voice && (voice.pct > QA.maxSharedPct || voice.longestS > QA.maxSharedRunS);
      if (overlap >= MIN_OVERLAP || voiceHit)
        matches.push({ platform: a.platform, handle: a.handle, postId: p.id, url: p.url, text: p.text.slice(0, 140), at: p.at, overlap, ...(voice ? { voice } : {}) });
    }
  }
  matches.sort((x, y) => y.overlap - x.overlap || (y.voice?.pct ?? 0) - (x.voice?.pct ?? 0));
  const note = !clip
    ? speech && "why" in speech ? speech.why : "Pictures only."
    : voiced ? `Voice compared with ${voiced} posted reel${voiced === 1 ? "" : "s"}.` : "Voice: no posted reel has a transcript yet.";
  return { matches: matches.slice(0, TOP), checked, pending, voice: { on: !!clip, checked: voiced, note } };
}

/** A library version against the rest of the caller's libraries (`libraries`: only those). Null when it has no fingerprint yet. */
export function similar(username: string, versionId: string, libraries?: string[]): SimilarResult | null {
  const f = libraryDb()
    .prepare(
      `SELECT a.library_id, f.inline FROM derivatives f JOIN asset_versions v ON v.id = f.version_id JOIN assets a ON a.id = v.asset_id
       WHERE f.version_id = ? AND f.kind = 'fingerprint'`,
    )
    .get(versionId) as { library_id: string; inline: string | null } | undefined;
  if (!f?.inline || !libraryRole(username, f.library_id)) return null;
  return similarTo(username, (JSON.parse(f.inline) as Fingerprint).phash, versionId, libraries);
}
