import type { DatabaseSync } from "node:sqlite";
import type { AssetCard } from "../../contracts/library";
import { libraryDb, setHasReview } from "./db";
import { mayHaveAudio, type ProbeSummary } from "./media/probe";
import { FINISHED, ROLL_SUBTREE } from "./query";
import type { Segment } from "./transcribe";
import { inReview } from "./trash";

/**
 * A-roll and B-roll. A-roll is a take where someone talks to the camera, the takes a video is built on; B-roll is
 * everything laid over them. Every video gets one while it is prepared, from what is there anyway: how much of the clip
 * is speech (the transcript's timed segments against its length), its length, and, when the AI describes the clip, the
 * AI's answer from that same call. A clip filed as A-roll (the AI Editor's footage, the A-roll folder) is A-roll.
 * A clip nobody can tell is B-roll: a wrong A-roll costs more than a missed one. Sound and pictures have no roll, and
 * neither has finished work (a Review video, a version of a Finals piece, a saved export: query.ts FINISHED): only raw
 * material is A-roll or B-roll, and a clip that becomes finished loses its roll then.
 * The roll lives on the clip (assets.roll); the A-roll folder is a smart folder that lists it ({"roll":"a"}).
 */

export type Roll = "a" | "b";
/** What a clip was filed as: a roll for good (the AI Editor's footage), or "none" for finished work. */
export type Filed = Roll | "none";

/**
 * Where the free signals call it. ponytail: thresholds set on made-up clips (roll.test.ts); tune them on real footage.
 * A: at least A_MIN_S long, speech over A_SHARE of it, A_WORDS words, A_RATE words a spoken second (talk measured 3 to
 * 3.7, a sung line 1.75: sung words come slower). B: speech under B_SHARE, or under B_WORDS words. Between: unclear.
 */
export const ROLL_RULE = { A_MIN_S: 8, A_SHARE: 0.5, A_WORDS: 20, A_RATE: 2, B_SHARE: 0.2, B_WORDS: 8 };

/** The free signals' call: "a", "b", or null when they can't tell (the AI settles it, else B). `segments` null = not transcribed. */
export function rollFromSpeech(duration: number, hasSound: boolean, segments: Segment[] | null): Roll | null {
  if (!hasSound) return "b";
  if (!segments) return null;
  const r = ROLL_RULE;
  const words = segments.reduce((n, s) => n + s.text.split(/\s+/).filter(Boolean).length, 0);
  // the seconds covered by speech, overlaps counted once, inside the clip
  let spoken = 0;
  let end = 0;
  for (const s of [...segments].sort((x, y) => x.start - y.start)) {
    const from = Math.max(s.start, end);
    const to = Math.min(s.end, duration);
    if (to > from) spoken += to - from;
    end = Math.max(end, s.end);
  }
  const share = duration > 0 ? spoken / duration : 0;
  if (duration >= r.A_MIN_S && share >= r.A_SHARE && words >= r.A_WORDS && words / spoken >= r.A_RATE) return "a";
  if (share < r.B_SHARE || words < r.B_WORDS) return "b";
  return null;
}

/** The free call with the AI's answer: clear continuous speech or clear silence wins; the AI settles an unclear clip. */
export function decideRoll(free: Roll | null, ai: Roll | null | undefined): Roll {
  if (free) return free;
  return ai === "a" ? "a" : "b";
}

interface SortRow {
  asset_id: string;
  kind: string;
  roll: Roll | null;
  filed_roll: Filed | null;
  finished: number;
  current: number;
  probe: string | null;
  segments: string | null;
  hearing: number;
  ai: Roll | null;
}

/**
 * Sorts the clip of version `versionId` (its current version only) and stores the roll. Left as it is while the probe
 * or the transcript is still to come. Returns the roll, or null for no roll (sound, pictures, finished work, not ready).
 */
export function sortRoll(db: DatabaseSync, versionId: string): Roll | null {
  const r = db
    .prepare(
      `SELECT a.id AS asset_id, a.kind, a.roll, a.filed_roll, ${FINISHED} AS finished, a.current_version_id = v.id AS current, v.probe,
        (SELECT segments FROM transcripts t WHERE t.version_id = v.id) AS segments,
        EXISTS (SELECT 1 FROM jobs j WHERE j.version_id = v.id AND j.kind = 'transcribe' AND j.state IN ('queued', 'running', 'needs_key')) AS hearing,
        (SELECT roll FROM descriptions d WHERE d.version_id = v.id AND d.source = 'ai') AS ai
       FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?`,
    )
    .get(versionId) as SortRow | undefined;
  if (!r?.current || !r.probe) return null;
  const p = JSON.parse(r.probe) as ProbeSummary;
  const review = inReview(r.asset_id);
  if (review) setHasReview(r.asset_id, true, db);
  let roll: Roll | null = null;
  if (r.kind === "video" && p.vcodec && !p.cover && !r.finished && !review) {
    if (r.filed_roll === "a" || r.filed_roll === "b") roll = r.filed_roll;
    else if (r.hearing) return null;
    else roll = decideRoll(rollFromSpeech(p.duration, mayHaveAudio(p), r.segments ? (JSON.parse(r.segments) as Segment[]) : null), r.ai);
  }
  if (roll !== r.roll) db.prepare("UPDATE assets SET roll = ? WHERE id = ?").run(roll, r.asset_id);
  return roll;
}

/** The jobs after which a clip is sorted again: what they add is what the rule reads. */
const SORTED_AFTER = new Set(["probe", "transcribe", "describe", "send"]);

/** The library worker's hook, after each job: sorts the clip again when the job added what the rule reads. Never throws. */
export function sortAfter(job: { kind: string; version_id: string | null }): void {
  if (!job.version_id || !SORTED_AFTER.has(job.kind)) return;
  try {
    sortRoll(libraryDb(), job.version_id);
  } catch (e) {
    console.error("[library] roll:", e);
  }
}

/**
 * Once when the worker starts: a clip that became finished work (a Finals version) loses its stored roll, and every
 * video not sorted yet is sorted from what it already has (no AI, no key). Returns how many got a roll.
 * ponytail: videos that never get one (Review's, Finals') are looked at on every start; mark them if starts get slow
 */
export async function sortUnsorted(db: DatabaseSync = libraryDb()): Promise<number> {
  let n = 0;
  let after = "";
  try {
    db.prepare(`UPDATE assets AS a SET roll = NULL WHERE a.roll IS NOT NULL AND ${FINISHED}`).run();
    // clips inside subfolders of A-roll/B-roll smart folders inherit that roll unless already filed
    const rollFolders = db
      .prepare("SELECT id, library_id, query FROM collections WHERE kind = 'smart' AND query IS NOT NULL")
      .all() as { id: string; library_id: string; query: string }[];
    for (const f of rollFolders) {
      const roll = rollOf(f.query);
      if (roll) fileFolderRoll(db, f.library_id, f.id, roll, true);
    }
    for (;;) {
      const rows = db
        .prepare(
          `SELECT a.id, a.roll, a.current_version_id AS v FROM assets a JOIN asset_versions v ON v.id = a.current_version_id
           WHERE a.kind = 'video' AND v.probe IS NOT NULL AND a.id > ?
             AND (a.roll IS NULL OR (a.filed_roll IS NULL AND a.roll = 'b' AND (
               (json_extract(v.probe, '$.vcodec') = 'mac' AND IFNULL(json_extract(v.probe, '$.acodec'), '') = '' AND IFNULL(json_extract(v.probe, '$.format'), '') = '')
               OR EXISTS (SELECT 1 FROM transcripts t WHERE t.version_id = v.id AND length(t.segments) > 20)
             )))
           ORDER BY a.id LIMIT 200`,
        )
        .all(after) as { id: string; roll: Roll | null; v: string }[];
      if (!rows.length) return n;
      inRollTx(db, () => {
        for (const r of rows) {
          const next = sortRoll(db, r.v);
          if (next && next !== r.roll) n++;
        }
      });
      after = rows[rows.length - 1]!.id;
      await new Promise((ok) => setImmediate(ok)); // a big library never holds the server up
    }
  } catch (e) {
    console.error("[library] roll:", e);
    return n;
  }
}

/** The roll a smart folder lists, when its saved query is a roll and nothing else (the A-roll folder). */
export function rollFolder(db: DatabaseSync, libraryId: string, collectionId: string): Roll | null {
  const row = db.prepare("SELECT query FROM collections WHERE id = ? AND library_id = ? AND kind = 'smart'").get(collectionId, libraryId) as { query: string | null } | undefined;
  return rollOf(row?.query);
}

/** The roll of `collectionId` itself or its nearest ancestor A-roll/B-roll smart folder (subfolders inside A-roll inherit A-roll). */
export function ancestorRoll(db: DatabaseSync, libraryId: string, collectionId: string): Roll | null {
  const seen = new Set<string>();
  const read = db.prepare("SELECT parent_id, kind, query FROM collections WHERE id = ? AND library_id = ?");
  for (let id: string | null = collectionId; id && !seen.has(id); ) {
    seen.add(id);
    const row = read.get(id, libraryId) as { parent_id: string | null; kind: string; query: string | null } | undefined;
    if (!row) return null;
    if (row.kind === "smart") {
      const r = rollOf(row.query);
      if (r) return r;
    }
    id = row.parent_id;
  }
  return null;
}

/** Runs a batch of roll updates atomically (nested-safe via SAVEPOINT). */
function inRollTx(db: DatabaseSync, fn: () => void): void {
  db.exec("SAVEPOINT roll_batch");
  try {
    fn();
    db.exec("RELEASE roll_batch");
  } catch (e) {
    db.exec("ROLLBACK TO roll_batch");
    db.exec("RELEASE roll_batch");
    throw e;
  }
}

/** Files every raw video inside `collectionId` and its subfolders as `roll` (`onlyUnfiled`: keep clips already filed by hand). */
export function fileFolderRoll(db: DatabaseSync, libraryId: string, collectionId: string, roll: Roll, onlyUnfiled = false): void {
  const rows = db
    .prepare(
      `WITH RECURSIVE sub(id) AS (
         SELECT id FROM collections WHERE id = ? AND library_id = ?
         UNION SELECT k.id FROM collections k JOIN sub ON k.parent_id = sub.id
       )
       SELECT DISTINCT a.id FROM collection_items i JOIN assets a ON a.id = i.asset_id
       WHERE i.collection_id IN (SELECT id FROM sub) AND a.library_id = ? AND a.kind = 'video'
         AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND NOT ${FINISHED}${onlyUnfiled ? " AND a.filed_roll IS NULL" : ""}`,
    )
    .all(collectionId, libraryId, libraryId) as { id: string }[];
  if (!rows.length) return;
  inRollTx(db, () => {
    for (const r of rows) fileRoll(db, r.id, roll, collectionId);
  });
}

/** Clears inherited `filed_roll = oldRoll` and re-sorts `assetIds` that are no longer inside any folder under `oldRoll`. */
export function unfileAssetsRoll(db: DatabaseSync, libraryId: string, assetIds: string[], oldRoll: Roll): void {
  if (!assetIds.length) return;
  const rows: { id: string; v: string }[] = [];
  for (let i = 0; i < assetIds.length; i += 500) {
    const slice = assetIds.slice(i, i + 500);
    const found = db
      .prepare(
        `SELECT a.id, a.current_version_id AS v FROM assets a
         WHERE a.library_id = ? AND a.filed_roll = ? AND a.current_version_id IS NOT NULL
           AND a.id IN (${slice.map(() => "?").join(",")})
           AND a.id NOT IN (SELECT asset_id FROM collection_items WHERE collection_id IN ${ROLL_SUBTREE})`,
      )
      .all(libraryId, oldRoll, ...slice, libraryId, oldRoll) as { id: string; v: string }[];
    rows.push(...found);
  }
  if (!rows.length) return;
  const clear = db.prepare("UPDATE assets SET filed_roll = NULL, roll = NULL WHERE id = ?");
  inRollTx(db, () => {
    for (const r of rows) {
      clear.run(r.id);
      sortRoll(db, r.v);
    }
  });
}

/** Re-sorts videos in `collectionId` and its subfolders whose roll was inherited from `oldRoll` once moved out of that roll folder. */
export function unfileFolderRoll(db: DatabaseSync, libraryId: string, collectionId: string, oldRoll: Roll): void {
  const rows = db
    .prepare(
      `WITH RECURSIVE sub(id) AS (
         SELECT id FROM collections WHERE id = ? AND library_id = ?
         UNION SELECT k.id FROM collections k JOIN sub ON k.parent_id = sub.id
       )
       SELECT DISTINCT a.id, a.current_version_id AS v FROM collection_items i JOIN assets a ON a.id = i.asset_id
       WHERE i.collection_id IN (SELECT id FROM sub) AND a.library_id = ? AND a.filed_roll = ? AND a.current_version_id IS NOT NULL
         AND a.id NOT IN (SELECT asset_id FROM collection_items WHERE collection_id IN ${ROLL_SUBTREE})`,
    )
    .all(collectionId, libraryId, libraryId, oldRoll, libraryId, oldRoll) as { id: string; v: string }[];
  if (!rows.length) return;
  const clear = db.prepare("UPDATE assets SET filed_roll = NULL, roll = NULL WHERE id = ?");
  inRollTx(db, () => {
    for (const r of rows) {
      clear.run(r.id);
      sortRoll(db, r.v);
    }
  });
}

/** The roll a saved search's stored query lists when it is a roll and nothing else (the A-roll and B-roll folders). */
export function rollOf(query: string | null | undefined): Roll | null {
  const q = query ? (JSON.parse(query) as Record<string, unknown>) : null;
  return q && Object.keys(q).length === 1 && (q.roll === "a" || q.roll === "b") ? q.roll : null;
}

/**
 * Files an asset for good: a video as a roll (the AI Editor's footage, a clip put in the A-roll folder; never finished
 * work), or anything as "none" (a finished file saved into the library). No sort changes it.
 */
export function fileRoll(db: DatabaseSync, assetId: string, filed: Filed, inherited?: string): void {
  if (filed === "none") db.prepare("UPDATE assets SET filed_roll = 'none', roll = NULL WHERE id = ?").run(assetId);
  else if (!inReview(assetId)) db.prepare(`UPDATE assets AS a SET filed_roll = ?, roll = ?, inherited_roll = ? WHERE a.id = ? AND a.kind = 'video' AND NOT ${FINISHED}`).run(filed, filed, inherited ?? null, assetId);
}

type RollCard = Pick<AssetCard, "kind" | "roll" | "state" | "durationS" | "width" | "finished">;

/** Cards counted: A-roll, B-roll, clips still being sorted (raw video not failed, before its probe or with a picture), other files. */
export function rollCount(cards: RollCard[]): { a: number; b: number; left: number; other: number } {
  const a = cards.filter((c) => c.roll === "a").length;
  const b = cards.filter((c) => c.roll === "b").length;
  const left = cards.filter((c) => c.kind === "video" && !c.roll && !c.finished && c.state !== "failed" && (!c.durationS || !!c.width)).length;
  return { a, b, left, other: cards.length - a - b - left };
}

/** The one line that tells a person what was added: "12 clips added: 3 A-roll, 9 B-roll". */
export function rollLine(cards: RollCard[]): string {
  const { a, b, left, other } = rollCount(cards);
  const clips = a + b + left;
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  if (!clips) return `${n(other, "file", "files")} added`;
  const parts = left === clips ? ["still being sorted into A-roll and B-roll"] : [a && `${a} A-roll`, b && `${b} B-roll`, left && `${left} still being sorted`].filter(Boolean);
  return `${n(clips, "clip", "clips")} added: ${parts.join(", ")}${other ? `. ${n(other, "other file", "other files")} added too` : ""}`;
}
