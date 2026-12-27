import { uploadWorkCurrent } from "./upload-work";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { env, serverKind } from "../lib/env";
import { libraryChanged } from "./access";
import { emitEvent } from "../lib/events";
import { ON_ORIGINAL } from "./blur-mirror";
import { blobs, fileProxy, isBlurred, keepsOnlyOriginals, libraryDb, libraryProxyQuality, librarySetting, makesProxyOf, proxiesInCloud, sendUpload, versionUpload } from "./db";
import { DESCRIBE_LABEL, describeFromLines, describeSlot, describeVersion, workspaceIdOf } from "./describe";
import { canEmbed, embedRoute, embedVersion, startEmbedCatchUp } from "./embed";
import { paceMetricKey, recordEstimateSample } from "./estimate";
import { fingerprint } from "./fingerprint";
import { invalidatePhashIndex } from "./similar";
import { claimJob, defer, enqueueJob, extendLease, finishJob, firstClips, graceHeld, isAwayLine, parkJob, requeueExpired, NOT_TRASHED, takingClips, wakeBudgetStops, WAITS_FOR_COMPUTER, WAITS_FOR_SERVER, type JobRow } from "./jobs";
import { ModelNotReady } from "../lib/device-transcribe";
import { ComputerOff } from "../lib/computer-transcribe";
import { AiProviderError } from "../ai-complete";
import { MacClaudeError, tallyInto, usageIn, wakeEditorPolls, type Tally } from "../lib/mac-claude";
import { limitLine } from "../../contracts/plans";
import { hostsOriginals, hostsProxies, SOUNDS } from "../../contracts/library";
import { tagSoundType } from "./sfx-type";
import { farApart, isUnplayable, makeProxy, needsProxy, wantsProxy } from "./media/proxy";
import { storeDerivedFiles } from "./derived-files";
import { makeSprite, OLD_CELL, strayStrip, watchedAspect } from "./media/sprite";
import { looksLikeSong, mayHaveAudio, probe, type ProbeSummary } from "./media/probe";
import { placeUnplaced } from "./media/probe";
import { makeThumb } from "./media/thumb";
import { makeWave } from "./media/wave";
import { askVersionIn, keySound, NeedsKey, reconcileTranscribeAsks, transcribeVersion, versionRoute } from "./transcribe";
import { sortAfter, sortRoll, sortUnsorted } from "./roll";
import { resumeSmartSorts } from "./smart";
import { LOOK_LABEL, lookAllowed, lookFromSheets, lookVersion, MAC_WAITS, needLookRoute, NO_ACCESS, queueLook, sweepLook } from "./shots";
import { dropLeftCopies, onTheirMac, takeMacSheets, takeWatchCopy } from "./mac-look";
import { askedWatch, storeTimeline, sweepWatch, wantsWatch, watchAfter } from "./timeline";
import { picturesHere, sheetPictures, startPictureCatchUp, wakePictures } from "./pictures";
import { organizeOnProbe, refileAllShoots, rereadUploadedDates } from "./organize";
import { dropMacFrames, macFrames } from "./on-mac";
import { FINISHED } from "./query";
import { backfillQuick, fillQuick } from "./locate";
import { draining } from "../server-update";
import { backfillRoots } from "./places";
import { backfillSoundKinds, listen, settleSoundKind } from "./sound-kind";
import { copiesWake } from "./copies";
import { libraryWorkspace, readServerWork, serverWeight, serverWorks } from "../work/server-work";
import { SERVER_PROXY_SQL, STORED_ORIGINAL_SQL } from "./availability";
import { isOnline, listDevices } from "../lib/devices";
import { sha256File } from "../lib/uploads";
import { pinCache, unpinCache } from "./storage/cache";
import { onWorkerWake, wakeWorker } from "./wake";

export { wakeWorker };

/**
 * The library's worker (tasks/media-library-plan.md, section 5): the queue runs in lanes (LANES), several at once where
 * the work is someone else's computer (a transcription service, the person's AI). probe runs first and queues thumb,
 * wave, when the browser cannot play the file proxy, and for a video its strip of frames (sprite, from the proxy when
 * there is one). A version is `ready` once its probe and its derivatives (thumb
 * for video, wave) exist. Derivatives are written to scratch, then moved into the blob store.
 *
 * The order is what a person sees (nextJob): every clip in, a picture for each, then the slow steps. A lane takes its
 * kinds in the order LANES lists them (all lighter copies before the duplicate checks), oldest first within a kind; a
 * library's slow steps wait while one of its pictures can run or its watch folders are handing clips over; a clip the
 * person opened (prepareFirst) goes before the others, its picture among the pictures and its slow steps after them.
 */

export const WORKER_IDLE_MS = 30_000;
const IDLE_MS = WORKER_IDLE_MS;
const LEASE_S = 300;

/**
 * Jobs at once, per lane. Pictures: one, apart from the files, so a card's picture never waits for a proxy that already
 * started (its decoder runs in a line of its own, media/run.ts). Files: one, since the decoder has its own server-wide limit.
 * The other lanes mostly wait on someone else's service, so they are wide: a big library on a key would otherwise take
 * days. Transcripts: a key's service takes many, and on this computer they never overlap anyway (device-transcribe.ts).
 * AI: on an AI provider the descriptions take its background slots (describe.ts describeSlot) and the rest wait in the
 * queue; an API key takes all sixteen. Shot descriptions: eight videos at a time, apart from the descriptions, so a long
 * video's calls never hold a clip's description back; their AI calls run side by side, at most BACKGROUND_SLOTS at once
 * per account on an AI provider (the background requests its computer runs; more only queue there) and LOOK_KEY_CALLS
 * on the account's own key (shots.ts callsAtOnce). A look waiting for a Mac to read its file holds no place here (mac-look.ts). Its picture read takes the one decoder slot in one go, a twentieth of a proxy's time or less: a
 * 20-minute 720p file in 8 to 48 s (the computer idle to busy; 59 s for 1080p at 60 fps), a real 45-minute one in 41 s
 * (171 s on one thread). Its sheets are runs of under 2 s each (7.8 s a sheet on a heavy 720p file), so other work
 * gets the slot in between.
 * ponytail: fixed sizes; per-key rate limits (429s back off and retry) would say how far an API key can go; a 3-hour
 * original holds the slot about 9 minutes: read it in pieces if that ever holds a proxy up
 */
export const LANES = [
  { name: "pictures", kinds: ["probe", "thumb", "wave"], size: 1 },
  { name: "files", kinds: ["proxy", "sprite", "fingerprint"], size: 1 },
  { name: "transcripts", kinds: ["transcribe"], size: 8 },
  { name: "ai", kinds: ["describe", "embed"], size: 16 },
  { name: "looks", kinds: ["look"], size: 8 },
] as const;

/** A card's own steps: they run before anything else, in any library. */
export const PICTURES: string[] = [...LANES[0].kinds];

/** Extras: a failure leaves the version playable. Only the files it is shown with fail it. */
const EXTRA = new Set(["transcribe", "describe", "look", "fingerprint", "embed", "sprite"]);
/** The steps that ask the person's AI: a usage limit or a Mac that is off holds them, never fails them. */
const ON_AI = ["describe", "look"];

const scratch = () => process.env.LIBRARY_SCRATCH_DIR || path.join(env.dataDir, "library", "scratch");

interface VersionRow {
  id: string;
  library_id: string;
  kind: string;
  title: string;
  source_key: string;
  source_path: string | null;
  sha256: string;
  probe: string | null;
  mac_path: string | null;
  from_path: string | null;
}

/** Seconds a describe or a look should wait before it tries again, or 0 when its error is a real failure. */
function waitFor(e: unknown): number {
  const under = e instanceof AiProviderError && e.cause ? e.cause : e;
  // the plan's limit: until it opens again when the limit says when (a weekly one is days away: asking every 15
  // minutes starts the person's AI some 200 times for nothing), else in 15 minutes
  if (under instanceof MacClaudeError && under.kind === "limit") {
    const until = under.limited?.until;
    return until && until > Date.now() ? Math.ceil((until - Date.now()) / 1000) : 15 * 60;
  }
  if (under instanceof MacClaudeError && under.kind === "unclaimed") return 5 * 60;
  return e instanceof AiProviderError && e.code === "RATE_LIMIT" ? 60 : 0;
}

const MODEL_RETRY_S = 60;
/** What the clip says while its transcript waits for the speech model (shown in its panel). */
export const MODEL_WAITS = "Waiting for the speech model to download";

/** How a description held for the plan's limit is known (limitLine's words, contracts/plans.ts). */
export const LIMIT_LIKE = "%limit is reached%";

const isLimit = (e: unknown) => {
  const under = e instanceof AiProviderError && e.cause ? e.cause : e;
  return under instanceof MacClaudeError && under.kind === "limit";
};

const isTimeout = (e: unknown): boolean => {
  for (let x: unknown = e, depth = 0; x && depth < 5; x = (x as { cause?: unknown }).cause, depth++) {
    if (x instanceof MacClaudeError && x.kind === "timeout") return true;
  }
  return false;
};

/**
 * The plan's limit is reached: every description and shot description queued for the same account waits with it,
 * saying why (the progress bar shows it, estimate.ts), instead of each one asking the closed plan. The first to run
 * after `until` asks again.
 */
export function holdForLimit(db: ReturnType<typeof libraryDb>, actor: string | null, why: string, until: number): void {
  db.prepare("UPDATE jobs SET error = ?, run_after = MAX(run_after, ?) WHERE kind IN ('describe', 'look') AND state = 'queued' AND actor IS ?").run(why, until, actor);
}

const marks = (a: readonly unknown[]) => a.map(() => "?").join(",");

/**
 * The job a lane of `kinds` runs next (the order above). A picture that waits for its retry holds nothing back. A
 * description waits while its clip's transcript is still to come, since it reads what is said.
 * ponytail: sorts every queued job of the lane's kinds per claim; fine to tens of thousands, an index on (state, kind) past that
 */
export function nextJob(db: ReturnType<typeof libraryDb>, now: number, kinds: readonly string[], skip: readonly number[] = []): number | null {
  const held = [
    ...takingClips,
    ...(db
      // a picture step left waiting for a computer (leftToComputers) holds nothing back: nothing here runs it
      .prepare(`SELECT DISTINCT library_id FROM jobs j WHERE kind IN (${marks(PICTURES)}) AND (state = 'running' OR (state = 'queued' AND run_after <= ? AND IFNULL(error, '') NOT IN (?, ?) AND ${NOT_TRASHED}))`)
      .all(...PICTURES, now, WAITS_FOR_COMPUTER, WAITS_FOR_SERVER) as { library_id: string }[]).map((r) => r.library_id),
  ];
  const first = firstClips();
  // an opened clip's own picture goes before the other pictures, and its slow steps (a 4K proxy takes as long as many
  // pictures) before the other slow steps: never before another clip's picture
  const row = db
    .prepare(
      `SELECT id FROM jobs j WHERE state = 'queued' AND run_after <= ? AND kind IN (${marks(kinds)}) ${skip.length ? "AND id NOT IN (SELECT value FROM json_each(?))" : ""} AND ${NOT_TRASHED}
         AND (kind IN (${marks(PICTURES)}) OR library_id NOT IN (${marks(held)}))
         AND NOT (kind = 'describe' AND EXISTS (SELECT 1 FROM jobs t WHERE t.version_id = j.version_id AND t.kind = 'transcribe' AND t.state IN ('queued', 'running')))
       ORDER BY kind IN (${marks(PICTURES)}) DESC, version_id IN (${marks(first)}) DESC, CASE kind ${kinds.map((_, i) => `WHEN ? THEN ${i}`).join(" ")} END, id LIMIT 1`,
    )
    .get(now, ...kinds, ...(skip.length ? [JSON.stringify(skip)] : []), ...PICTURES, ...held, ...PICTURES, ...first, ...kinds) as { id: number } | undefined;
  return row?.id ?? null;
}

/**
 * A description got through: the plan answers again (its limit was raised, or another AI answers now), so the ones held
 * for its limit are work again at once, not at the reset they were held for (estimate.ts progress).
 */
export function releaseLimit(db: ReturnType<typeof libraryDb>, actor: string | null): void {
  db.prepare("UPDATE jobs SET error = NULL, run_after = 0 WHERE kind IN ('describe', 'look') AND state = 'queued' AND actor IS ? AND error LIKE ?").run(actor, LIMIT_LIKE);
}

// this computer's transcripts and search entries run one at a time (lib/device-transcribe.ts, lib/device-embed.ts: the
// one line every decoder runs in): the next is claimed when the one before ends, so a clip is "running" (its card and the
// step line say Transcribing, Adding to search) only while it really is; while one runs, the lane looks past queued
// on-device jobs so key-based jobs behind them (e.g. another account's) still run
let onDevice = 0;
const isJobOnThisComputer = (kind: string, actor: string | null, versionId: string) => {
  try {
    if (kind === "transcribe") return versionRoute(actor, versionId).provider === "device";
    if (kind === "embed") return "device" in embedRoute(actor);
  } catch {
    // no route: it parks as needs_key when it runs
  }
  return false;
};
const onThisComputer = (db: ReturnType<typeof libraryDb>, id: number) => {
  const j = db.prepare("SELECT kind, actor, version_id FROM jobs WHERE id = ?").get(id) as { kind: string; actor: string | null; version_id: string } | undefined;
  return !!j && isJobOnThisComputer(j.kind, j.actor, j.version_id);
};
function busyDeviceJobs(db: ReturnType<typeof libraryDb>, now: number, kinds: readonly string[]): number[] {
  if (onDevice <= 0) return [];
  const check = kinds.filter((k) => k === "transcribe" || k === "embed");
  if (!check.length) return [];
  const rows = db
    .prepare(`SELECT id, kind, actor, version_id FROM jobs WHERE state = 'queued' AND run_after <= ? AND kind IN (${marks(check)})`)
    .all(now, ...check) as { id: number; kind: string; actor: string | null; version_id: string }[];
  const embedCache = new Map<string, boolean>();
  const transcribeCache = new Map<string, boolean>();
  const skip: number[] = [];
  for (const r of rows) {
    const k = r.actor ?? "";
    let dev: boolean;
    if (r.kind === "embed") {
      let c = embedCache.get(k);
      if (c === undefined) embedCache.set(k, (c = isJobOnThisComputer(r.kind, r.actor, r.version_id)));
      dev = c;
    } else if (askVersionIn.has(r.version_id)) {
      dev = isJobOnThisComputer(r.kind, r.actor, r.version_id);
    } else {
      let c = transcribeCache.get(k);
      if (c === undefined) transcribeCache.set(k, (c = isJobOnThisComputer(r.kind, r.actor, r.version_id)));
      dev = c;
    }
    if (dev) skip.push(r.id);
  }
  return skip;
}

/** The jobs this server runs, with the claim each was taken under (a late write under an older claim changes nothing). */
const running = new Map<number, string | null>();
/** Jobs this server is running: an update waits for them (/api/health, server-update.ts draining). */
export const libraryJobsAtRisk = (): number => running.size;

/**
 * The library jobs one of the uploader's own computers takes (api/work/library-package.ts sets `test`): this server's
 * loop leaves them alone while one can. Unset (a server without the work road), the server runs every job as before.
 */
export interface WaitClass {
  wait: "queued" | "offline" | "stuck" | "needs" | "set" | "cannot";
  reason?: string;
  href?: string;
  device?: string;
  devices?: string[];
  actor: string | null;
}

export interface WaitSnapshot {
  at: number;
  byJob: Map<number, WaitClass>;
  queuedIds: number[];
  waitingIds: number[];
  queuedLookIds: number[];
  queuedLookVersions: string[];
}

export const leaveToComputers: {
  kinds: readonly string[];
  test?: (job: JobRow) => boolean;
  line?: (job: JobRow) => string | undefined;
  status?: (libraryId: string, now?: number) => WaitSnapshot;
} = { kinds: [] };

/**
 * The jobs that read video or sound (design 2.1, local-first plan D7): this server runs them only where its video work
 * is on (work/server-work.ts); else one of the uploader's computers does (work/library-package.ts), or they wait. A file
 * indexed on a Mac decodes nothing here (its description and shot descriptions read what the Mac sent).
 */
export const DECODES: readonly string[] = ["probe", "thumb", "wave", "proxy", "sprite", "fingerprint", "transcribe", "describe", "look"];

export { WAITS_FOR_COMPUTER, WAITS_FOR_SERVER };

/**
 * A step that decodes nothing here even where video work is off (run): a look a Mac of theirs reads (it waits for that
 * Mac, saying so), a description written again from the words a clip has, or a transcript on a computer's speech model
 * (that computer cuts the sound from its own copy, transcribe.ts ownSound).
 */
const readsNoPicture = (j: JobRow): boolean =>
  (j.kind === "look" && onTheirMac(j.version_id ?? "", j.actor)) || (j.kind === "describe" && described(j.version_id ?? "")) || (j.kind === "transcribe" && onComputerModel(j));

const onComputerModel = (j: JobRow): boolean => {
  try {
    return versionRoute(j.actor, j.version_id ?? "").provider === "computer";
  } catch {
    return false; // no route: it parks as needs_key when it runs
  }
};

/**
 * Whether this server's lane leaves `j` to a computer now (`"computer"`) or leaves it waiting while video work is off
 * (`"wait"`), with no database write. `false` when the lane runs it here. `"send"` is always left (no lane runs it).
 */
export function leftHere(j: JobRow & { source_key?: string | null }): "computer" | "wait" | false {
  if (j.kind === "send") return "computer";
  const test = leaveToComputers.test;
  if (test && leaveToComputers.kinds.includes(j.kind) && test(j)) return "computer";
  const sourceKey =
    j.source_key !== undefined
      ? j.source_key
      : ((libraryDb().prepare("SELECT source_key FROM asset_versions WHERE id = ?").get(j.version_id ?? "") as { source_key: string | null } | undefined)?.source_key ?? null);
  if (DECODES.includes(j.kind) && (sourceKey?.startsWith("mac:") ? j.kind === "proxy" : !(serverWorks(libraryWorkspace(j.library_id), j.actor) && serverWeight(j.actor) > 0)) && !readsNoPicture(j)) {
    return "wait";
  }
  return false;
}

/**
 * Each queued job's answer from leftHere and when it was worked out. Working it out reads the clip, the uploader's
 * folders and every one of their computers; every lane loop asked again for up to 500 jobs every 2 s, which with a few
 * hundred jobs waiting for a computer held the server's only thread at 100% (2026-11-26). A job is placed again after
 * PLACE_MS (a clip that changed); every job at once when a computer comes or goes or Server's video work changes; a job
 * not placed yet at once.
 */
const placed = new Map<string, { how: ReturnType<typeof leftHere>; at: number }>();
let placedFor = "";
/** What every place hangs on: the computers online and Server's video work. */
const placesHangOn = () => `${listDevices((d) => isOnline(d.id)).map((d) => d.id).sort().join(",")}|${JSON.stringify(readServerWork())}`;
export const PLACE_MS = 15_000;
/** Forget every job's place (tests that change a computer or a setting between ticks). */
export const forgetPlaces = () => placed.clear();

/** The queued jobs of `kinds` this server leaves to a computer now, or leaves waiting while its video work is off. */
function leftToComputers(db: ReturnType<typeof libraryDb>, now: number, kinds: readonly string[]): number[] {
  const test = leaveToComputers.test;
  const on = test ? kinds.filter((k) => leaveToComputers.kinds.includes(k)) : [];
  const decodes = kinds.filter((k) => DECODES.includes(k));
  const all = [...new Set([...on, ...decodes])];
  if (!all.length) return [];
  const out: number[] = [];
  const world = placesHangOn();
  if (world !== placedFor) {
    placed.clear();
    placedFor = world;
  }
  const stmt = db.prepare(
    `SELECT j.*, v.source_key FROM jobs j LEFT JOIN asset_versions v ON v.id = j.version_id
     WHERE j.state = 'queued' AND j.run_after <= ? AND j.kind IN (${marks(all)}) AND j.id > ? ORDER BY j.id LIMIT 500`,
  );
  for (let after = 0; ; ) {
    const queued = stmt.all(now, ...all, after) as unknown as (JobRow & { source_key: string | null })[];
    if (!queued.length) break;
    for (const j of queued) {
      // by id, kind and clip: an id SQLite gives again after a delete is another job
      const key = `${j.id}:${j.kind}:${j.version_id}`;
      const known = placed.get(key);
      if (known && now - known.at < PLACE_MS) {
        if (known.how) out.push(j.id);
        continue;
      }
      const how = (on.includes(j.kind) || decodes.includes(j.kind)) && leftHere(j);
      placed.set(key, { how, at: now });
      if (how === "computer") {
        // a computer can take it now: its old "waits for" line goes, or the Activity counts it as away until a claim
        if (isAwayLine(j.error))
          db.prepare("UPDATE jobs SET error = NULL WHERE id = ?").run(j.id);
        out.push(j.id);
      }
      // a team proxy of a file only a computer has waits for that computer whatever the switch: this server has no bytes to read
      else if (how === "wait") {
        out.push(j.id);
        // which computers can read its folder, when that says more than "one of your computers" (library-package.ts libraryWaitLine)
        const line = leaveToComputers.kinds.includes(j.kind) ? (leaveToComputers.line?.(j) ?? WAITS_FOR_COMPUTER) : WAITS_FOR_SERVER;
        if (j.error !== line) db.prepare("UPDATE jobs SET error = ? WHERE id = ?").run(line, j.id);
      }
    }
    if (queued.length < 500) break;
    after = queued.at(-1)!.id;
  }
  // jobs that ran or left the queue: their places go once they are old
  if (placed.size > 5000) for (const [key, p] of placed) if (now - p.at >= PLACE_MS) placed.delete(key);
  return out;
}

/** The app is stopping (an update, Quit): the jobs this server runs go back in the queue at once, the try not counted. */
export function releaseRunningJobs(now = Date.now()): void {
  for (const [id, claim] of running) defer(libraryDb(), id, 0, now, "jobs", claim);
}

/** The month this server last woke budget-parked jobs in (tick). */
let budgetMonth = "";

/** Persists learned pace, lookPace, and AI cost samples for a completed library job without GET-path disk writes. */
export function recordJobEstimateSamples(
  db: ReturnType<typeof libraryDb>,
  job: Pick<JobRow, "id" | "kind" | "version_id" | "claim_id">,
  byLabel?: Record<string, { calls: number; costUsd: number }> | null,
): void {
  if (job.kind === "send") return;
  const finished = db
    .prepare("SELECT started_at, done_at FROM jobs WHERE id = ? AND state = 'done' AND claim_id IS ?")
    .get(job.id, job.claim_id ?? null) as { started_at: number | null; done_at: number | null } | undefined;
  if (!finished || finished.started_at === null || finished.done_at === null || finished.done_at < finished.started_at) return;

  const { started_at: startedAt, done_at: doneAt } = finished;
  const version = job.version_id
    ? (db.prepare("SELECT blurred_of, json_extract(probe, '$.duration') AS duration FROM asset_versions WHERE id = ?").get(job.version_id) as
        | { blurred_of: string | null; duration: number | null }
        | undefined)
    : undefined;
  const blurred = !!version?.blurred_of;

  if (!blurred || !ON_ORIGINAL.has(job.kind)) {
    if (job.kind === "look") {
      if (!blurred && typeof version?.duration === "number" && version.duration > 0) {
        recordEstimateSample({ type: "lookPace", secondsPerVideoSecond: (doneAt - startedAt) / 1000 / version.duration });
      }
    } else if (job.kind === "transcribe") {
      const tr = job.version_id
        ? (db.prepare("SELECT provider FROM transcripts WHERE version_id = ?").get(job.version_id) as { provider: string } | undefined)
        : undefined;
      if (tr?.provider) {
        const serial = tr.provider === "device" || tr.provider === "computer";
        let from = startedAt;
        if (serial) {
          const prev = db
            .prepare(
              `SELECT MAX(j.done_at) AS prev FROM jobs j
               JOIN transcripts t ON t.version_id = j.version_id
               JOIN asset_versions bv ON bv.id = j.version_id
               WHERE j.kind = 'transcribe' AND j.state = 'done' AND j.id != ? AND j.done_at <= ? AND t.provider = ?
                 AND bv.blurred_of IS NULL`,
            )
            .get(job.id, doneAt, tr.provider) as { prev: number | null } | undefined;
          from = Math.max(startedAt, prev?.prev ?? 0);
        }
        if (doneAt >= from) {
          recordEstimateSample({
            type: "pace",
            key: paceMetricKey("transcribe", { table: "transcripts", provider: tr.provider }, serial),
            seconds: (doneAt - from) / 1000,
          });
        }
      }
    } else if (job.kind === "describe") {
      const desc = job.version_id
        ? (db.prepare("SELECT provider FROM descriptions WHERE version_id = ? AND source = 'ai'").get(job.version_id) as { provider: string | null } | undefined)
        : undefined;
      if (desc?.provider) {
        const api = desc.provider === "anthropic";
        recordEstimateSample({
          type: "pace",
          key: paceMetricKey("describe", { table: "descriptions", provider: "anthropic", not: !api }),
          seconds: (doneAt - startedAt) / 1000,
        });
      }
    } else {
      recordEstimateSample({
        type: "pace",
        key: paceMetricKey(job.kind),
        seconds: (doneAt - startedAt) / 1000,
      });
    }
  }

  if (byLabel && (job.kind === "describe" || job.kind === "look")) {
    const labels = job.kind === "describe" ? [DESCRIBE_LABEL, `${DESCRIBE_LABEL} (API)`] : [LOOK_LABEL, `${LOOK_LABEL} (API)`];
    for (const label of labels) {
      const entry = byLabel[label];
      if (entry && entry.calls > 0 && Number.isFinite(entry.costUsd) && entry.costUsd >= 0) {
        recordEstimateSample({ type: "cost", label, usd: entry.costUsd / entry.calls });
      }
    }
  }
}

/** A computer may have gone away while processing here was off. Reclaim only unclaimed, server-readable looks. */
function reclaimLooks(db: ReturnType<typeof libraryDb>): boolean {
  const waiting = `FROM jobs j JOIN asset_versions v ON v.id = j.version_id
    WHERE j.kind = 'look' AND j.state = 'needs_key' AND j.error = ? AND v.source_key NOT LIKE 'mac:%'
      AND ${NOT_TRASHED} AND (${STORED_ORIGINAL_SQL} OR ${SERVER_PROXY_SQL})`;
  const group = firstForServer(db.prepare(`SELECT DISTINCT j.library_id, j.actor AS created_by ${waiting}`)
    .all(MAC_WAITS) as { library_id: string; created_by: string | null }[]);
  if (!group) return false;
  const result = db.prepare(`UPDATE jobs SET state = 'queued', attempts = MAX(attempts - 1, 0), error = NULL, run_after = 0
    WHERE id IN (SELECT j.id ${waiting} AND j.library_id = ? AND j.actor IS ?)`)
    .run(MAC_WAITS, group.library_id, group.created_by);
  if (result.changes) libraryChanged(group.library_id);
  return !!result.changes;
}

/** Runs one queued job (of `kinds`, when given), if there is one. Returns false when there is none. */
export async function tick(now = Date.now(), kinds: readonly string[] = LANES.flatMap((l) => l.kinds)): Promise<boolean> {
  const db = libraryDb();
  requeueExpired(db, now);
  // a new month (or this server's first tick) starts every key's budget again: what a spent one parked tries again
  const month = new Date(now).toISOString().slice(0, 7);
  if (month !== budgetMonth) {
    budgetMonth = month;
    wakeBudgetStops(db);
  }
  const skip = leftToComputers(db, now, kinds);
  if (onDevice > 0) skip.push(...busyDeviceJobs(db, now, kinds));
  const id = nextJob(db, now, kinds, skip);
  if (id === null && kinds.includes("look")) return reclaimLooks(db);
  const device = id !== null && onThisComputer(db, id);
  if (device && onDevice > 0) return false;
  const job = id === null ? null : claimJob(db, LEASE_S, now, "jobs", kinds, id);
  if (!job) return false;
  if (device) onDevice++;
  // on a connected AI, two descriptions at a time: the others wait in the queue (describe.ts describeSlot)
  const release = job.kind === "describe" ? describeSlot(job.actor) : () => {};
  if (!release) {
    defer(db, job.id, 10, now, "jobs", job.claim_id);
    return false;
  }
  running.set(job.id, job.claim_id ?? null);
  // a slow step starts: the open pages say which clip it is on (a picture is over before they would ask)
  if (!PICTURES.includes(job.kind)) libraryChanged(job.library_id);
  // a job waiting its turn (the Mac's AI, this computer's transcriber) keeps its lease, so no second copy starts
  const beat = setInterval(() => extendLease(db, job.id, LEASE_S, undefined, "jobs", job.claim_id), 60_000);
  beat.unref();
  try {
    // a job runs in no request: its AI calls count under its library's workspace (Settings → Usage)
    const workspace = ON_AI.includes(job.kind) ? await workspaceIdOf(db, job.version_id ?? "").catch(() => undefined) : undefined;
    const sink: Tally | undefined = ON_AI.includes(job.kind) ? { calls: 0, tokens: 0, costUsd: 0, byLabel: {} } : undefined;
    await usageIn(workspace, () => (sink ? tallyInto(sink, () => run(job)) : run(job)));
    finishJob(db, job.id, true, undefined, Math.max(now, Date.now()), "jobs", job.claim_id); // its end, so done_at - started_at is how long it took
    try {
      recordJobEstimateSamples(db, job, sink?.byLabel);
    } catch {
      // estimate sample persistence is best-effort
    }
    if (ON_AI.includes(job.kind)) releaseLimit(db, job.actor);
  } catch (e) {
    if (e instanceof NeedsKey) {
      parkJob(db, job.id, e.message, "jobs", job.claim_id);
      // a timeline asked for goes with a look that parks (the person asks again), not one waiting for its Mac to read it
      if (job.kind === "look" && e.message !== MAC_WAITS) askedWatch.delete(job.version_id ?? "");
      return true;
    }
    // a description that met the plan's usage limit, a rate limit or a Mac that is off waits for it, never fails: a
    // big drop would otherwise end in hundreds of failed cards
    // a transcript whose speech model did not download (a weak connection) waits a minute and tries again, saying why:
    // the clip did not fail, and what came in whole is kept (lib/device-transcribe.ts)
    // one made on the person's computer waits for one with its model to be on, saying so
    const wait = ON_AI.includes(job.kind) ? waitFor(e) : e instanceof ModelNotReady || e instanceof ComputerOff ? MODEL_RETRY_S : 0;
    if (wait) {
      defer(db, job.id, wait, undefined, "jobs", job.claim_id);
      if (isLimit(e)) holdForLimit(db, job.actor, limitLine((e as Error).message), Date.now() + wait * 1000);
      if (e instanceof ModelNotReady || e instanceof ComputerOff) db.prepare("UPDATE jobs SET error = ? WHERE id = ?").run(e instanceof ComputerOff ? e.message : MODEL_WAITS, job.id);
      return true;
    }
    finishJob(db, job.id, false, e instanceof Error ? e.message : String(e), Math.max(now, Date.now()), "jobs", job.claim_id, isTimeout(e));
    const after = db.prepare("SELECT state FROM jobs WHERE id = ?").get(job.id) as { state: string } | undefined; // gone when the clip was removed meanwhile
    if (after?.state === "failed" && !EXTRA.has(job.kind)) db.prepare("UPDATE asset_versions SET state = 'failed' WHERE id = ?").run(job.version_id);
    if (job.kind === "look" && after?.state !== "queued") askedWatch.delete(job.version_id ?? ""); // tried again: the ask waits for that try
  } finally {
    running.delete(job.id);
    if (device) onDevice--;
    clearInterval(beat);
    release();
    await dropOriginal(job.version_id ?? "").catch((e: unknown) => console.error("[library] dropping an original:", e));
    sortAfter(job); // A-roll or B-roll, again with what this job added (roll.ts)
    libraryChanged(job.library_id); // a picture, a transcript or the card's state: the open pages refetch
  }
  return true;
}

/** Starts every lane's loops; the returned function stops them after their current jobs. */
export function startLibraryWorker(): () => void {
  let stopped = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const loopWakers = new Set<() => void>();
  graceHeld(libraryDb(), LEASE_S); // before the first tick's requeueExpired: a restart costs a computer's job no try
  reconcileTranscribeAsks(libraryDb());
  const stopCatchUp = startEmbedCatchUp();
  const stopPictures = startPictureCatchUp();
  // a minute in, when the process before this one is gone (a deploy's reload overlaps the two): the timeline copies it left
  setTimeout(() => void dropLeftCopies().catch((e: unknown) => console.error("[library] left copies:", e)), 60_000).unref();
  void sortUnsorted(); // clips from before A-roll and B-roll, from what they already have
  void resumeSmartSorts().catch((e) => console.error("[library] smart sorts:", e));
  // clips from before the country was kept, from their location tag; then Smart folders by shoot (once: organize.ts refileShoots)
  // the dates first: a video whose date changed is filed by it
  void placeUnplaced().then(() => rereadUploadedDates()).then(() => refileAllShoots()).catch((e) => console.error("[library] shoots:", e));
  for (const lane of LANES)
    for (let i = 0; i < lane.size; i++) {
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let unwake: (() => void) | null = null;
      const loop = async () => {
        if (stopped) return;
        idleTimer = null;
        if (unwake) {
          unwake();
          loopWakers.delete(unwake);
          unwake = null;
        }
        let busy = false;
        try {
          // an update waits for the jobs running here: no new one starts until it is done (server-update.ts)
          if (!draining()) {
            busy = await tick(Date.now(), lane.kinds);
            if (!busy && lane.name === "files") busy = (await backfillSprite()) || (await backfillThumb()) || (await backfillQuick()) || backfillRoots() || (await backfillSoundKinds());
            // shot descriptions as a constant index: a video that has none and no look queued gets one (shots.ts sweepLook);
            // then the timelines (timeline.ts sweepWatch): a done look that wants one is queued again
            if (!busy && lane.name === "looks") busy = (await sweepLook(libraryDb())) || sweepWatch(libraryDb(), (id, actor) => queueLook(libraryDb(), id, actor, true));
          }
        } catch (e) {
          console.error("[library] worker:", e);
        }
        if (stopped) return;
        if (busy) {
          const t = setTimeout(() => {
            timers.delete(t);
            void loop();
          }, 0);
          t.unref();
          timers.add(t);
          idleTimer = t;
        } else {
          const t = setTimeout(() => {
            timers.delete(t);
            void loop();
          }, IDLE_MS);
          t.unref();
          timers.add(t);
          idleTimer = t;
          const wake = () => {
            if (stopped) return;
            if (unwake) {
              unwake();
              loopWakers.delete(unwake);
              unwake = null;
            }
            if (idleTimer) {
              clearTimeout(idleTimer);
              timers.delete(idleTimer);
              idleTimer = null;
            }
            void loop();
          };
          const off = onWorkerWake(wake);
          unwake = off;
          loopWakers.add(off);
        }
      };
      void loop();
    }
  return () => {
    stopped = true;
    for (const off of loopWakers) off();
    loopWakers.clear();
    for (const t of timers) clearTimeout(t);
    timers.clear();
    stopCatchUp();
    stopPictures();
  };
}

/**
 * A video from before strips of frames gets one, once, while the files lane has nothing else to do. It runs here, not
 * through the queue: it never counts as preparing (the library's progress, a card's step), never goes before a new
 * clip's work, and the open pages are not told (the strip shows on the next list). A failure is kept as a failed sprite
 * job, so it is not tried again. Music is never checked for duplicates, so a video with that check is not music. A
 * library in a bucket backfills only from its proxies: its originals would each be a download.
 * ponytail: one clip per idle turn of the lane, newest first; a new upload's probe waits for one strip at most
 */

/** First candidate row whose library and uploader allow server video work (skips disabled workspaces without blocking others). */
function firstForServer<T extends { library_id: string; created_by: string | null }>(rows: T[]): T | undefined {
  const seen = new Map<string, boolean>();
  return rows.find((r) => {
    const key = `${r.library_id}\0${r.created_by ?? ""}`;
    let ok = seen.get(key);
    if (ok === undefined) seen.set(key, (ok = serverWorks(libraryWorkspace(r.library_id), r.created_by) && serverWeight(r.created_by) > 0));
    return ok;
  });
}

export async function backfillSprite(): Promise<boolean> {
  const db = libraryDb();
  const v = firstForServer(
    db
      .prepare(
        `SELECT v.id, a.library_id, v.created_by FROM assets a JOIN asset_versions v ON v.id = a.current_version_id JOIN libraries l ON l.id = a.library_id
         WHERE a.kind = 'video' AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND NOT ${FINISHED} AND v.state = 'ready'
           AND (l.storage_kind = 'local' OR EXISTS (SELECT 1 FROM derivatives x WHERE x.version_id = v.id AND x.kind = 'proxy'))
           AND EXISTS (SELECT 1 FROM jobs f WHERE f.version_id = v.id AND f.kind = 'fingerprint')
           AND NOT EXISTS (SELECT 1 FROM derivatives d WHERE d.version_id = v.id AND d.kind = 'sprite')
           AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.version_id = v.id AND j.kind = 'sprite')
         ORDER BY a.created_at DESC, a.id DESC
         LIMIT 100`,
      )
      .all() as { id: string; library_id: string; created_by: string | null }[],
  );
  if (!v) return backfillStrayStrip();
  const job: JobRow = { id: 0, library_id: v.library_id, version_id: v.id, kind: "sprite", state: "running", attempts: 1, run_after: 0, lease_until: null, actor: v.created_by, error: null };
  try {
    await run(job);
  } catch (e) {
    // named for whoever added the file, as the card picture's is (backfillThumb)
    db.prepare("INSERT OR IGNORE INTO jobs (library_id, version_id, kind, state, attempts, error, actor) VALUES (?, ?, 'sprite', 'failed', 1, ?, ?)").run(
      v.library_id,
      v.id,
      e instanceof Error ? e.message : String(e),
      v.created_by,
    );
  }
  return true;
}

/**
 * A clip on this server's own disk with no card picture gets one, once, the same way: before 2026-11-24 marking a clip Blur
 * faces deleted its card picture, and a clip whose only copy is here has no computer to make it again (on-mac.ts strayStrips
 * covers the rest). A failure is kept as a failed thumb job, so it is not tried again.
 */
export async function backfillThumb(): Promise<boolean> {
  const db = libraryDb();
  const v = firstForServer(
    db
      .prepare(
        `SELECT v.id, a.library_id, v.created_by FROM assets a JOIN asset_versions v ON v.id = a.current_version_id JOIN libraries l ON l.id = a.library_id
         WHERE a.kind IN ('video', 'image') AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND v.state = 'ready'
           AND l.storage_kind = 'local' AND v.source_key NOT LIKE 'mac:%'
           AND NOT EXISTS (SELECT 1 FROM derivatives d WHERE d.version_id = v.id AND d.kind = 'thumb')
           AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.version_id = v.id AND j.kind = 'thumb' AND j.state <> 'done')
         ORDER BY a.created_at DESC, a.id DESC
         LIMIT 100`,
      )
      .all() as { id: string; library_id: string; created_by: string | null }[],
  );
  if (!v) return false;
  const job: JobRow = { id: 0, library_id: v.library_id, version_id: v.id, kind: "thumb", state: "running", attempts: 1, run_after: 0, lease_until: null, actor: v.created_by, error: null };
  try {
    await run(job);
    // a run that made nothing (it returned early) is a failure too, else the lane picks this clip at every idle turn
    if (!db.prepare("SELECT 1 FROM derivatives WHERE version_id = ? AND kind = 'thumb'").get(v.id)) throw new Error("No card picture made");
  } catch (e) {
    // named for whoever added the file: queued again with no name (a computer connecting, made.ts), no computer may take it
    db.prepare(
      `INSERT INTO jobs (library_id, version_id, kind, state, attempts, error, actor) VALUES (?, ?, 'thumb', 'failed', 1, ?, ?)
       ON CONFLICT (version_id, kind) DO UPDATE SET state = 'failed', error = excluded.error, actor = IFNULL(jobs.actor, excluded.actor)`,
    ).run(v.library_id, v.id, e instanceof Error ? e.message : String(e), v.created_by);
  }
  return true;
}

/**
 * Then an old strip (16:9 cuts, no frame size noted) on a clip of another shape, made again once from the copy this
 * server has (its original on this disk, else its proxy), the old one served until the new one lands. An old strip that
 * is the clip's shape, or one that fails to be made again, is noted 160 × 90 and never looked at again. A clip whose
 * only copy is on a computer is that computer's to make (on-mac.ts strayStrips).
 */
async function backfillStrayStrip(): Promise<boolean> {
  const db = libraryDb();
  const v = firstForServer(
    db
      .prepare(
        `SELECT v.id, v.probe, a.library_id, v.created_by FROM assets a JOIN asset_versions v ON v.id = a.current_version_id JOIN libraries l ON l.id = a.library_id
           JOIN derivatives s ON s.version_id = v.id AND s.kind = 'sprite' AND s.cell_w IS NULL
         WHERE a.kind = 'video' AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND v.state = 'ready'
           AND ((l.storage_kind = 'local' AND v.source_key NOT LIKE 'mac:%') OR EXISTS (SELECT 1 FROM derivatives x WHERE x.version_id = v.id AND x.kind = 'proxy'))
         ORDER BY a.created_at DESC, a.id DESC
         LIMIT 100`,
      )
      .all() as { id: string; probe: string | null; library_id: string; created_by: string | null }[],
  );
  if (!v) return false;
  const settle = () => db.prepare("UPDATE derivatives SET cell_w = ?, cell_h = ? WHERE version_id = ? AND kind = 'sprite' AND cell_w IS NULL").run(OLD_CELL.w, OLD_CELL.h, v.id);
  if (!strayStrip(watchedAspect(v.probe))) {
    settle();
    return true;
  }
  try {
    await run({ id: 0, library_id: v.library_id, version_id: v.id, kind: "sprite", state: "running", attempts: 1, run_after: 0, lease_until: null, actor: v.created_by, error: null });
  } catch {
    /* kept as it was, below */
  }
  settle(); // a strip made again has its size noted already; one that failed keeps the old one, once
  return true;
}

/** The steps that read a version's original (the rest read its proxy once there is one, run's lighter). */
const READS_ORIGINAL = ["probe", "thumb", "wave", "proxy", "transcribe"];

/**
 * A video uploaded from a Mac to a library whose upload is "proxies": once its proxy is made and no step that reads the
 * original is queued or running, the original is deleted from the library's store. The version keeps its place on the
 * Mac (mac_path, mac_device: shown as on that Mac, downloads say so) and its source becomes the proxy, so every reader
 * of the source (playback, the AI Editor, Caption Studio, the steps here) reads the proxy from then on. Pictures and
 * sounds have no proxy: they stay as uploaded. Only while the Mac it came from still has a place for it (version_places),
 * so the original is never on no computer at all. True when it dropped one.
 * A browser's original goes at once (the person still has the file); a phone's only once a computer has a verified copy
 * (copies.ts calls this again when one lands).
 */
export async function dropOriginal(versionId: string): Promise<boolean> {
  const db = libraryDb();
  if (db.prepare("SELECT 1 FROM phone_receipts WHERE version_id=?").get(versionId))
    return (await import("./phone")).retirePhoneOriginal(versionId);
  const v = db
    .prepare(
      `SELECT v.source_key, a.library_id, d.storage_key AS proxy FROM asset_versions v JOIN assets a ON a.id = v.asset_id
         JOIN derivatives d ON d.version_id = v.id AND d.kind = 'proxy' AND d.storage_key IS NOT NULL
       WHERE v.id = ? AND a.kind = 'video' AND v.mac_path IS NULL AND v.source_path IS NULL
         AND (
           -- a browser's original (no computer, no phone) is the person's own file: dropped once its proxy is made
           (v.from_path IS NULL AND IFNULL(v.origin, '') != 'phone')
           -- Phone transfers require a matching durable receipt (phone.ts).
           -- a computer's: the computer it came from still holds it, else the original waits on the server
           -- a verified place row (its size, time and fingerprint read there); removal for good needs whereis.ts mayRemoveServerCopy
           OR (v.from_path IS NOT NULL AND EXISTS (SELECT 1 FROM version_places p WHERE p.version_id = v.id AND p.device = v.from_device AND p.kind = 'original' AND p.state = 'verified'))
         )
         AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.version_id = v.id AND j.kind IN (${marks(READS_ORIGINAL)}) AND j.state IN ('queued', 'running'))`,
    )
    .get(versionId, ...READS_ORIGINAL) as { source_key: string; library_id: string; proxy: string } | undefined;
  const upload = sendUpload(versionId);
  if (!v || v.source_key === v.proxy || !hostsProxies(upload) || hostsOriginals(upload)) return false;
  // the rows first: a delete that fails leaves an unread file behind, never a version pointing at nothing
  db.prepare("UPDATE asset_versions SET source_key = ?, mac_path = from_path, mac_device = from_device WHERE id = ?").run(v.proxy, versionId);
  await blobs.delete(v.source_key);
  return true;
}

/**
 * What a probed version gets queued (the probe step, and api/library/derived.ts once a computer sent its probe): only
 * what it does not have yet. A picture, a waveform, a proxy, a strip or a fingerprint a computer made and sent with the
 * upload is never made again here.
 */
export async function afterProbe(
  db: ReturnType<typeof libraryDb>,
  v: Pick<VersionRow, "id" | "library_id" | "kind" | "title" | "source_path" | "from_path">,
  p: ProbeSummary,
  actor: string | null,
  file?: () => Promise<string>,
  skipProxy = false,
): Promise<void> {
  const have = new Set((db.prepare("SELECT kind FROM derivatives WHERE version_id = ?").all(v.id) as { kind: string }[]).map((h) => h.kind));
  const want = (kind: string) => !have.has(kind) && enqueueJob(db, v.library_id, v.id, kind, actor);
  // one added as a song or a sound effect (its tag, routes.ts SOUNDS) is music: a thumbnail and a waveform, no
  // transcript, no description, no search by meaning (each would spend their AI or keys on a song nobody asked about)
  let music =
    !!db.prepare(`SELECT 1 FROM asset_tags t JOIN asset_versions av ON av.asset_id = t.asset_id WHERE av.id = ? AND t.tag IN (${Object.values(SOUNDS).map((s) => `'${s.tag}'`).join(", ")})`).get(v.id);
  // a song nobody said was one (dropped, downloaded): known by its tags or its name, tagged music by the app
  const song = !music && v.kind !== "image" && looksLikeSong(v.title, p);
  if (song) db.prepare("INSERT OR IGNORE INTO asset_tags (asset_id, tag, source) SELECT asset_id, ?, 'ai' FROM asset_versions WHERE id = ?").run(SOUNDS.music.tag, v.id);
  music ||= song;
  // every sound is music or a sound effect (sound-kind.ts); Gemini listens only when nothing else tells, and only to a file here
  const sound = await settleSoundKind(db, v.id, { song, seconds: p.duration, listen: file && librarySetting(v.library_id, "timeline") ? async () => listen(db, v.id, v.library_id, await file(), p.duration, actor) : undefined });
  // a sound effect gets its type from its name and length (sfx-type.ts): no AI, and nothing when it has one already
  if (v.kind === "audio") tagSoundType(db, v.id, v.title, p.duration);
  // a song's album art is a picture, not video: its thumbnail, no duplicate check and no description
  const video = !!p.vcodec && !p.cover;
  if (p.vcodec) want("thumb");
  want("wave");
  // a photo is probed as a one-frame video but shows as itself: no proxy
  // a video uploaded to a library that keeps only proxies gets one whatever the proxy switch says: it is all that stays
  // (a person's own upload under proxies too: the server keeps its proxy, UNIFIED-PRD §4.2)
  const vu = versionUpload(v.id);
  const onlyProxy = v.kind === "video" && hostsProxies(vu) && !hostsOriginals(vu);
  // Originals only keeps no proxy on the server, not even one in a bucket (UNIFIED-PRD §4.2)
  const originalsOnly = keepsOnlyOriginals(v.library_id);
  // Original → Blurred copy → Proxy: a file marked Blur faces gets no proxy of its original, the proxy is made from its
  // blurred copy, by the Mac that made the copy (its send, or its own proxy job: on-mac.ts); this server cuts none of one
  // the add's own answer (the add sheet): Skip processing makes none, Generate proxies one whatever the switch says
  const asked = fileProxy(v.id);
  const macUnplayable = serverKind() === "mac" && isUnplayable(p);
  if (!skipProxy && v.kind !== "image" && !isBlurred(v.id) && asked !== "no" && (macUnplayable || wantsProxy(p, { cloud: (!originalsOnly && proxiesInCloud(v.library_id)) || onlyProxy, on: !originalsOnly && (asked === "yes" || makesProxyOf(v.library_id, v.id)) }))) want("proxy");
  // Analysis effort (UNIFIED-PRD §4.4): Off makes no transcript on import, so no AI call
  if (p.acodec && !music && librarySetting(v.library_id, "transcribe")) enqueueJob(db, v.library_id, v.id, "transcribe", actor);
  // the duplicate check compares videos only (similar.ts): a photo's fingerprint would never be read
  if (video && !music && v.kind !== "image") want("fingerprint");
  // a photo is probed as a one-frame video: only a video asset gets a strip
  if (video && !music && v.kind === "video") want("sprite");
  // after transcribe in the queue, so the description reads what is said
  if (video && !music && librarySetting(v.library_id, "describe")) enqueueJob(db, v.library_id, v.id, "describe", actor);
  // plug-ins that work on what comes in (Face Blur's automatic covers): not for music
  if (!music && actor) emitEvent("library.version.probed", { libraryId: v.library_id, versionId: v.id, owner: actor });
  // a library the AI organizes: a sound or a picture goes to its folder now (a video when it is described)
  organizeOnProbe(db, v.id, sound);
  wakeWorker();
}

/** Whether the AI described the version before. */
export const described = (versionId: string) => !!libraryDb().prepare("SELECT 1 FROM descriptions WHERE version_id = ? AND source = 'ai'").get(versionId);

async function run(job: JobRow): Promise<void> {
  const db = libraryDb();
  const v = db
    .prepare(
      `SELECT v.id, a.library_id, a.kind, a.title, v.source_key, v.source_path, v.sha256, v.probe, v.mac_path, v.from_path FROM asset_versions v
       JOIN assets a ON a.id = v.asset_id WHERE v.id = ?`,
    )
    .get(job.version_id ?? "") as VersionRow | undefined;
  if (!v) throw new Error("Version not found");
  // a look runs as its uploader, queued long before: one who may no longer see the clip gets nothing read or asked (shots.ts lookAllowed)
  if (job.kind === "look" && !(await lookAllowed(db, v.id, job.actor))) throw new NeedsKey(NO_ACCESS);
  // a file indexed where it is on a Mac (on-mac.ts): this server never has it, so only the steps that read what the Mac
  // sent run here (the description from its stills, search by meaning from words). One uploaded to a library that keeps
  // only proxies reads its proxy, which is its source once the original is gone (dropOriginal)
  if (v.source_key.startsWith("mac:")) {
    if (job.kind === "embed") return embedVersion(db, v.id, job.actor);
    // its transcript is made on that Mac from the file where it is (transcribe.ts ownSound): no upload, nothing cut here.
    // On a key, a computer that has the file cuts the sound (work/library-package.ts); none online: it waits for one
    if (job.kind === "transcribe") {
      if (keySound(job.actor, v.id)) throw new ComputerOff(WAITS_FOR_COMPUTER);
      await transcribeVersion(db, v.id, () => Promise.reject(new Error(`The file is on a Mac (${v.mac_path}), not on this server`)), job.actor, scratch());
      if (librarySetting(v.library_id, "embed") && canEmbed(job.actor)) {
        enqueueJob(db, v.library_id, v.id, "embed", job.actor, true);
        wakeWorker();
      }
      return;
    }
    // its picture is read on that Mac (mac-look.ts): the sheets it sent are looked at here once and dropped; until it
    // sends them the look waits for it, never fails. No AI to ask: it waits for that, and the Mac reads nothing
    if (job.kind === "look") return lookOnMac(db, v, job);
    if (job.kind !== "describe") throw new Error(`The file is on a Mac (${v.mac_path}), not on this server`);
    const p = JSON.parse(v.probe ?? "null") as ProbeSummary | null;
    const frames = await macFrames(v.id);
    // its stills went with its first description: described again, it is written from its words (its shot
    // descriptions, else the description it has and what is said)
    if (!frames.length) {
      if (!(await describeFromLines(db, v.id, job.actor))) throw new Error("The stills from the Mac were not found: add the file again in the Mac app");
      if (librarySetting(v.library_id, "embed") && canEmbed(job.actor)) {
        enqueueJob(db, v.library_id, v.id, "embed", job.actor, true);
        wakeWorker();
      }
    } else {
      await describeFromStills(db, v.library_id, v.id, job.actor, frames, p?.duration);
      await dropMacFrames(v.id);
    }
    return;
  }
  // a server that does no video work (hosted, or its owner's choice: work/server-work.ts) decodes nothing for a file it
  // holds either: its look is read on a Mac of theirs that has the file, as for one kept there (leftToComputers lets only
  // those through), and a description written before is written again from its words, which reads no picture
  if (!(serverWorks(libraryWorkspace(v.library_id), job.actor) && serverWeight(job.actor) > 0)) {
    if (job.kind === "look") return lookOnMac(db, v, job);
    if (job.kind === "describe" && described(v.id)) {
      if (!(await describeFromLines(db, v.id, job.actor))) throw new Error("This clip has no words to describe it from: turn on video work on this server or one of your computers");
      if (librarySetting(v.library_id, "embed") && canEmbed(job.actor)) {
        enqueueJob(db, v.library_id, v.id, "embed", job.actor, true);
        wakeWorker();
      }
      return;
    }
  }
  // Pin every blob key before localCopy so concurrent LRU eviction cannot unlink files between download and read.
  const pinned = new Set<string>();
  const pinLocalCopy = async (key: string): Promise<string> => {
    if (!pinned.has(key)) {
      pinCache(key);
      pinned.add(key);
    }
    return blobs.localCopy(key);
  };
  try {
    // the original, fetched only by a step that reads it (from a bucket it is a download; a step with a lighter copy reads that)
    let original: Promise<string> | undefined;
    const src = () => (original ??= pinLocalCopy(v.source_key));
    const dir = scratch();
    await mkdir(dir, { recursive: true });
    const out = (ext: string) => path.join(dir, `${job.kind}-${randomUUID()}.${ext}`);
    const keep = (kind: "thumb" | "wave" | "proxy" | "sprite", file: string) =>
      storeDerivedFiles(v, { [kind]: file }, async () => {
        if (kind === "proxy" && !uploadWorkCurrent(job)) throw new Error("This upload is no longer requested");
      });
    // the version's lighter copy when it has one (a 4K original's 720p proxy), else the original; a proxy in the cloud of
    // a clip that plays as it is would be a download of what is on this disk already, so that reads the original, and its
    // proxy only when the original is not on this server (kept on the user's computer, a drive unplugged)
    let p = JSON.parse(v.probe ?? "null") as ProbeSummary | null;
    const proxyKey = () => (db.prepare("SELECT storage_key FROM derivatives WHERE version_id = ? AND kind = 'proxy'").get(v.id) as { storage_key: string | null } | undefined)?.storage_key;
    const lighter = async () => {
      const k = proxyKey();
      if (p && proxiesInCloud(v.library_id) && !needsProxy(p))
        return src().catch((e: unknown) => {
          if (!k) throw e;
          return pinLocalCopy(k);
        });
      return k ? pinLocalCopy(k) : src();
    };

    if (job.kind === "probe") {
      // a probe again (a rescan) keeps the clip's own turn: the file never says it
      const turn = p?.turn;
      const srcPath = await src();
      const hasMadeProxyProbe = !!p && proxyKey() === v.source_key;
      // Direct S3 uploads finish asynchronously with a provisional ETag-derived hash; backfill the true SHA-256 here.
      if (v.sha256.startsWith("etag:")) {
        const realSha = await sha256File(srcPath);
        db.prepare("UPDATE asset_versions SET sha256 = ?, full_sha256 = COALESCE(full_sha256, ?) WHERE id = ?").run(realSha, realSha, v.id);
      }
      // When a phone-made 720p proxy already recorded the original's probe (recordMade), preserve it instead of overwriting with the 720p copy's probe.
      if (!hasMadeProxyProbe) {
        p = { ...(await probe(srcPath)), ...(turn ? { turn } : {}) };
        await fillQuick(v.id, srcPath); // Locate finds the original by it once it moves (locate.ts)
        db.prepare("UPDATE asset_versions SET probe = ? WHERE id = ?").run(JSON.stringify(p), v.id);
        await afterProbe(db, v, p, job.actor, src);
      }
    } else if (!p) {
      throw new Error("Not probed yet");
    } else if (job.kind === "thumb") {
      const file = out("jpg");
      await makeThumb(await src(), file, p.duration, !!p.cover, p.turn);
      await keep("thumb", file);
      wakePictures();
    } else if (job.kind === "wave") {
      const file = out("json");
      await makeWave(await src(), file, mayHaveAudio(p));
      await keep("wave", file);
    } else if (job.kind === "proxy") {
      // no proxy kept when it would be no smaller than the file: the lighter copy is then the original (lighter above)
      // except for browser-unplayable local files, which must keep their playable MP4 copy even when larger
      // an Originals only library keeps none, whatever asked for one (a backfill queued before the setting changed)
      const file = out("mp4");
      const soundOnly = !!p.cover || !p.vcodec;
      // a clip that plays as it is, asked for by an edit for its far-apart keyframes (places.ts ensureLibraryProxies): its
      // proxy is for seeking, not for its size, so the source's rate does not cap it (a keyframe a second of a screen
      // recording takes more than the recording did)
      const far = farApart(p);
      if ((serverKind() === "mac" || !keepsOnlyOriginals(v.library_id)) && (await makeProxy(await src(), file, soundOnly, libraryProxyQuality(v.library_id), far ? 0 : p.duration, far || isUnplayable(p)))) await keep("proxy", file);
    } else if (job.kind === "sprite") {
      // after the proxies in the lane: a 4K original's frames come from its 720p copy
      const file = out("jpg");
      await makeSprite(await lighter(), file, p.duration, p.turn);
      await keep("sprite", file);
    } else if (job.kind === "transcribe" || job.kind === "describe") {
      // the lighter copy, as every reader that only measures a clip (editor/media.ts measurable): the proxy keeps every
      // sound track and the decoder picks the same one from it as from the original (proxy.ts), at the same times; the original
      // when there is no proxy yet. The frames from it too: the same pictures in 0.3 to 0.5 s where the original took 1 to 5.5 s
      // a transcript on a computer's model reads nothing here: that computer cuts the sound from its own copy (transcribe.ts ownSound)
      if (job.kind === "transcribe") await transcribeVersion(db, v.id, lighter, job.actor, dir);
      else {
        const fresh = !described(v.id);
        await describeVersion(db, v.id, await lighter(), p.duration, job.actor, dir);
        // a clip described for the first time gets its shot descriptions; one described before (Describe again, a whole
        // library sorted into folders) gets them only when an edit or the person asks: never a sweep of a library
        if (fresh && sortRoll(db, v.id)) {
          queueLook(db, v.id, job.actor);
          wakeWorker();
        }
      }
      // new words to search by meaning: embed (again) when the library has semantic search on and the actor a route for it
      if (librarySetting(v.library_id, "embed") && canEmbed(job.actor)) {
        enqueueJob(db, v.library_id, v.id, "embed", job.actor, true);
        wakeWorker();
      }
    } else if (job.kind === "fingerprint") {
      // the lighter copy's frames hash as the original's do (within 6 bits of the 10 a match allows, fingerprint.test.ts)
      // and decode many times faster: 0.3 to 2 s a 4K clip, where its original took 1.4 to 91 s
      const f = JSON.stringify(await fingerprint(await lighter()));
      db.prepare("INSERT OR REPLACE INTO derivatives (version_id, kind, inline, bytes) VALUES (?, 'fingerprint', ?, ?)").run(v.id, f, Buffer.byteLength(f));
      invalidatePhashIndex(db, v.id);
    } else if (job.kind === "embed") {
      await embedVersion(db, v.id, job.actor);
    } else if (job.kind === "look") {
      needLookRoute(job.actor);
      // the file the description read (the proxy when there is one), so it shows the AI nothing the description didn't
      await lookVersion(db, v.id, lighter, p, job.actor, dir);
      wakePictures(); // its kept sheets give its shots their picture vectors
      // with a Gemini key: the timeline, from the same file (timeline.ts), beside the look lane so a busy Gemini holds no
      // look up (it asks for the file at once); without a key nothing more happens
      const watchPinned = new Set<string>();
      const watchPinCopy = async (key: string): Promise<string> => {
        if (!watchPinned.has(key)) {
          pinCache(key);
          watchPinned.add(key);
        }
        return blobs.localCopy(key);
      };
      const watchLighter = async () => {
        const k = proxyKey();
        if (p && proxiesInCloud(v.library_id) && !needsProxy(p))
          return watchPinCopy(v.source_key).catch((e: unknown) => {
            if (!k) throw e;
            return watchPinCopy(k);
          });
        return k ? watchPinCopy(k) : watchPinCopy(v.source_key);
      };
      void watchAfter(db, v.id, watchLighter, job.actor)
        .catch(() => {})
        .finally(() => {
          for (const key of watchPinned) unpinCache(key);
        });
    } else {
      throw new Error(`No worker for ${job.kind}`);
    }

    if (p) markReady(db, v.id, p);
  } finally {
    for (const key of pinned) unpinCache(key);
  }
}

/**
 * A look whose picture is read on the Mac the file is on (mac-look.ts): the sheets it sent are looked at here once and
 * dropped; until it sends them the look waits for it, never fails. No AI to ask: it waits for that, and the Mac reads nothing.
 */
async function lookOnMac(db: ReturnType<typeof libraryDb>, v: VersionRow, job: JobRow): Promise<void> {
  needLookRoute(job.actor);
  const sheets = takeMacSheets(v.id);
  if (!sheets) {
    void wakeEditorPolls(); // the Mac's long poll hears of it at once
    throw new NeedsKey(MAC_WAITS);
  }
  // search by picture reads the same sheets now: they are not kept here (a model that fails leaves them without)
  if (picturesHere(v.library_id, job.actor) && librarySetting(v.library_id, "pictures")) await sheetPictures(db, v.id, sheets).catch((e: unknown) => console.warn("[library] search by picture:", e));
  const copy = takeWatchCopy(v.id);
  try {
    await lookFromSheets(db, v.id, job.actor, sheets);
  } catch (e) {
    if (copy) await rm(copy, { force: true }).catch(() => {});
    throw e;
  }
  // the copy that Mac made for the timeline (timeline.ts), when it was asked for one; dropped once watched
  // the watch runs beside the look lane (timeline.ts watchAfter): the copy goes when it ends
  if (copy) void watchAfter(db, v.id, async () => copy, job.actor, true).finally(() => rm(copy, { force: true }));
  // asked for and not sent: a Mac app from before timelines (tried again later, timeline.ts RETRY_MS)
  else {
    if (wantsWatch(db, v.id, job.actor)) storeTimeline(db, v.id, { error: "The computer this file is on sent no copy to watch: it could not make one, or Creator Toolset there needs an update" });
    askedWatch.delete(v.id);
  }
}

/**
 * Describes a version from stills already cut (a Mac's, on-mac.ts, or a computer's, work/library-package.ts), then
 * what follows a description: its first one gets shot descriptions, new words get search by meaning. The caller drops the stills.
 */
export async function describeFromStills(db: ReturnType<typeof libraryDb>, libraryId: string, versionId: string, actor: string | null, stills: string[], duration?: number): Promise<void> {
  const fresh = !described(versionId);
  const p = JSON.parse((db.prepare("SELECT probe FROM asset_versions WHERE id = ?").get(versionId) as { probe: string | null } | undefined)?.probe ?? "null") as ProbeSummary | null;
  await describeVersion(db, versionId, "", duration ?? p?.duration ?? 0, actor, scratch(), stills);
  if (fresh && sortRoll(db, versionId)) {
    queueLook(db, versionId, actor);
    wakeWorker();
  }
  if (librarySetting(libraryId, "embed") && canEmbed(actor)) {
    enqueueJob(db, libraryId, versionId, "embed", actor, true);
    wakeWorker();
  }
  releaseLimit(db, actor);
}

/**
 * A description a computer's stills went with that met a usage limit or a busy AI (waitFor): back in the queue for the
 * wait, saying so, as the server's own run waits. True when it waits; false for a real failure.
 */
export function aiWaits(db: ReturnType<typeof libraryDb>, job: JobRow, e: unknown): boolean {
  const wait = waitFor(e);
  if (!wait) return false;
  defer(db, job.id, wait, undefined, "jobs", job.claim_id);
  if (isLimit(e)) holdForLimit(db, job.actor, limitLine((e as Error).message), Date.now() + wait * 1000);
  libraryChanged(job.library_id);
  return true;
}


/** Ready: probed, and the derivatives the probe asked for are there (audio has no thumb). */
export function markReady(db: ReturnType<typeof libraryDb>, versionId: string, p: ProbeSummary): void {
  const want = ["wave", ...(p.vcodec ? ["thumb"] : [])];
  const have = new Set((db.prepare("SELECT kind FROM derivatives WHERE version_id = ?").all(versionId) as { kind: string }[]).map((h) => h.kind));
  // never over `missing`: only the folder walk says an original is back (watch.ts refreshMissing)
  // the library's copies hear of it at once (copies.ts)
  if (want.every((k) => have.has(k)) && db.prepare("UPDATE asset_versions SET state = 'ready' WHERE id = ? AND state NOT IN ('missing', 'ready')").run(versionId).changes) copiesWake(versionId);
}
