import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { sessionOf, type AuthVars } from "./auth";
import { sendFile } from "./lib/send-file";
import { aiFor, aiScope, anyAiConfigured, completeWithFallback, AiProviderError } from "./ai-complete";
import type { Selection } from "../contracts/providers";
import type { MacUsage } from "./lib/mac-claude";
import {
  anyVisionConfigured,
  completeVisionWithFallback,
  type VisionImage,
} from "./ai-vision";
import { dropTask, keep, startTask } from "./work/tasks";
import type { PostMediaDone, PostMediaInput, PostMediaSlide } from "./work/tasks/social-prints";
import { smallJpeg } from "./lib/small-jpeg";
import {
  availabilitySnapshot,
  checkApify,
  clearApify,
  fetchCatalogViaApify,
  fetchCommentsViaApify,
  fetchPostsViaApify,
  fetchProfileViaApify,
  ingestGate,
  normalizeApifyPost,
  publicApifyStatus,
  readApify,
  writeApify,
  type IngestMode,
  type StoredApify,
  updateApify,
} from "./lib/instagram/apify";
import { applyMineVisibility, fetchMineAccountStats, fetchPublicGridKeys, publicGridFromCatalog, type PublicGridKeys, fetchMineCatalog, fetchMineCatalogAll, fetchMineComments, fetchMineDailyInsights, fetchMineInsights, fetchMineProfile, fetchMineSharedToFeed, graphConfigured, graphCredsFor, discoveryCredsFor, fetchBusinessDiscovery, mineUsesGraph, MINE_CATALOG_CAP, withGraphCreds, type MineAccountStats } from "./lib/instagram/graph";
import { hasInstagramSession, readAccount as readSessionAccount, readComments as readSessionComments, readPostInfo as readSessionPostInfo, readProfile as readSessionProfile } from "./lib/instagram/session";
import { mergeAccountStats, nextGraphDaily, type GraphDaily, type InsightDay } from "./lib/instagram/account-insights";
import { annotateComments, QUESTION_MIN } from "./lib/instagram/comment-judge";
import {
  labelPosts,
  LABELS_VERSION,
  performanceBy,
  type PostLabel,
} from "./lib/instagram/post-labels";
import { countReplies, mergeComments } from "./lib/instagram/comment-filter";
import {
  DownloadError,
  downloadToFile,
  extensionFor,
} from "./lib/instagram/download";
import { expandJobs, isJobDone, jobRecords, jobStatusOf, parseRecipe, parseRunWhen, patchJob, recipeFromPreset, retryJobs, stampExistingPull, wants } from "./lib/instagram/recipe";
import { buildSearchText, matchesQuery } from "./lib/instagram/search";
import { appendSnapshot, diffSnapshots, loadSnapshots, snapshotFromCounts } from "./lib/instagram/snapshots";
import { coercePostIdea, IDEA_SYSTEM, ideaUserMessage, parseIdeaPayload, existingFolderFor } from "./lib/instagram/idea";
import {
  IDEA_BOARD_SYSTEM,
  ideaBoardUserMessage,
  omitWorkshopPiles,
  parseIdeaBoard,
  type IdeaBoard,
  type IdeaCatalogRow,
} from "./lib/instagram/idea-board";
import { coerceTag, mergeTags, parseTagsPayload, TAGS_SYSTEM, tagsHaystack } from "./lib/instagram/tags";
import { packInstructions } from "./lib/packs";
import { cleanPostSlideText } from "./lib/instagram/slide-text";
import { buildFindDoc, queryTerms, rankFind, type FindDoc } from "./lib/instagram/find";
import { applyRelevance, relevance, RERANK_MIN_TERMS, RERANK_TOP } from "./lib/instagram/rerank";
import { PostBatcher } from "./lib/instagram/apify-batch";
import { fitPacks, selectTopComments } from "./lib/instagram/pack";
import { postToMarkdown, type SourcePart } from "../src/lib/instagram-markdown";
import { dhashFromGray, fingerprintFrameTimes, sameMedia, samePost, HASH_H, HASH_W } from "./lib/instagram/fingerprint";
import { env } from "./lib/env";
import { commentThemes, hookPatterns, kindAverages, catalogMix, medianPlays, playsPerDay, postingCadence, stackStatusFromMembers, visibilitySplit } from "./lib/instagram/analysis";
import { detectReposts } from "./lib/instagram/duplicates";
import { cosine, makeEmbedding, embedSource, type Embedding } from "./lib/instagram/embed";
import {
  applyKeep,
  ideaStatusOf,
  keepLabel,
  onShelf,
  parseIdeaStatus,
  parseKeep,
  parseRank,
  parseSavedFor,
  parseShelf,
  matchesSavedFor,
  virality,
  type KeepChoice,
  type Shelf,
} from "./lib/instagram/research";
import { accountOwnsPost, nextMineFlags, postInProject } from "./lib/instagram/mine";
import { accountProjects, inProject, resolveProjectId, unlinkAccount, workspaceScope } from "./lib/workshop/workspace";
import { workspaceContext, workspaceOf } from "./lib/workshop/context";
import { instagramLogin, readConnectors } from "./lib/connectors/store";
import { catalogNewestAt, insightIdsToRead, mergeCatalog, parseCatalogCount, updateRows } from "./lib/instagram/catalog";
import { publicGridReader } from "./lib/connectors/provider";
import { IG_ROOT, InstagramError, igCredsDir, igUserFile } from "./lib/instagram/base";
import type {
  AccountContext,
  AccountJobType,
  AccountMeta,
  CatalogItem,
  CatalogPage,
  Comment,
  CommentsFile,
  JobType,
  PostInfo,
  PostMeta,
  PostStep,
  ProfileInfo,
  Recipe,
  Slide,
  Snapshot,
  MediaFingerprint,
  JobStatus,
  PostKind,
  StackMeta,
  Tag,
} from "./lib/instagram/types";
import { POST_STATUS_MOVES } from "./lib/instagram/types";
// the stored accounts, readable without this module (lib/instagram/accounts.ts); re-exported for the Analyzer's callers
import { accountActive, accountDir, accountMetaPath, allAccountIds, allAccounts, accountsRoot, mineAccountId, ownerMine, readAccount } from "./lib/instagram/accounts";
export { accountActive, allAccounts, mineAccountId, readAccount } from "./lib/instagram/accounts";
import { canMove, move } from "./lib/transition";
import {
  InstagramUrlError,
  canonicalPostUrl,
  canonicalProfileUrl,
  extractInstagramProfiles,
  extractInstagramUrls,
  parseInstagramUrl,
  parseProfileHandle,
  shortcodeToMediaId,
} from "./lib/instagram/url";
import {
  YoutubeUrlError,
  extractYoutubeUrls,
  parseYoutubeUrl,
  type YoutubeRef,
} from "./lib/youtube/url";
import { fetchYoutubeViaApify } from "./lib/youtube/fetch";
import { normalizeYoutubeItem, pickSrt } from "./lib/youtube/normalize";
import {
  VISION_SYSTEM,
  frameSampleTimes,
  parseVisionPayload,
  visionUserText,
} from "./lib/instagram/vision";
import { cloudTranscribeBlock, transcribeAsSet, wavBlock } from "./transcribe";
import { keyFor, type Actor } from "./my-keys";

/** The TypeSafe key that serves `who` (my-keys.ts), or "": its features fall back without one. */
const typesafeFor = (who: Actor) => keyFor(who, "TYPESAFE_API_KEY").key;
import { LOCAL_USER, bumpUsage, canSee, findUser, type SessionUser } from "./users";
import type { LibraryPost, OwnPost } from "./lib/workshop/folder";
import { likelyPosts } from "./lib/workshop/posted";
import type { PostHint } from "../contracts/library";
import { announceSoon } from "./lib/announce-soon";
import { okId } from "./lib/ids";
import { renameAtomic, writeJsonAtomic } from "./lib/write-json";

/**
 * Instagram Analyzer — library of accounts and posts. Jobs (stats, media,
 * transcript, vision, comments, tags) run on demand. Other creators' posts are read on the user's own Apify key
 * (lib/instagram/apify.ts); the account's own posts and numbers through the official login (lib/instagram/graph.ts).
 * Paid steps (transcripts, judging) run on the post owner's keys (my-keys.ts keyFor).
 *
 * Layout:
 *   users/<user>/apify.json
 *   accounts/<id>/{meta,catalog,snapshots}.json
 *   <postId>/meta.json
 *   <postId>/snapshots.json
 *   <postId>/media/ …
 */

export const instagramApp = new Hono<{ Variables: AuthVars }>();

const mb = (v: string | undefined, d: number) =>
  Math.max(1, Number(v) || d) * 1024 * 1024;
const MAX_SLIDE_BYTES = mb(process.env.INSTAGRAM_MAX_SLIDE_MB, 200);
const MAX_POST_BYTES = mb(process.env.INSTAGRAM_MAX_POST_MB, 500);
const MAX_TOTAL_BYTES =
  Math.max(1, Number(process.env.INSTAGRAM_MAX_TOTAL_GB) || 20) * 1024 ** 3;
const KEEP_DAYS = Math.max(0, Number(process.env.INSTAGRAM_KEEP_DAYS) || 0);
const MAX_CONCURRENT = Math.max(
  1,
  Number(process.env.INSTAGRAM_CONCURRENCY) || 4,
);
const MAX_BATCH = Math.max(1, Math.min(50, Number(process.env.INSTAGRAM_MAX_BATCH) || 25));
const VISION_FRAMES = Math.max(
  1,
  Math.min(12, Number(process.env.INSTAGRAM_VISION_FRAMES) || 6),
);
const MAX_COMMENTS = Math.max(
  20,
  Number(process.env.INSTAGRAM_MAX_COMMENTS) || 1000,
);
const THUMB_MAX_BYTES = 8 * 1024 * 1024;
const RESTART_MSG = "Stopped by a server restart";
const SKIP_TOP = new Set(["users", "accounts", "stacks"]);

const okSlide = (s: string) => /^\d{1,2}$/.test(s);
const postDir = (id: string) => path.join(IG_ROOT, id);
const metaPath = (id: string) => path.join(postDir(id), "meta.json");
const infoPath = (id: string) => path.join(postDir(id), "info.json");
const snapshotsPath = (id: string) => path.join(postDir(id), "snapshots.json");
const mediaDir = (id: string) => path.join(postDir(id), "media");
const thumbsDir = (id: string) => path.join(postDir(id), "thumbs");
const visionDir = (id: string) => path.join(postDir(id), "vision");
const transcriptsDir = (id: string) => path.join(postDir(id), "transcripts");
const commentsPath = (id: string) => path.join(postDir(id), "comments.json");
const searchPath = (id: string) => path.join(postDir(id), "search.txt");
const embeddingPath = (id: string) => path.join(postDir(id), "embedding.json");
const STACKS_ROOT = path.join(IG_ROOT, "stacks");
const accountCatalogPath = (id: string) => path.join(accountDir(id), "catalog.json");
const accountGraphCommentsPath = (id: string) => path.join(accountDir(id), "graph-comments.json");
export const accountSnapshotsPath = (id: string) => path.join(accountDir(id), "snapshots.json");
const accountGraphStatsPath = (id: string) => path.join(accountDir(id), "graph-stats.json");
const accountGraphDailyPath = (id: string) => path.join(accountDir(id), "graph-daily.json");
const accountLabelsPath = (id: string) => path.join(accountDir(id), "labels.json");

/**
 * "What works": Jev's hook / format / call-to-action label for each post,
 * cached per account by shortcode; posts not labelled yet (or labelled
 * with an older list) are labelled now. Null without a TypeSafe key or
 * when Jev fails, so the page just leaves the section out.
 */
async function whatWorksFor(who: Actor, account: { id: string; username: string; biography?: string }, catalog: CatalogItem[], signal?: AbortSignal) {
  const accountId = account.id;
  const key = typesafeFor(who);
  if (!key || !catalog.length) return null;
  let labels: Record<string, PostLabel> = {};
  try {
    labels = JSON.parse(await readFile(accountLabelsPath(accountId), "utf-8")) as Record<string, PostLabel>;
  } catch {
    /* first run */
  }
  const todo = catalog.filter(
    (row) => row.caption?.trim() && labels[row.shortcode]?.v !== LABELS_VERSION,
  );
  if (todo.length) {
    try {
      const fresh = await labelPosts(
        key,
        todo.map((row) => ({ id: row.shortcode, text: row.caption ?? "" })),
        `@${account.username}${account.biography?.trim() ? `, whose bio says: ${account.biography.trim().replace(/\s+/g, " ")}` : ""}`,
        signal,
      );
      for (const [code, label] of fresh) labels[code] = label;
      await mkdir(accountDir(accountId), { recursive: true });
      await writeFile(accountLabelsPath(accountId), JSON.stringify(labels));
    } catch (e) {
      console.warn(`[instagram] labelling posts failed: ${errorMessage(e)}`);
      if (!Object.keys(labels).length) return null;
    }
  }
  const posts = catalog.map((row) => ({
    id: row.shortcode,
    // trial reels reach non-followers: only compare like with like
    group: `${row.kind}/${row.visibility ?? "public"}`,
    views: row.insights?.views ?? row.counts.plays ?? 0,
  }));
  const by = (dim: "hook" | "format" | "cta") =>
    performanceBy(posts, (code) => labels[code]?.[dim]);
  return { hook: by("hook"), format: by("format"), cta: by("cta"), labelled: Object.keys(labels).length };
}
const accountAvatarPath = (id: string) => path.join(accountDir(id), "avatar.jpg");
const stackPath = (id: string) => path.join(STACKS_ROOT, `${id}.json`);
const nn = (i: number) => String(i).padStart(2, "0");
const wavPath = (id: string, i: number) =>
  path.join(postDir(id), `audio-${nn(i)}.wav`);
const transcriptPath = (id: string, i: number) =>
  path.join(transcriptsDir(id), `${nn(i)}.json`);
const visionJpeg = (id: string, i: number) =>
  path.join(visionDir(id), `${nn(i)}.jpg`);
const thumbJpeg = (id: string, i: number) =>
  path.join(thumbsDir(id), `${nn(i)}.jpg`);
export const postFramesDir = (id: string, i: number) =>
  path.join(postDir(id), "frames", nn(i));
const abs = (id: string, rel: string) => path.join(postDir(id), rel);

interface JobOptions {
  force?: boolean;
  more?: boolean;
  /** Run transcript, slide text, comments, tags and idea even though the media is already in the library. */
  ignoreDuplicate?: boolean;
  /** A computer's post-media came in for this run (filePostMedia): what it could not make is not asked for again. */
  computed?: boolean;
}

/** Jobs that cost money or minutes; skipped when the same media is already in the library. */
const SKIP_FOR_DUPLICATES = new Set<JobType>(["transcript", "vision", "comments", "tags", "idea"]);

type QueueItem = { kind: "post" | "account"; id: string };

interface TranscriptWord {
  text: string;
  start: number;
  end: number;
}

const active = new Map<string, PostMeta>();
const aborts = new Map<string, AbortController>();
const jobUsers = new Map<string, SessionUser>();
const jobAi = new Map<string, Selection>();
const jobKinds = new Map<string, JobType[]>();
const accountJobKinds = new Map<string, AccountJobType[]>();
const accountJobOpts = new Map<string, { count?: number; more?: boolean }>();
const jobOpts = new Map<string, JobOptions>();
const queue: QueueItem[] = [];

/**
 * Post lookups through Apify are batched per token: everything enqueued
 * within a short window goes out as one actor run instead of one run per
 * post, which is where most of the Apify bill went.
 */
const APIFY_BATCH_WAIT_MS = Math.max(200, Number(process.env.APIFY_BATCH_WAIT_MS) || 1500);
const APIFY_BATCH_SIZE = Math.max(1, Math.min(50, Number(process.env.APIFY_BATCH_SIZE) || 20));
const postBatchers = new Map<string, PostBatcher<{ raw: unknown; info: PostInfo }>>();
function postBatcherFor(username: string) {
  let b = postBatchers.get(username);
  if (!b) {
    b = new PostBatcher(
      (urls, resultsType) => fetchPostsViaApify(urls, { username, resultsType }),
      { waitMs: APIFY_BATCH_WAIT_MS, maxSize: APIFY_BATCH_SIZE },
    );
    postBatchers.set(username, b);
  }
  return b;
}
/** Info fetched at enqueue time so a batch of posts shares one run; consumed by loadPostInfo. */
const infoPrefetch = new Map<string, Promise<{ raw: unknown; info: PostInfo } | null>>();

function prefetchInfo(meta: PostMeta, user: SessionUser): void {
  if (!meta.url || !meta.shortcode || meta.platform === "youtube") return;
  const p = (async () => {
    const gate = await ingestGate(user.username);
    if (!gate.ok || gate.mode === "session") return null;
    return postBatcherFor(user.username).request(meta.url, meta.kind === "reel");
  })();
  p.catch(() => {});
  infoPrefetch.set(meta.id, p);
}
/** Work asked for while the same post / account is already running; starts when the run ends. */
const followUps = new Map<string, { user: SessionUser; jobs: JobType[]; opts: JobOptions }>();
const accountFollowUps = new Map<
  string,
  { user: SessionUser; jobs: AccountJobType[]; opts: { count?: number; more?: boolean } }
>();
/** Callers waiting for an account's run (and its follow-ups) to finish — see whenAccountIdle. */
const idleWaiters = new Map<string, Set<() => void>>();
const writeQ = new Map<string, Promise<unknown>>();
let running = 0;

/** What the Analyzer does for this account right now (posts read, accounts pulled, idea boards written), for Home (api/activity.ts). */
export const analyzerWork = (username: string, here?: ((own?: string) => boolean) | null) => [
  ...[...active.values()].filter((m) => m.status === "processing" && jobUsers.get(m.id)?.username === username && (!here || here(m.projectId)))
    .map((m) => ({ id: m.id, kind: "post" as const, name: m.creator.username ? `@${m.creator.username}` : m.shortcode || m.input, waits: m.step === "queued" })),
  ...[...accountActive.values()].filter((m) => m.status === "processing" && jobUsers.get(`a:${m.id}`)?.username === username && (!here || here(m.projectId)))
    .map((m) => ({ id: m.id, kind: "account" as const, name: `@${m.username}`, waits: m.step === "queued" })),
  ...[...boardLocks.keys()].filter((k) => k.startsWith(`${username}:`) && (!here || here(k.slice(username.length + 1) || undefined))).map((k) => ({ id: k, kind: "ideas" as const, name: "Ideas", waits: false })),
];

void mkdir(IG_ROOT, { recursive: true }).catch(() => {});
void mkdir(accountsRoot(), { recursive: true }).catch(() => {});

/* ---- persistence ---- */

function afterWrite<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const run = () => fn();
  const next = (writeQ.get(id) ?? Promise.resolve()).then(run, run);
  writeQ.set(
    id,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

/**
 * A running job's save, told to its owner's open screens: every save on "instagram-jobs" (the queue, a post's or an
 * account's progress: small reads), and on "instagram" (the lists, the account and Analysis, read again in full) only
 * when a post starts or ends, or an account moves to its next step. Both at most about once a second.
 */
const lastStep = new Map<string, string>();
function tellJob(key: string, owner: string | undefined, m: { status?: string; step?: string }): void {
  announceSoon(owner, "instagram-jobs");
  const now = key.startsWith("a:") ? `${m.status}|${m.step}` : `${m.status}`;
  if (lastStep.get(key) !== now) announceSoon(owner, "instagram");
  if (m.status === "processing") lastStep.set(key, now);
  else lastStep.delete(key);
}

export async function persistAccount(meta: AccountMeta): Promise<void> {
  meta.updatedAt = Date.now();
  await afterWrite(`a:${meta.id}`, async () => {
    try {
      await mkdir(accountDir(meta.id), { recursive: true });
      await writeFile(accountMetaPath(meta.id), JSON.stringify(meta));
    } catch {
      /* deleted mid-job */
    }
  });
  if (accountActive.has(meta.id)) tellJob(`a:${meta.id}`, meta.owner, meta);
}

export const listedAccount = (m: AccountMeta, user: SessionUser) =>
  m.owner === user.username || user.role === "admin";

async function ownedAccount(id: string, user: SessionUser): Promise<AccountMeta | null> {
  if (!okId(id)) return null;
  const meta = await readAccount(id);
  return meta && listedAccount(meta, user) ? meta : null;
}

async function assignMine(owner: string, accountId: string | null): Promise<void> {
  const all = await allAccounts();
  const posts = await allMetas();
  for (const { id, mine } of nextMineFlags(all, owner, accountId)) {
    const a = all.find((x) => x.id === id);
    if (!a) continue;
    if (mine) {
      a.mine = true;
      delete a.projectId;
      for (const p of posts) {
        if (p.owner !== owner || !p.projectId || !accountOwnsPost(a, p)) continue;
        delete p.projectId;
        await persist(p);
      }
    } else delete a.mine;
    await persistAccount(a);
  }
}

/** Live snapshot of a linked Analyzer account, or the owner's "my account". */
export async function ownAccountContextFor(
  user: SessionUser,
  /** a project's linked account; null = a project with none (then none, never another brand's "mine") */
  accountId?: string | null,
  opts?: { cadence?: boolean },
): Promise<AccountContext | null> {
  if (accountId === null) return null;
  const listed = (await allAccounts()).filter((a) => listedAccount(a, user));
  const acc =
    (accountId ? listed.find((a) => a.id === accountId) : undefined) ??
    listed.find((a) => a.mine && a.owner === user.username);
  if (!acc) return null;
  const base: AccountContext = {
    id: acc.id,
    username: acc.username,
    fullName: acc.fullName,
    biography: acc.biography,
    followers: acc.counts.followers,
    posts: acc.counts.posts,
    fetchedAt: acc.counts.fetchedAt || undefined,
    lastCatalogAt: acc.lastCatalogAt,
  };
  if (opts?.cadence === false) return base;
  const catalog = await loadCatalog(acc.id);
  const cadence = postingCadence([{ id: acc.id, username: acc.username, catalog }])[0];
  const mix = catalog.length ? catalogMix(catalog) : undefined;
  return {
    ...base,
    lastPostedAt: cadence?.lastPostedAt,
    postsPerWeek: cadence?.postsPerWeek,
    mix,
  };
}

async function persistStack(meta: StackMeta): Promise<void> {
  meta.updatedAt = Date.now();
  await mkdir(STACKS_ROOT, { recursive: true });
  await writeFile(stackPath(meta.id), JSON.stringify(meta));
}

async function readStack(id: string): Promise<StackMeta | null> {
  try {
    return JSON.parse(await readFile(stackPath(id), "utf-8")) as StackMeta;
  } catch {
    return null;
  }
}

async function allStacks(): Promise<StackMeta[]> {
  try {
    const names = await readdir(STACKS_ROOT);
    const metas = await Promise.all(
      names.filter((n) => n.endsWith(".json")).map((n) => readStack(n.replace(/\.json$/, ""))),
    );
    return metas.filter((m): m is StackMeta => !!m);
  } catch {
    return [];
  }
}

const listedStack = (m: StackMeta, user: SessionUser) =>
  m.owner === user.username || user.role === "admin";

async function ownedStack(id: string, user: SessionUser): Promise<StackMeta | null> {
  if (!okId(id)) return null;
  const meta = await readStack(id);
  return meta && listedStack(meta, user) ? meta : null;
}

function publicStack(m: StackMeta, posts: PostMeta[]) {
  const ranked = posts.map((p) => p.rank);
  const nums = ranked.filter((n): n is number => typeof n === "number");
  return {
    ...m,
    postIds: posts.map((p) => p.id),
    count: posts.length,
    avgRank: nums.length
      ? Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 10) / 10
      : undefined,
    avgVirality: posts.length
      ? Math.round(posts.reduce((n, p) => n + virality(p.counts), 0) / posts.length)
      : 0,
    done: posts.filter((p) => ideaStatusOf(p.ideaStatus) === "done").length,
    ideaStatus: stackStatusFromMembers(posts.map((p) => p.ideaStatus)),
  };
}

async function applyResearch(
  meta: PostMeta,
  patch: {
    ideaStatus?: unknown;
    rank?: unknown;
    stackId?: unknown;
    savedFor?: unknown;
    knowhow?: unknown;
    idea?: unknown;
  },
  user: SessionUser,
): Promise<string | null> {
  if ("ideaStatus" in patch) {
    const s = parseIdeaStatus(patch.ideaStatus);
    if (!s) return "Status must be inbox, idea, done, or skip";
    meta.ideaStatus = s;
  }
  if ("rank" in patch) {
    if (patch.rank === null || patch.rank === "") delete meta.rank;
    else {
      const r = parseRank(patch.rank);
      if (r === undefined) return "Rank must be 1–10";
      meta.rank = r;
    }
  }
  if ("stackId" in patch) {
    if (patch.stackId === null || patch.stackId === "") delete meta.stackId;
    else if (typeof patch.stackId !== "string" || !okId(patch.stackId)) {
      return "Topic not found";
    } else {
      const stack = await ownedStack(patch.stackId, user);
      if (!stack) return "Topic not found";
      meta.stackId = stack.id;
    }
  }
  if ("savedFor" in patch || "knowhow" in patch) {
    const keep = parseKeep(patch);
    if (!keep) return "Kept for must be content, format, both, or Know-how";
    applyKeep(meta, keep);
  }
  if ("idea" in patch) {
    if (patch.idea === null) delete meta.idea;
    else {
      const next = coercePostIdea(patch.idea);
      if (!next) return "Idea needs a title and a takeaway";
      meta.idea = next;
    }
  }
  return null;
}

export async function loadCatalog(id: string): Promise<CatalogItem[]> {
  try {
    const raw = JSON.parse(await readFile(accountCatalogPath(id), "utf-8")) as unknown;
    return Array.isArray(raw) ? (raw as CatalogItem[]) : [];
  } catch {
    return [];
  }
}


export async function saveCatalog(id: string, items: CatalogItem[]): Promise<void> {
  await mkdir(accountDir(id), { recursive: true });
  await writeJsonAtomic(accountCatalogPath(id), items);
}

async function saveGraphComments(id: string, byShortcode: Record<string, Comment[]>): Promise<void> {
  await mkdir(accountDir(id), { recursive: true });
  // an incremental sync only fetches new posts' threads — keep the rest
  let existing: Record<string, Comment[]> = {};
  try {
    existing = JSON.parse(await readFile(accountGraphCommentsPath(id), "utf-8")) as Record<string, Comment[]>;
  } catch {
    /* first sync */
  }
  await writeJsonAtomic(accountGraphCommentsPath(id), { ...existing, ...byShortcode });
}

async function saveGraphStats(id: string, stats: MineAccountStats): Promise<void> {
  await mkdir(accountDir(id), { recursive: true });
  await writeJsonAtomic(accountGraphStatsPath(id), stats);
}

export async function loadGraphStats(id: string): Promise<MineAccountStats | undefined> {
  try {
    const raw = JSON.parse(await readFile(accountGraphStatsPath(id), "utf-8")) as MineAccountStats;
    return raw && typeof raw.fetchedAt === "number" ? raw : undefined;
  } catch {
    return undefined;
  }
}

export async function loadGraphDaily(id: string): Promise<GraphDaily | undefined> {
  try {
    const raw = JSON.parse(await readFile(accountGraphDailyPath(id), "utf-8")) as GraphDaily;
    return raw && typeof raw.fetchedAt === "number" && Array.isArray(raw.days) ? raw : undefined;
  } catch {
    return undefined;
  }
}

/** Merges daily reach / new follows into graph-daily.json; the first run backfills two years. */
async function refreshGraphDaily(id: string, recent: InsightDay[], signal?: AbortSignal): Promise<void> {
  const next = await nextGraphDaily(await loadGraphDaily(id), recent, Date.now(), (since, until) =>
    fetchMineDailyInsights(since, until, { signal }),
  );
  if (!next) return;
  await mkdir(accountDir(id), { recursive: true });
  await writeJsonAtomic(accountGraphDailyPath(id), next);
}

async function refreshMineGraphStats(id: string, signal?: AbortSignal): Promise<void> {
  let stats: MineAccountStats;
  try {
    stats = await fetchMineAccountStats({ signal });
    // fill-only: a value this fetch couldn't read keeps the stored one
    await saveGraphStats(id, mergeAccountStats(await loadGraphStats(id), stats));
  } catch {
    return; /* catalog still useful without account-level insights */
  }
  try {
    await refreshGraphDaily(id, stats.days, signal);
  } catch {
    /* the next refresh merges again */
  }
}

async function persist(meta: PostMeta): Promise<void> {
  meta.updatedAt = Date.now();
  await afterWrite(meta.id, async () => {
    // temp file + rename: a read at the same moment (a Retry right after Stop) sees the old file or the new one, never
    // an empty one it would answer Not found for; no mkdir, so a post deleted mid-job stays deleted
    const tmp = `${metaPath(meta.id)}.tmp-${randomUUID()}`;
    try {
      await writeFile(tmp, JSON.stringify(meta));
      await renameAtomic(tmp, metaPath(meta.id));
    } catch {
      await rm(tmp, { force: true }).catch(() => {}); /* deleted mid-job */
    }
  });
  if (active.has(meta.id)) tellJob(meta.id, meta.owner, meta);
}

async function readMeta(id: string): Promise<PostMeta | null> {
  const mem = active.get(id);
  if (mem) return mem;
  try {
    // A read never writes: a stale "processing" is reconciled once, at boot (resumeInterrupted).
    return JSON.parse(await readFile(metaPath(id), "utf-8")) as PostMeta;
  } catch {
    return null;
  }
}


async function ownedMeta(id: string, user: SessionUser): Promise<PostMeta | null> {
  if (!okId(id)) return null;
  const meta = await readMeta(id);
  return meta && canSee(meta, user) ? meta : null;
}

/** Public shape; slide text is served cleaned so older posts benefit too. */
const publicMeta = (m: PostMeta) => {
  const slides = m.slides.map((s) => ({ ...s }));
  cleanPostSlideText(slides, m.creator);
  return {
    ...m,
    slides,
    hasComments: existsSync(commentsPath(m.id)),
  };
};

async function allIds(): Promise<string[]> {
  try {
    return (await readdir(IG_ROOT, { withFileTypes: true }))
      .filter((d) => d.isDirectory() && !SKIP_TOP.has(d.name))
      .map((d) => d.name)
      .filter(okId);
  } catch {
    return [];
  }
}

async function allMetas(): Promise<PostMeta[]> {
  const metas = await Promise.all((await allIds()).map(readMeta));
  return metas.filter((m): m is PostMeta => !!m);
}

const listedFor = (m: PostMeta, user: SessionUser) =>
  m.owner === user.username || (user.role === "admin" && !m.owner);

const queryProjectId = (c: { req: { query: (k: string) => string | undefined } }) => {
  const id = c.req.query("projectId") || (c.req.query("all") ? "" : workspaceScope.getStore()?.id) || "";
  return okId(id) ? id : undefined;
};

/** Has the account its own login (Settings → Connectors)? Then it is its owner's, whatever else says. */
const hasLogin = (a: AccountMeta) => !!a.owner && instagramLogin(a.owner, a.username) !== null;

/**
 * Is this account its owner's own? The app answers that itself where it can: the project that links the account as
 * its Instagram says so (`links` = accountProjects(owner)), and so does the account's own login. The stored `mine`
 * flag is what the "My account" slot and button set; it stays one per owner because it is also the one account the
 * install's login reads (graphCredsFor) and pulls in full, so it is never copied to a second brand's account. Pages
 * get the answer as `own` and keep reading `mine` for how the account is pulled.
 */
const isMine = (a: AccountMeta, links: Map<string, string>) => !!a.mine || links.has(a.id) || hasLogin(a);

// Home list and analysis follow listedFor: an admin opens other owners' accounts by link, never lists them.
const listedAccountIn = (a: AccountMeta, user: SessionUser, scope: ProjectScope) =>
  (a.owner === user.username || (user.role === "admin" && !a.owner)) && scope.accountIn(a);

async function findByShortcode(
  shortcode: string,
  user: SessionUser,
  excludeId?: string,
): Promise<PostMeta | null> {
  for (const m of await allMetas()) {
    if (m.id === excludeId) continue;
    if (m.shortcode === shortcode && listedFor(m, user)) return m;
  }
  return null;
}

/** What one account's posts take: its size limit is its own, so one account's posts never stop another's. */
async function libraryBytes(user: SessionUser): Promise<number> {
  return (await allMetas()).reduce((n, m) => n + (listedFor(m, user) ? m.bytes || 0 : 0), 0);
}

async function readSearchText(id: string): Promise<string> {
  try {
    return await readFile(searchPath(id), "utf-8");
  } catch {
    return "";
  }
}

async function loadTranscript(id: string, i: number): Promise<TranscriptWord[]> {
  try {
    const data = JSON.parse(await readFile(transcriptPath(id, i), "utf-8")) as {
      words?: TranscriptWord[];
    };
    return Array.isArray(data.words) ? data.words : [];
  } catch {
    return [];
  }
}

async function loadComments(id: string): Promise<CommentsFile | null> {
  try {
    return JSON.parse(await readFile(commentsPath(id), "utf-8")) as CommentsFile;
  } catch {
    return null;
  }
}

async function writeSearchText(meta: PostMeta): Promise<void> {
  const parts: Array<string | undefined> = [
    `@${meta.creator.username}`,
    meta.creator.fullName,
    meta.caption,
    meta.kind,
    tagsHaystack(meta.tags),
    meta.idea?.title,
    meta.idea?.takeaway,
    meta.ideaStatus,
    meta.stackId,
  ];
  for (const s of meta.slides) {
    parts.push(
      s.caption,
      s.vision.hook,
      s.vision.onScreenText,
      s.vision.description,
      s.accessibilityCaption,
    );
    if (s.transcript.status === "done") {
      parts.push((await loadTranscript(meta.id, s.index)).map((w) => w.text).join(" "));
    }
  }
  const comments = await loadComments(meta.id);
  if (comments) {
    const walk = (list: Comment[]) => {
      for (const c of list) {
        parts.push(c.text, `@${c.user.username}`);
        if (c.replies?.length) walk(c.replies);
      }
    };
    walk(comments.comments);
  }
  await writeFile(searchPath(meta.id), buildSearchText(parts)).catch(() => {});
}

async function loadEmbedding(id: string): Promise<Embedding | null> {
  try {
    const raw = JSON.parse(await readFile(embeddingPath(id), "utf-8")) as Embedding;
    return Array.isArray(raw?.vector) && raw.vector.length ? raw : null;
  } catch {
    return null;
  }
}

async function saveEmbedding(meta: PostMeta): Promise<Embedding> {
  const search = await readSearchText(meta.id);
  const text = embedSource([
    `@${meta.creator.username}`,
    meta.caption,
    tagsHaystack(meta.tags),
    meta.idea?.title,
    meta.idea?.takeaway,
    meta.slides[0]?.vision.hook,
    meta.slides[0]?.vision.onScreenText,
    search,
  ]);
  const emb = makeEmbedding(text || meta.url || meta.id);
  await writeFile(embeddingPath(meta.id), JSON.stringify(emb)).catch(() => {});
  return emb;
}

async function embeddingFor(meta: PostMeta): Promise<Embedding> {
  const existing = await loadEmbedding(meta.id);
  if (existing && existing.at >= meta.updatedAt - 2000) return existing;
  return saveEmbedding(meta);
}

/* ---- topic search + source packs (used by the Content Workshop) ---- */

/** Per-post search document, rebuilt only when the post changes. */
const FIND_DOC_VERSION = 3;
const findIndex = new Map<string, { at: number; ver: number; doc: FindDoc }>();

async function findDocFor(meta: PostMeta): Promise<FindDoc> {
  const cached = findIndex.get(meta.id);
  if (cached && cached.at === meta.updatedAt && cached.ver === FIND_DOC_VERSION) return cached.doc;
  const pub = publicMeta(meta);
  const transcript: string[] = [];
  for (const s of meta.slides) {
    if (s.transcript.status !== "done") continue;
    transcript.push((await loadTranscript(meta.id, s.index)).map((w) => w.text).join(" "));
  }
  const comments: string[] = [];
  const walk = (list: Comment[]) => {
    for (const cm of list) {
      if (!cm.lowValue) comments.push(cm.text);
      if (cm.replies?.length) walk(cm.replies);
    }
  };
  walk((await loadComments(meta.id))?.comments ?? []);
  const doc = buildFindDoc({
    id: meta.id,
    kind: meta.kind,
    idea: [meta.idea?.title ?? "", meta.idea?.takeaway ?? ""],
    slides: [
      pub.slides[0]?.vision.hook ?? "",
      ...pub.slides.flatMap((s) => [s.caption ?? "", s.vision.onScreenText ?? ""]),
    ],
    caption: [
      meta.caption,
      `@${meta.creator.username}`,
      meta.creator.fullName ?? "",
      tagsHaystack(meta.tags),
    ],
    transcript: transcript.join("\n"),
    comments: comments.join("\n"),
    vector: (await embeddingFor(meta)).vector,
    virality: virality(meta.counts),
    takenAt: meta.takenAt,
  });
  findIndex.set(meta.id, { at: meta.updatedAt, ver: FIND_DOC_VERSION, doc });
  return doc;
}

/** Posts the user may read, in the order asked; unknown or foreign ids are skipped. */
export async function postsForUser(ids: string[], user: SessionUser): Promise<ReturnType<typeof publicMeta>[]> {
  const out: ReturnType<typeof publicMeta>[] = [];
  for (const id of ids) {
    if (!okId(id)) continue;
    const m = await readMeta(id);
    if (m && canSee(m, user)) out.push(publicMeta(m));
  }
  return out;
}

const slideMime = (s: Slide) => s.mime || (s.kind === "video" ? "video/mp4" : "image/jpeg");

/** Every ready file of the posts this user can see, for a Workshop session's sources (the AI Editor fetches them to the Mac). */
export async function sourceFilesFor(postIds: string[], user: SessionUser): Promise<{ postId: string; index: number; name: string; mime: string; durationS?: number }[]> {
  const out = [];
  for (const id of postIds) {
    const m = okId(id) ? await readMeta(id) : null;
    if (!m || !canSee(m, user)) continue;
    for (const s of m.slides) {
      if (!s.file || !existsSync(abs(m.id, s.file))) continue;
      out.push({ postId: m.id, index: s.index, name: `${m.shortcode}-${s.index}${path.extname(s.file)}`, mime: slideMime(s), ...(s.durationS ? { durationS: s.durationS } : {}) });
    }
  }
  return out;
}

/** One ready slide file of a post this user can see: its path and type (null when not theirs or not there). */
export async function sourceFileOf(postId: string, index: number, user: SessionUser): Promise<{ path: string; mime: string } | null> {
  const m = okId(postId) ? await readMeta(postId) : null;
  const s = m && canSee(m, user) ? m.slides.find((x) => x.index === index) : undefined;
  if (!m || !s?.file || !existsSync(abs(m.id, s.file))) return null;
  return { path: abs(m.id, s.file), mime: slideMime(s) };
}

/** How many posts the Workshop reads in the current workspace (libraryForWorkshop's rule, without reading them). */
export async function libraryCountFor(user: SessionUser): Promise<number> {
  const projectId = await resolveProjectId(user);
  const scope = await projectScope(user, projectId);
  return (await allMetas()).filter((m) => listedFor(m, user) && scope.postIn(m) && postInProject(m, projectId, { mine: scope.mine })).length;
}

export interface SourcePack {
  id: string;
  handle: string;
  kind: PostKind;
  url: string;
  markdown: string;
  chars: number;
  truncated: boolean;
  savedFor?: PostMeta["savedFor"];
}

/** Markdown packs (caption, slide text, transcripts, top comments) trimmed to a reading budget. */
export async function packPostsForUser(
  ids: string[],
  user: SessionUser,
  opts: { perPost?: number; total?: number; comments?: boolean; parts?: SourcePart[] } = {},
): Promise<{ packs: SourcePack[]; warning?: string; missing: string[] }> {
  const wants = (part: SourcePart) => !opts.parts || opts.parts.includes(part);
  const packs: SourcePack[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    const m = okId(id) ? await readMeta(id) : null;
    if (!m || !canSee(m, user)) {
      missing.push(id);
      continue;
    }
    const pub = publicMeta(m);
    const transcripts: Record<number, TranscriptWord[]> = {};
    if (wants("transcript")) {
      for (const s of m.slides) {
        if (s.transcript.status === "done") transcripts[s.index] = await loadTranscript(m.id, s.index);
      }
    }
    const comments = opts.comments === false || !wants("comments") ? [] : selectTopComments((await loadComments(m.id))?.comments ?? []);
    const markdown = postToMarkdown(pub, transcripts, comments, { parts: opts.parts });
    packs.push({
      id: m.id,
      handle: m.creator.username,
      kind: m.kind,
      url: m.url,
      markdown,
      chars: markdown.length,
      truncated: false,
      savedFor: m.savedFor,
    });
  }
  const fitted = fitPacks(packs, opts);
  return { packs: fitted.packs, warning: fitted.warning, missing };
}

/* ---- the Workshop's folder on the Mac ---- */

const fullPacks = new Map<string, { at: number; markdown: string }>();

/** A post in full (slide text, transcript, caption, top comments), remembered until the post changes. */
async function fullPack(m: PostMeta): Promise<string> {
  const hit = fullPacks.get(m.id);
  if (hit && hit.at === m.updatedAt) return hit.markdown;
  const transcripts: Record<number, TranscriptWord[]> = {};
  for (const s of m.slides) {
    if (s.transcript.status === "done") transcripts[s.index] = await loadTranscript(m.id, s.index);
  }
  const markdown = postToMarkdown(publicMeta(m), transcripts, selectTopComments((await loadComments(m.id))?.comments ?? []));
  fullPacks.set(m.id, { at: m.updatedAt, markdown });
  return markdown;
}

/**
 * Every post on the linked (or "my") account: the Analyzer's catalog row, plus the library's full text when it has the post.
 */
export async function ownPostsForWorkshop(user: SessionUser, accountId?: string | null): Promise<{ handle: string; posts: OwnPost[] } | null> {
  if (accountId === null) return null; // a project with no Instagram linked: no "my posts", never another brand's
  const listed = (await allAccounts()).filter((a) => listedAccount(a, user));
  const acc = (accountId ? listed.find((a) => a.id === accountId) : undefined) ?? listed.find((a) => a.mine && a.owner === user.username);
  if (!acc) return null;
  const handle = acc.username.toLowerCase();
  const byCode = new Map<string, PostMeta>();
  for (const m of await allMetas()) if (canSee(m, user) && m.platform !== "youtube" && m.creator.username.toLowerCase() === handle) byCode.set(m.shortcode, m);
  const posts: OwnPost[] = [];
  for (const item of await loadCatalog(acc.id)) {
    const m = byCode.get(item.shortcode);
    const slides = m?.kind === "carousel" ? m.slides.map((s) => s.vision.onScreenText ?? "").filter((t) => t.trim()) : undefined;
    posts.push({ item, markdown: m ? await fullPack(m) : undefined, ...(slides?.length ? { slides } : {}) });
  }
  return { handle: acc.username, posts };
}

/**
 * One of the user's own posts by its shortcode: the account's synced catalog first; a post too new to be synced is looked for in the last few the
 * Graph lists, when the account is the one the Graph token belongs to.
 */
export async function findOwnPost(user: SessionUser, shortcode: string, accountId?: string | null): Promise<{ handle: string; post: OwnPost } | null> {
  const own = await ownPostsForWorkshop(user, accountId);
  if (!own) return null;
  const hit = own.posts.find((p) => p.item.shortcode === shortcode);
  if (hit) return { handle: own.handle, post: hit };
  const acc = (await allAccounts()).find((a) => a.owner === user.username && a.username.toLowerCase() === own.handle.toLowerCase());
  const creds = graphCredsFor(acc);
  if (!acc || !creds) return null;
  const recent = await withGraphCreds(creds, () => fetchMineCatalog({ cap: 12 })).catch(() => null);
  const item = recent?.items.find((i) => i.shortcode === shortcode);
  return item ? { handle: own.handle, post: { item } } : null;
}

/** What suggestOwnPosts last read per person and account, kept a minute: opening piece after piece reads the post files and asks Instagram once. */
const ownPostsRead = new Map<string, { at: number; posts: OwnPost[] }>();

/**
 * The user's own posts that a finished piece most likely became (see likelyPosts). Read from the synced catalog plus the
 * last few the Instagram login lists, so a post made minutes ago is there too.
 */
export async function suggestOwnPosts(user: SessionUser, text: string, accountId?: string | null, taken: string[] = []): Promise<PostHint[]> {
  const accounts = await allAccounts();
  // an account the person may not see is never swapped for their own (ownPostsForWorkshop falls back to it)
  if (accountId && !accounts.some((a) => a.id === accountId && listedAccount(a, user))) return [];
  const key = `${user.username}\n${accountId ?? ""}`;
  let read = ownPostsRead.get(key);
  if (!read || Date.now() - read.at > 60_000) {
    const own = await ownPostsForWorkshop(user, accountId);
    if (!own) return [];
    const posts = [...own.posts];
    const acc = accounts.find((a) => a.owner === user.username && a.username.toLowerCase() === own.handle.toLowerCase());
    const creds = graphCredsFor(acc);
    if (creds) {
      const recent = await withGraphCreds(creds, () => fetchMineCatalog({ cap: 12 })).catch(() => null);
      for (const item of recent?.items ?? []) if (!posts.some((p) => p.item.shortcode === item.shortcode)) posts.push({ item });
    }
    read = { at: Date.now(), posts };
    ownPostsRead.set(key, read);
  }
  return likelyPosts(text, read.posts, taken).map(({ post: { item }, match }) => ({
    url: item.url,
    shortcode: item.shortcode,
    takenAt: item.takenAt,
    caption: (item.caption ?? item.captionPreview ?? "").slice(0, 140),
    ...(item.thumbnailUrl ? { thumbnailUrl: item.thumbnailUrl } : {}),
    match,
  }));
}

/**
 * The stored comments on some of the user's own posts, read from files only (nothing is fetched): Graph's thread where
 * it has one, else the Content Analyzer's read. For the persona builder. `accountId` is one ownAccountContextFor gave.
 */
export async function storedOwnComments(user: SessionUser, accountId: string, shortcodes: string[]): Promise<Record<string, Comment[]>> {
  const graph = await readFile(accountGraphCommentsPath(accountId), "utf-8").then((t) => JSON.parse(t) as Record<string, Comment[]>, () => ({}) as Record<string, Comment[]>);
  const out: Record<string, Comment[]> = Object.fromEntries(shortcodes.map((s) => [s, graph[s] ?? []]));
  const want = new Set(shortcodes.filter((s) => !out[s]!.length));
  if (!want.size) return out;
  for (const m of await allMetas()) if (want.has(m.shortcode) && canSee(m, user)) out[m.shortcode] = (await loadComments(m.id))?.comments ?? [];
  return out;
}

/**
 * The comments on one of the user's own posts, for a Workshop share link's Questions: the
 * Graph thread (read again when `fresh`; scraped instead when Graph sends no names), or the Analyzer's scrape; and the
 * account's own earlier replies to comments, across its posts, as examples of how it answers.
 */
export async function ownPostComments(
  user: SessionUser,
  shortcode: string,
  fresh: boolean,
  accountId?: string | null,
): Promise<{ handle?: string; caption?: string; comments: Comment[]; replies: Array<{ comment: string; reply: string }> }> {
  const listed = (await allAccounts()).filter((a) => listedAccount(a, user));
  const accounts = accountId ? listed.filter((a) => a.id === accountId) : accountId === null ? [] : listed.filter((a) => a.mine);
  let acc: AccountMeta | undefined;
  let item: CatalogItem | undefined;
  for (const a of accounts) {
    item = (await loadCatalog(a.id)).find((i) => i.shortcode === shortcode);
    if (item) {
      acc = a;
      break;
    }
  }
  let graph: Record<string, Comment[]> = {};
  if (acc) {
    const creds = graphCredsFor(acc);
    if (fresh && item?.graphId && creds) {
      const list = (await withGraphCreds(creds, () => fetchMineComments([item.graphId!], { limit: MAX_COMMENTS }))).get(item.graphId);
      if (list?.length) await saveGraphComments(acc.id, { [shortcode]: list });
    }
    graph = await readFile(accountGraphCommentsPath(acc.id), "utf-8").then((t) => JSON.parse(t) as Record<string, Comment[]>, () => ({}));
  }
  const meta = (await allMetas()).find((m) => m.shortcode === shortcode && canSee(m, user));
  // one source, never both: Graph's ids and Apify's aren't known to match, and a merge could list a comment twice
  let comments = graph[shortcode] ?? [];
  if (!comments.length) comments = (meta ? await loadComments(meta.id) : null)?.comments ?? [];
  // Graph sends no usernames without Meta's comment permission (every one reads "instagram"), so the author's own replies
  // can't be told apart; when asked to read again, the post is scraped instead (the visitor's Apify key)
  if (fresh && !comments.some((c) => c.user.id)) {
    const postUrl = `https://www.instagram.com/p/${shortcode}/`;
    const viaSession = (await ingestGate(user.username)).mode === "session";
    const scraped = await (viaSession ? readSessionComments(user.username, postUrl, MAX_COMMENTS) : fetchCommentsViaApify(postUrl, { username: user.username, cap: MAX_COMMENTS })).catch(() => null);
    if (scraped?.comments.length) comments = scraped.comments;
  }
  const handle = (acc?.username ?? meta?.creator.username)?.toLowerCase();
  const replies: Array<{ comment: string; reply: string; at: number }> = [];
  if (handle) {
    for (const list of Object.values(graph))
      for (const c of list)
        for (const r of c.replies ?? []) if (r.user.username.toLowerCase() === handle && c.text.trim() && r.text.trim()) replies.push({ comment: c.text, reply: r.text, at: r.createdAt });
  }
  return {
    handle,
    caption: item?.caption ?? meta?.caption,
    comments,
    replies: replies.sort((a, b) => b.at - a.at).slice(0, 40).map(({ comment, reply }) => ({ comment, reply })),
  };
}

/**
 * Saved posts and followed accounts from before projects were kept apart go into `projectId` (once, see
 * scopeOldRecords in workshop.ts). The user's own accounts and their posts are left to follow the project that links them.
 */
export async function scopeOldAnalyzer(user: SessionUser, projectId: string): Promise<{ posts: number; accounts: number }> {
  const links = await accountProjects(user.username);
  const accounts = (await allAccounts()).filter((a) => a.owner === user.username);
  const own = accounts.filter((a) => a.mine || links.has(a.id));
  let posts = 0;
  for (const m of await allMetas()) {
    if (m.owner !== user.username || m.projectId || own.some((a) => accountOwnsPost(a, m))) continue;
    m.projectId = projectId;
    await persist(m);
    posts++;
  }
  let n = 0;
  for (const a of accounts) {
    if (a.projectId || own.includes(a)) continue;
    a.projectId = projectId;
    await persistAccount(a);
    n++;
  }
  return { posts, accounts: n };
}

/** The user's whole Analyzer library in this project (every shelf), each post in full. */
export async function libraryForWorkshop(user: SessionUser, projectId?: string): Promise<LibraryPost[]> {
  const out: LibraryPost[] = [];
  const scope = await projectScope(user, projectId);
  for (const m of await allMetas()) {
    if (!listedFor(m, user) || !scope.postIn(m) || !postInProject(m, projectId, { mine: scope.mine })) continue;
    out.push({
      id: m.id,
      handle: m.creator.username,
      kind: m.kind,
      takenAt: m.takenAt,
      plays: m.counts.plays,
      idea: m.idea?.title,
      savedFor: m.savedFor,
      markdown: await fullPack(m),
    });
  }
  return out;
}

function parseUserTags(raw: unknown[]): Tag[] {
  const out: Tag[] = [];
  for (const item of raw) {
    const tag =
      typeof item === "string"
        ? coerceTag({ label: item, kind: "custom" }, "user")
        : coerceTag(item, "user");
    if (tag) out.push({ ...tag, source: "user" });
  }
  return out;
}

/* ---- media: the post-media computer task (work/tasks/social-prints.ts) ---- */

/** A run that waits for one of the owner's computers to make its media: it stops here and goes on when it comes. */
class WaitsForComputer extends Error {}

/**
 * The media `want` asks for, of the slides that lack it: made by the post-media task, here where the server's video work
 * is on (filed before this returns), else on one of the owner's computers: then WaitsForComputer, with its line.
 */
async function postMedia(
  meta: PostMeta,
  user: SessionUser,
  want: { prepare?: boolean; fingerprint?: boolean; wav?: boolean; frames?: boolean },
  covers: (i: number) => string | undefined = () => undefined,
): Promise<void> {
  const id = meta.id;
  const files: Record<string, string> = {};
  const slides: PostMediaSlide[] = [];
  for (const s of meta.slides) {
    if (!s.file || !existsSync(abs(id, s.file))) continue;
    const video = s.kind === "video";
    const ask: PostMediaSlide = {
      index: s.index,
      kind: s.kind,
      file: `slide-${nn(s.index)}`,
      durationS: s.durationS,
      hasAudio: s.hasAudio,
      cover: covers(s.index),
      ...(want.prepare ? { prepare: true, thumb: existsSync(thumbJpeg(id, s.index)), vision: existsSync(visionJpeg(id, s.index)) } : {}),
      ...(want.fingerprint && !s.fingerprint ? { fingerprint: true } : {}),
      ...(want.wav && video && s.transcript.status === "pending" && s.hasAudio !== false && !existsSync(wavPath(id, s.index)) ? { wav: true } : {}),
      ...(want.frames && video && s.vision.status === "pending" && !visionFramesHere(id, s) ? { frames: true } : {}),
    };
    if (!ask.prepare && !ask.fingerprint && !ask.wav && !ask.frames) continue;
    files[ask.file] = abs(id, s.file);
    slides.push(ask);
  }
  if (!slides.length) return;
  const r = await startTask<PostMediaInput, unknown>("post-media", id, user.username, null, { post: id, slides, files, visionFrames: VISION_FRAMES });
  if (r.state === "queued") throw new WaitsForComputer(r.line ?? "");
}

/** The vision frames of a video slide, where its slide text reads them (named by their ms). */
const visionFrame = (id: string, i: number, ms: number) => path.join(postFramesDir(id, i), `${ms}.jpg`);
const visionFramesHere = (id: string, s: Slide) =>
  !!s.durationS && frameSampleTimes(s.durationS, VISION_FRAMES).every((t) => existsSync(visionFrame(id, s.index, Math.round(t * 1000))));

/** The post-media task failed for good: a run that waited for it fails as a run does, and Retry offers its jobs. */
export async function postMediaFailed(input: PostMediaInput, error: string): Promise<void> {
  if (active.has(input.post)) return; // the run that asked has the error itself
  const meta = await readMeta(input.post);
  if (!meta || meta.status !== "processing" || meta.step !== "computer") return;
  meta.status = move(POST_STATUS_MOVES, meta.status, "error", "post");
  meta.step = undefined;
  meta.error = error;
  meta.jobs = (meta.jobs ?? []).map((j) => (j.status === "running" || j.status === "pending" ? { ...j, status: "error" as JobStatus, error } : j));
  await persist(meta);
}

/**
 * The post-media task's result filed on its post (the task's apply, on the server): the slides' sizes, previews,
 * fingerprints, sound and frames. A run that waited for it goes on.
 */
export async function filePostMedia(input: PostMediaInput, done: PostMediaDone[], files: Record<string, string>): Promise<void> {
  const id = input.post;
  const live = active.get(id);
  const meta = live ?? (await readMeta(id));
  if (!meta) return; // deleted meanwhile
  for (const r of done) {
    const slide = meta.slides.find((s) => s.index === r.index);
    if (!slide) continue;
    const n = nn(r.index);
    if (r.durationS) slide.durationS = r.durationS;
    if (r.hasAudio !== undefined) {
      slide.hasAudio = r.hasAudio;
      if (!r.hasAudio) slide.transcript = { status: "skipped" };
    }
    if (r.width && r.height) {
      slide.width = r.width;
      slide.height = r.height;
    }
    if (r.fingerprint) slide.fingerprint = r.fingerprint;
    if (files[`thumb-${n}.jpg`]) await keep(files[`thumb-${n}.jpg`]!, thumbJpeg(id, r.index));
    if (files[`vision-${n}.jpg`]) await keep(files[`vision-${n}.jpg`]!, visionJpeg(id, r.index));
    if (files[`audio-${n}.wav`]) await keep(files[`audio-${n}.wav`]!, wavPath(id, r.index));
    for (const ms of r.frames ?? []) await keep(files[`frame-${n}-${ms}.jpg`]!, visionFrame(id, r.index, ms));
    if (r.prepared) slide.thumb = existsSync(thumbJpeg(id, r.index)) ? `thumbs/${n}.jpg` : undefined;
  }
  // the run that asked holds the post: it goes on and saves it
  if (live) return;
  if (meta.status === "processing" && meta.step === "computer") {
    const user = sessionUserFor(meta.owner);
    const pending = (meta.jobs ?? []).filter((j) => j.status === "running" || j.status === "pending").map((j) => j.type);
    if (user && pending.length) {
      enqueue(meta, user, pending, { computed: true });
      return persist(meta);
    }
  }
  await afterWrite(id, async () => {
    if (!active.has(id)) await writeFile(metaPath(id), JSON.stringify(meta)).catch(() => {});
  });
}

/** The earliest post in this user's library carrying the same media, slide for slide. */
async function findSameMedia(meta: PostMeta, user: SessionUser): Promise<PostMeta | null> {
  const mine = meta.slides.map((s) => s.fingerprint);
  if (!mine.length || mine.some((f) => !f)) return null;
  let best: PostMeta | null = null;
  for (const m of await allMetas()) {
    if (m.id === meta.id || !listedFor(m, user)) continue;
    if (m.slides.length !== meta.slides.length) continue;
    if (!samePost(mine, m.slides.map((s) => s.fingerprint))) continue;
    if (!best || m.createdAt < best.createdAt) best = m;
  }
  return best;
}

function markDuplicate(meta: PostMeta, original: PostMeta): void {
  meta.duplicateOf = original.id;
  const when = original.takenAt ? ` from ${new Date(original.takenAt).toISOString().slice(0, 10)}` : "";
  pushWarning(
    meta,
    `Same media as @${original.creator.username}'s post${when}, already saved: transcript, on-screen text, comments and tags skipped`,
  );
  for (const s of meta.slides) {
    if (s.transcript.status === "pending") s.transcript = { status: "skipped" };
    if (s.vision.status === "pending") s.vision = { status: "skipped" };
  }
  if (meta.comments.status === "pending") meta.comments = { ...meta.comments, status: "skipped" };
}

/** Undo the duplicate skip so an explicit "run anyway" has parts to work on. */
function reopenSkippedParts(meta: PostMeta): void {
  for (const s of meta.slides) {
    if (s.kind === "video" && s.transcript.status === "skipped" && s.hasAudio !== false) {
      s.transcript = { status: "pending" };
    }
    if (s.vision.status === "skipped" && s.file) s.vision = { status: "pending" };
  }
  if (meta.comments.status === "skipped") meta.comments = { ...meta.comments, status: "pending" };
}

async function mapLimit<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      while (next < items.length) {
        const item = items[next++];
        await fn(item);
      }
    },
  );
  await Promise.all(workers);
}

function crawlProgress(meta: PostMeta, hi: number): () => void {
  const t = setInterval(() => {
    if (active.get(meta.id) !== meta) return;
    if (meta.progress >= hi - 0.01) return;
    meta.progress = Math.min(hi - 0.01, meta.progress + 0.01);
    void persist(meta);
  }, 700);
  return () => clearInterval(t);
}

export const errorMessage = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

function pushWarning(meta: PostMeta, text: string): void {
  meta.warnings = [...(meta.warnings ?? []).filter((w) => w !== text), text].slice(-12);
}

const TRANSCRIPTS_SKIPPED = "Transcripts skipped:";

/**
 * A post whose transcripts were skipped for want of a speech engine (wavBlock) gets them on its next run once one is
 * there: its videos wait again, the step is open and the warning goes. True when it reopened them.
 */
export function reopenSkippedTranscripts(meta: PostMeta, user: SessionUser): boolean {
  if (!meta.warnings?.some((w) => w.startsWith(TRANSCRIPTS_SKIPPED)) || wavBlock(user, getPostTranscriptLanguages(meta.id))) return false;
  for (const s of meta.slides) if (s.kind === "video" && s.transcript.status === "skipped" && s.hasAudio !== false) s.transcript = { status: "pending" };
  meta.jobs = patchJob(meta.jobs, "transcript", { status: "pending" });
  meta.warnings = meta.warnings.filter((w) => !w.startsWith(TRANSCRIPTS_SKIPPED));
  return true;
}

/* ---- pipeline ---- */

function newSlide(info: PostInfo["slides"][number]): Slide {
  return {
    index: info.index,
    kind: info.kind,
    file: "",
    mime: "",
    width: info.width,
    height: info.height,
    bytes: 0,
    durationS: info.durationS,
    accessibilityCaption: info.accessibilityCaption,
    caption: info.caption,
    transcript: { status: info.kind === "video" ? "pending" : "skipped" },
    vision: { status: "pending" },
  };
}

function applyInfo(meta: PostMeta, info: PostInfo, includeSlides: boolean): void {
  meta.shortcode = info.shortcode;
  meta.mediaId = info.mediaId;
  meta.kind = info.kind;
  meta.url = info.url;
  meta.creator = info.creator;
  meta.takenAt = info.takenAt;
  meta.caption = info.caption;
  meta.counts = { ...info.counts, fetchedAt: Date.now() };
  if (!meta.pulledAt) {
    meta.pulledAt = Date.now();
    if (meta.takenAt) meta.ageAtPullMs = Math.max(0, meta.pulledAt - meta.takenAt);
  }
  if (!includeSlides) return;
  const sameShape =
    meta.slides.length === info.slides.length &&
    meta.slides.every((s, i) => s.kind === info.slides[i].kind);
  if (!sameShape) {
    meta.slides = info.slides.map(newSlide);
    meta.bytes = 0;
    return;
  }
  meta.slides = meta.slides.map((s, i) => ({
    ...s,
    width: info.slides[i].width || s.width,
    height: info.slides[i].height || s.height,
    durationS: info.slides[i].durationS ?? s.durationS,
    accessibilityCaption: info.slides[i].accessibilityCaption ?? s.accessibilityCaption,
    caption: info.slides[i].caption ?? s.caption,
  }));
}

async function resetParts(meta: PostMeta): Promise<void> {
  await rm(mediaDir(meta.id), { recursive: true, force: true }).catch(() => {});
  await rm(transcriptsDir(meta.id), { recursive: true, force: true }).catch(() => {});
  meta.bytes = 0;
  meta.slides = meta.slides.map((s) => ({
    ...s,
    file: "",
    bytes: 0,
    transcript: { status: s.kind === "video" ? "pending" : "skipped" },
    vision: { status: "pending" },
  }));
}

async function downloadSlides(
  meta: PostMeta,
  info: PostInfo,
  signal: AbortSignal,
): Promise<void> {
  const id = meta.id;
  await mkdir(mediaDir(id), { recursive: true });
  let total = meta.slides.reduce(
    (n, s) => n + (s.file && existsSync(abs(id, s.file)) ? s.bytes : 0),
    0,
  );
  for (const [i, src] of info.slides.entries()) {
    const slide = meta.slides[i];
    if (slide.file && slide.bytes > 0 && existsSync(abs(id, slide.file))) continue;
    const tmp = path.join(mediaDir(id), `${nn(i)}.download`);
    const { bytes, mime } = await downloadToFile(src.url, tmp, {
      maxBytes: Math.min(MAX_SLIDE_BYTES, MAX_POST_BYTES - total),
      signal,
      fallbackMime: src.kind === "video" ? "video/mp4" : "image/jpeg",
    });
    const name = `${nn(i)}.${extensionFor(mime)}`;
    await rename(tmp, path.join(mediaDir(id), name));
    slide.file = `media/${name}`;
    slide.mime = mime;
    slide.bytes = bytes;
    total += bytes;
    meta.bytes = total;
    meta.progress = 0.1 + 0.35 * ((i + 1) / info.slides.length);
    await persist(meta);
  }
  meta.bytes = total;
}

const YT_IMAGE_HOST = /(^|\.)ytimg\.com$/i;

/** YouTube's thumbnail is the post's picture (the Instagram CDN allow-list does not cover it). */
async function downloadYoutubeThumb(meta: PostMeta, info: PostInfo, signal: AbortSignal): Promise<void> {
  const src = info.slides[0];
  const slide = meta.slides[0];
  if (!src || !slide) return;
  const url = new URL(src.url);
  if (url.protocol !== "https:" || !YT_IMAGE_HOST.test(url.hostname)) {
    throw new Error(`Thumbnail address not allowed: ${url.hostname}`);
  }
  const res = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
  if (!res.ok) throw new Error("Could not download the YouTube thumbnail");
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > THUMB_MAX_BYTES) throw new Error("YouTube thumbnail is empty or too large");
  await mkdir(mediaDir(meta.id), { recursive: true });
  await writeFile(path.join(mediaDir(meta.id), `${nn(slide.index)}.jpg`), buf);
  slide.file = `media/${nn(slide.index)}.jpg`;
  slide.mime = "image/jpeg";
  slide.bytes = buf.length;
  meta.bytes = buf.length;
}

/** YouTube captions as the transcript file Browse and the Workshop already read (slide 0). */
async function saveYoutubeTranscript(meta: PostMeta, info: PostInfo): Promise<boolean> {
  if (!meta.slides.length) meta.slides = info.slides.map(newSlide);
  const slide = meta.slides[0];
  if (!slide || !info.words?.length) return false;
  await mkdir(transcriptsDir(meta.id), { recursive: true });
  await writeFile(transcriptPath(meta.id, slide.index), JSON.stringify({ words: info.words }));
  slide.transcript = { status: "done", words: info.words.length };
  return true;
}

/**
 * The languages a Workshop project asked a post's transcript in (transcribeForUser), read when its transcript is made;
 * a post with none is heard in its owner's Voice languages. Persisted atomically in `$IG_ROOT/ask-in.json` so a
 * server restart before transcription finishes still uses the project's requested languages.
 */
const MAX_ASK_IN = 2_000;
const askInFile = () => path.join(IG_ROOT, "ask-in.json");
const askIn = new Map<string, string[]>();
let askInLoaded = false;

function ensureAskInLoaded(): void {
  if (askInLoaded) return;
  askInLoaded = true;
  if (process.env.VITEST && !process.env.DATA_DIR) return;
  try {
    const raw = JSON.parse(readFileSync(askInFile(), "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    for (const [id, langs] of Object.entries(raw as Record<string, unknown>)) {
      if (!Array.isArray(langs)) continue;
      const clean = langs.filter((x): x is string => typeof x === "string" && x.length > 0);
      if (clean.length) askIn.set(id, clean);
    }
  } catch {
    /* first run or unreadable file */
  }
}

function persistAskIn(): void {
  if (process.env.VITEST && !process.env.DATA_DIR) return;
  while (askIn.size > MAX_ASK_IN) {
    const oldest = askIn.keys().next().value;
    if (oldest === undefined) break;
    askIn.delete(oldest);
  }
  const file = askInFile();
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  const obj: Record<string, string[]> = {};
  for (const [k, v] of askIn) obj[k] = v;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(tmp, JSON.stringify(obj));
    renameSync(tmp, file);
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
  }
}

export function getPostTranscriptLanguages(id: string): string[] | undefined {
  ensureAskInLoaded();
  return askIn.get(id);
}

export function setPostTranscriptLanguages(id: string, languages: string[]): void {
  ensureAskInLoaded();
  const clean = languages.filter((x) => typeof x === "string" && x.length > 0);
  if (!clean.length) return;
  askIn.delete(id);
  askIn.set(id, clean);
  persistAskIn();
}

function clearPostTranscriptLanguages(id: string): void {
  ensureAskInLoaded();
  if (askIn.delete(id)) persistAskIn();
}

/** Tests: clear in-memory askIn cache and reload from disk (simulates a server restart). */
export function reloadPostTranscriptLanguagesForTest(): void {
  askIn.clear();
  askInLoaded = false;
  ensureAskInLoaded();
}

async function transcribeSlide(
  meta: PostMeta,
  slide: Slide,
  user: SessionUser,
): Promise<void> {
  if (slide.kind !== "video" || slide.transcript.status === "done") return;
  if (slide.hasAudio === false) {
    slide.transcript = { status: "skipped" };
    return;
  }
  const id = meta.id;
  const wav = wavPath(id, slide.index);
  try {
    // cut by the post-media task (postMedia), on a computer or here
    if (!existsSync(wav)) throw new Error("The sound could not be read");
    const audio = await readFile(wav);
    const result = await transcribeAsSet(audio, user, { languages: getPostTranscriptLanguages(id), label: "Content Analyzer: post transcripts" });
    if ("error" in result) throw new Error(result.error);
    const words: TranscriptWord[] = result.words.map((w) => ({
      text: w.text,
      start: w.start,
      end: w.end,
    }));
    await mkdir(transcriptsDir(id), { recursive: true });
    await writeFile(transcriptPath(id, slide.index), JSON.stringify({ words }));
    slide.transcript = { status: "done", words: words.length };
  } catch (e) {
    slide.transcript = { status: "error", error: errorMessage(e).slice(0, 300) };
  } finally {
    await rm(wav, { force: true }).catch(() => {});
  }
}

async function visionSlide(
  meta: PostMeta,
  slide: Slide,
  user: SessionUser,
  signal: AbortSignal,
): Promise<void> {
  if (slide.vision.status === "done") return;
  const id = meta.id;
  const images: VisionImage[] = [];
  let frameTimes: number[] | undefined;
  try {
    if (slide.kind === "image") {
      const p = existsSync(visionJpeg(id, slide.index))
        ? visionJpeg(id, slide.index)
        : abs(id, slide.file);
      images.push({ jpegBase64: (await readFile(p)).toString("base64") });
    } else {
      frameTimes = frameSampleTimes(slide.durationS ?? 0, VISION_FRAMES);
      for (const t of frameTimes) {
        if (signal.aborted) throw new AiProviderError("Stopped", "ABORTED", false);
        // made by the post-media task (postMedia)
        const buf = await readFile(visionFrame(id, slide.index, Math.round(t * 1000))).catch(() => {
          throw new Error("A frame of the video could not be read");
        });
        images.push({ jpegBase64: buf.toString("base64") });
      }
    }
    // the pictures go to the Mac as files the run reads: a run with tools, so only shipped pack text
    const packText = await packInstructions(user.username, "analyzer.ideas", meta.projectId ?? null, { ai: aiFor(user, "analyzer", "Analyzer vision"), tools: true });
    const { value, provider } = await completeVisionWithFallback(
      packText ? `${VISION_SYSTEM}\n\n${packText}` : VISION_SYSTEM,
      visionUserText({
        creator: meta.creator.username,
        kind: meta.kind,
        index: slide.index,
        total: meta.slides.length,
        slideKind: slide.kind,
        durationS: slide.durationS,
        caption: meta.caption,
        frameTimes,
      }),
      images,
      signal,
      parseVisionPayload,
      user,
    );
    slide.vision = {
      status: "done",
      onScreenText: value.onScreenText || undefined,
      textKind: value.textKind,
      description: value.description || undefined,
      hook: slide.index === 0 ? value.hook : undefined,
      frames: frameTimes?.length,
      provider,
    };
    bumpUsage(user.username, { aiRuns: 1 });
  } catch (e) {
    if (e instanceof AiProviderError && e.code === "ABORTED") throw e;
    slide.vision = { status: "error", error: errorMessage(e).slice(0, 300) };
  }
}

async function setStep(meta: PostMeta, step: PostStep, progress: number): Promise<void> {
  meta.step = step;
  meta.progress = progress;
  await persist(meta);
}

async function loadPostInfo(
  meta: PostMeta,
  mode: IngestMode,
  username: string,
  signal?: AbortSignal,
): Promise<{ raw: unknown; info: PostInfo }> {
  if (meta.platform === "youtube") {
    // YouTube always goes through Apify, whatever mode Instagram uses.
    const ref = parseYoutubeUrl(meta.url);
    if (!ref) throw new InstagramError("Not a YouTube link", "NOT_FOUND", false);
    return fetchYoutubeViaApify(ref, { username, signal });
  }
  if (mode === "session") return readSessionPostInfo(username, meta.url, signal);
  const pre = infoPrefetch.get(meta.id);
  infoPrefetch.delete(meta.id);
  if (pre) {
    const hit = await pre.catch(() => null);
    if (hit) return hit;
  }
  return postBatcherFor(username).request(meta.url, meta.kind === "reel");
}

async function findAccount(
  user: SessionUser,
  igUserId: string,
  username: string,
): Promise<AccountMeta | null> {
  // The user's own record (an admin also takes one from before accounts had owners). Never another owner's copy of
  // the same handle: a post filed there, or "my account" set on it, was lost to the person who typed the handle.
  const all = (await allAccounts())
    .filter((a) => a.owner === user.username || (user.role === "admin" && !a.owner))
    .sort((a, b) => Number(b.owner === user.username) - Number(a.owner === user.username));
  if (igUserId) {
    const byId = all.find((a) => a.igUserId && a.igUserId === igUserId);
    if (byId) return byId;
  }
  const handle = username.toLowerCase();
  return all.find((a) => a.username.toLowerCase() === handle) ?? null;
}

let accountLock: Promise<void> = Promise.resolve();

/** Serialized: two posts by the same creator in flight at once must share one account. */
async function ensureAccountForCreator(meta: PostMeta, user: SessionUser): Promise<void> {
  const prev = accountLock;
  let release!: () => void;
  accountLock = new Promise<void>((r) => (release = r));
  await prev;
  try {
    await ensureAccountForCreatorUnlocked(meta, user);
  } finally {
    release();
  }
}

async function ensureAccountForCreatorUnlocked(
  meta: PostMeta,
  user: SessionUser,
): Promise<void> {
  const username = meta.creator.username;
  const igUserId = meta.creator.id;
  if (!username && !igUserId) return;
  const existing = await findAccount(user, igUserId, username);
  const now = Date.now();
  const acc =
    existing ??
    ({
      id: randomUUID(),
      igUserId: igUserId || username,
      username: username || "instagram",
      fullName: meta.creator.fullName,
      owner: meta.owner ?? "",
      ...(meta.projectId ? { projectId: meta.projectId } : {}),
      tags: [],
      counts: { fetchedAt: 0 },
      status: "ready",
      progress: 1,
      createdAt: now,
      updatedAt: now,
    } satisfies AccountMeta);
  if (!existing) await persistAccount(acc);
  else if (username && acc.username !== username) {
    acc.username = username;
    if (meta.creator.fullName) acc.fullName = meta.creator.fullName;
    await persistAccount(acc);
  }
  meta.accountId = acc.id;
  if (acc.mine) delete meta.projectId;
  await saveCatalog(acc.id, mergeLibraryIntoCatalog(await loadCatalog(acc.id), [meta]));
}

async function recordPostSnapshot(meta: PostMeta, source: IngestMode): Promise<void> {
  await appendSnapshot(
    snapshotsPath(meta.id),
    snapshotFromCounts(meta.counts, source),
  );
}

function applyProfile(acc: AccountMeta, info: ProfileInfo): void {
  acc.igUserId = info.igUserId || acc.igUserId;
  acc.username = info.username || acc.username;
  acc.fullName = info.fullName ?? acc.fullName;
  acc.biography = info.biography ?? acc.biography;
  acc.profilePic = info.profilePic ?? acc.profilePic;
  acc.isPrivate = info.isPrivate ?? acc.isPrivate;
  acc.isVerified = info.isVerified ?? acc.isVerified;
  acc.counts = {
    followers: info.followers,
    following: info.following,
    posts: info.posts,
    fetchedAt: Date.now(),
  };
}

async function cacheAvatar(acc: AccountMeta, picUrl: string | undefined, signal?: AbortSignal): Promise<void> {
  if (!picUrl) return;
  try {
    await mkdir(accountDir(acc.id), { recursive: true });
    await downloadToFile(picUrl, accountAvatarPath(acc.id), {
      maxBytes: Math.min(THUMB_MAX_BYTES, 2 * 1024 * 1024),
      signal,
      fallbackMime: "image/jpeg",
    });
  } catch {
    /* keep the initial circle — CDN URLs expire and hotlink */
  }
}

async function snapshotAccount(acc: AccountMeta, source: Snapshot["source"]): Promise<void> {
  await appendSnapshot(accountSnapshotsPath(acc.id), {
    at: Date.now(),
    source,
    followers: acc.counts.followers,
    following: acc.counts.following,
    posts: acc.counts.posts,
  });
}

/** graph = the account's own login; session = an own account with no Meta login, through the Instagram sign-in of Media Library → Add from Instagram; discovery = another professional account through Meta's Business Discovery; apify = by handle. */
type AccountPullMode = IngestMode | "graph" | "discovery" | "session";

async function refreshProfile(
  acc: AccountMeta,
  url: string,
  mode: AccountPullMode,
  user: string,
  signal?: AbortSignal,
): Promise<void> {
  const info = await loadProfile(acc.username, url, mode, user, signal, acc.projectId);
  applyProfile(acc, info);
  await cacheAvatar(acc, info.profilePic, signal);
  // Business Discovery is Meta's Graph API too
  await snapshotAccount(acc, mode === "discovery" ? "graph" : mode);
}

async function loadProfile(
  username: string,
  url: string,
  mode: AccountPullMode,
  user: string,
  signal?: AbortSignal,
  projectId?: string,
): Promise<ProfileInfo> {
  if (mode === "graph") return fetchMineProfile({ signal });
  if (mode === "session") return readSessionProfile(user, username, signal);
  if (mode === "discovery") {
    const bd = await discovered(username, user, signal, projectId);
    if (bd) return bd.profile;
    // an account Meta can't read (a personal one), with no working Apify key: the Instagram sign-in
    if ((await ingestGate(user)).mode === "session") return readSessionProfile(user, username, signal);
  }
  return fetchProfileViaApify(url, { username: user, signal });
}

async function fetchAccountFeed(
  acc: AccountMeta,
  url: string,
  mode: AccountPullMode,
  user: string,
  cap: number,
  signal?: AbortSignal,
  after?: string,
  since?: number,
): Promise<CatalogPage> {
  if (mode === "graph") {
    if (!after) return fetchMineCatalogAll({ signal, since });
    return fetchMineCatalog({ cap, after, signal });
  }
  // the account's id is known after its first profile read: no second profile call
  if (mode === "session") return { items: await readSessionAccount(user, acc.username, cap, signal, /^\d+$/.test(acc.igUserId) ? acc.igUserId : undefined), more: false };
  if (mode === "discovery") {
    const bd = await discovered(acc.username, user, signal, acc.projectId);
    if (bd) return withApifyReels(bd.items, url, user, cap, signal);
    if ((await ingestGate(user)).mode === "session") return { items: await readSessionAccount(user, acc.username, cap, signal), more: false };
  }
  return fetchCatalogViaApify(url, { username: user, cap, signal });
}

/**
 * Business Discovery lists only the 25 newest grid posts, so reels kept off the grid are missing. With a working
 * Apify key the account's Reels tab is read too (one run) and merged; without one, or when that read fails, the
 * free list stands.
 */
async function withApifyReels(
  items: CatalogItem[],
  url: string,
  user: string,
  cap: number,
  signal?: AbortSignal,
): Promise<CatalogPage> {
  const apify = await readApify(user);
  if (!apify || apify.valid === false) return { items, more: false };
  const reels = await fetchCatalogViaApify(url, { username: user, cap, signal, tabs: ["reels"] }).catch((e) => {
    console.warn(`[instagram] reels tab not read: ${errorMessage(e)}`);
    return null;
  });
  if (!reels) return { items, more: false };
  const seen = new Set(items.map((i) => i.shortcode));
  const merged = [...items, ...reels.items.filter((i) => !seen.has(i.shortcode))];
  return { items: merged.sort((a, b) => b.takenAt - a.takenAt), more: false };
}

/**
 * Another account through Meta's Business Discovery on the person's own Instagram login: its profile and 25 newest
 * posts, free and official. Null when Meta cannot read it (a personal account, a handle it does not know) and the
 * person has an Apify key to read it instead; with no key the reason is the error.
 */
async function discovered(handle: string, user: string, signal?: AbortSignal, projectId?: string): Promise<{ profile: ProfileInfo; items: CatalogItem[] } | null> {
  try {
    const creds = discoveryCredsFor(user, projectId);
    if (!creds) return null;
    return await withGraphCreds(creds, () => fetchBusinessDiscovery(handle, { signal }));
  } catch (e) {
    if (signal?.aborted || !(await ingestGate(user)).ok) throw e;
    return null;
  }
}

async function accountPullMode(user: string, acc: AccountMeta): Promise<AccountPullMode> {
  if (mineUsesGraph(acc)) return "graph";
  if (acc.mine && hasInstagramSession(user)) return "session";
  if (discoveryCredsFor(user, acc.projectId)) return "discovery";
  const gate = await ingestGate(user);
  if (!gate.ok) throw new InstagramError(gate.error, "APIFY", false);
  return gate.mode;
}

type PublicGridScrape = PublicGridKeys & { items: CatalogItem[] };

function packPublicGrid(items: CatalogItem[], more: boolean, expected?: number): PublicGridScrape {
  return { ...publicGridFromCatalog(items, { more, expected }), items };
}

/**
 * The account's public grid, read logged out by the plug-in's reader (connectors.publicGrid). With no reader the
 * answer is empty and nothing is requested, so a public install never pays for a grid it cannot read.
 */
async function scrapeMinePublicGrid(acc: AccountMeta, user: string, signal?: AbortSignal): Promise<PublicGridScrape> {
  const empty: PublicGridScrape = { ok: false, complete: false, shortcodes: new Set(), ids: new Set(), items: [] };
  if (!publicGridReader()) return empty;
  // free logged-out crawl first; the paid Apify scrape only when it came back short
  const free = await fetchPublicGridKeys(acc.username, { signal });
  if (free.ok && free.complete) return { ...free, items: [] };
  const expected = free.expected;
  const apify = await readApify(user);
  if (apify && apify.valid !== false) {
    try {
      const url = canonicalProfileUrl(acc.username);
      const page = await fetchCatalogViaApify(url, { username: user, cap: MINE_CATALOG_CAP, signal, tabs: ["posts"] });
      const grid = packPublicGrid(page.items, page.more, expected);
      if (grid.ok) {
        for (const code of free.shortcodes) grid.shortcodes.add(code);
        if (expected !== undefined) grid.complete = grid.shortcodes.size >= expected;
        return grid;
      }
    } catch {
      /* the partial free grid below: never the account's own cookies, they can see trial reels */
    }
  }
  return { ...free, items: [] };
}

async function enrichMineCatalog(
  items: CatalogItem[],
  acc: AccountMeta,
  user: string,
  signal?: AbortSignal,
  known: CatalogItem[] = [],
): Promise<CatalogItem[]> {
  const knownCodes = new Set(known.map((row) => row.shortcode));
  const fresh = knownCodes.size ? items.filter((row) => !knownCodes.has(row.shortcode)) : items;
  const needShared = items
    .filter((row) => row.graphId && typeof row.isSharedToFeed !== "boolean")
    .map((row) => row.graphId!);
  // trial or public from the official login's is_shared_to_feed only: no crawl of Instagram's web pages, no paid scrape
  const [shared, publicGrid] = await Promise.all([
    fetchMineSharedToFeed(needShared, { signal }),
    scrapeMinePublicGrid(acc, user, signal),
  ]);
  const combined = mergeCatalog(publicGrid.items, items);
  let classified = applyMineVisibility(combined, shared, publicGrid);
  // new rows (never read) and known rows whose insights are over a week old; mergeGraph keeps a known row's read time, so a fresh one is skipped
  const insightIds = insightIdsToRead(classified);
  if (insightIds.length) {
    try {
      const reelIds = new Set(classified.filter((row) => row.kind === "reel" && row.graphId).map((row) => row.graphId!));
      const extra = await fetchMineInsights(insightIds, { signal, reelIds });
      const readAt = Date.now();
      classified = classified.map((row) => {
        const insights = row.graphId ? extra.get(row.graphId) : undefined;
        if (!insights || !row.graph) return row;
        return {
          ...row,
          insights,
          graph: { ...row.graph, insightsAt: readAt },
          counts: { ...row.counts, plays: row.counts.plays ?? insights.views },
        };
      });
    } catch {
      /* nested insights already tried on /media */
    }
  }
  const commentIds = (knownCodes.size ? fresh : classified)
    .map((row) => row.graphId)
    .filter((id): id is string => Boolean(id));
  try {
    const comments = await fetchMineComments(commentIds, { signal });
    const byShortcode: Record<string, Comment[]> = {};
    for (const row of classified) {
      if (!row.graphId) continue;
      const list = comments.get(row.graphId);
      if (list?.length) byShortcode[row.shortcode] = list;
    }
    if (Object.keys(byShortcode).length) await saveGraphComments(acc.id, byShortcode);
  } catch {
    /* catalog still useful without comment threads */
  }
  return classified;
}

type ProjectScope = Awaited<ReturnType<typeof projectScope>>;

/**
 * What one project's view holds. An account belongs to
 * the project that links it as its Instagram, else the one it was added in, else to every project; a post saved
 * with no project follows the account that posted it. "My account" is no longer in every project: only in its own.
 * No project = everything.
 */
async function projectScope(user: SessionUser, projectId?: string) {
  const links = await accountProjects(user.username);
  const accounts = (await allAccounts()).filter((a) => a.owner === user.username);
  const home = (a: AccountMeta) => links.get(a.id) ?? a.projectId;
  const accountIn = (a: AccountMeta) => !projectId || !home(a) || home(a) === projectId;
  const elsewhere = projectId ? accounts.filter((a) => !accountIn(a)) : [];
  const here = accounts.filter(accountIn);
  // the project's own account first, then whatever else says "mine" (isMine)
  const mine = here.find((a) => projectId && links.get(a.id) === projectId) ?? here.find((a) => isMine(a, links)) ?? null;
  return {
    accountIn,
    links,
    mine,
    postIn: (m: PostMeta) => !projectId || m.projectId === projectId || !elsewhere.some((a) => accountOwnsPost(a, m)),
  };
}

/** Listed posts in a project. Know-how posts only when `shelf` asks for them. */
async function metasInProject(
  user: SessionUser,
  projectId?: string,
  focus?: AccountMeta | null,
  shelf: Shelf = "library",
): Promise<PostMeta[]> {
  const scope = await projectScope(user, projectId);
  return (await allMetas()).filter(
    (m) => onShelf(m, shelf) && listedFor(m, user) && scope.postIn(m) && postInProject(m, projectId, { focus: focus && { ...focus, mine: isMine(focus, scope.links) }, mine: scope.mine }),
  );
}

function catalogItemFromPost(meta: PostMeta): CatalogItem {
  return {
    shortcode: meta.shortcode || meta.id,
    url: meta.url,
    kind: meta.kind,
    takenAt: meta.takenAt || meta.createdAt,
    thumbnailUrl: meta.slides[0]?.thumb ? `/api/instagram/${meta.id}/thumb/0` : undefined,
    captionPreview: meta.caption.split("\n")[0]?.slice(0, 180) || undefined,
    counts: {
      likes: meta.counts.likes,
      comments: meta.counts.comments,
      plays: meta.counts.plays,
    },
    starred: meta.starred,
    postId: meta.id,
    ideaStatus: meta.ideaStatus,
    rank: meta.rank,
  };
}

function mergeLibraryIntoCatalog(catalog: CatalogItem[], posts: PostMeta[]): CatalogItem[] {
  const map = new Map<string, CatalogItem>();
  for (const row of catalog) map.set(row.shortcode, row);
  for (const p of posts) {
    const key = p.shortcode || p.id;
    const item = catalogItemFromPost(p);
    const old = map.get(key);
    map.set(key, {
      ...(old ?? item),
      ...item,
      starred: old?.starred || item.starred,
      thumbnailUrl: item.thumbnailUrl || old?.thumbnailUrl,
      captionPreview: item.captionPreview || old?.captionPreview,
      caption: old?.caption ?? item.caption,
      graphId: old?.graphId ?? item.graphId,
      // raw Graph values (CDN URLs) — thumbnailUrl above is the local thumb path
      graph: old?.graph ?? item.graph,
      visibility: old?.visibility ?? item.visibility,
      visibilityBasis: old?.visibility ? old.visibilityBasis : item.visibilityBasis,
      isSharedToFeed: old?.isSharedToFeed ?? item.isSharedToFeed,
      insights: old?.insights ?? item.insights,
      counts: { ...old?.counts, ...item.counts },
      prevCounts: old?.prevCounts,
      postId: p.id,
      ideaStatus: item.ideaStatus ?? old?.ideaStatus,
      rank: item.rank ?? old?.rank,
    });
  }
  return [...map.values()].sort((a, b) => {
    if (Boolean(a.postId) !== Boolean(b.postId)) return a.postId ? -1 : 1;
    return (b.takenAt || 0) - (a.takenAt || 0);
  });
}

async function tagPost(meta: PostMeta, user: SessionUser, signal: AbortSignal): Promise<void> {
  const ai = aiFor(user, "analyzer", "Analyzer tags", undefined, { maxEffort: "low" });
  const packText = await packInstructions(user.username, "analyzer.ideas", meta.projectId ?? null, { ai });
  const tags = await completeWithFallback(packText ? `${TAGS_SYSTEM}\n\n${packText}` : TAGS_SYSTEM, await postReadText(meta), signal, parseTagsPayload, ai);
  meta.tags = mergeTags(meta.tags, tags);
  bumpUsage(user.username, { aiRuns: 1 });
}

async function libraryIdeaFolders(user: SessionUser, exceptId = ""): Promise<Array<{ title: string; takeaway: string }>> {
  const byTitle = new Map<string, { title: string; takeaway: string }>();
  for (const m of await allMetas()) {
    if ((exceptId && m.id === exceptId) || !listedFor(m, user)) continue;
    const title = m.idea?.title?.trim();
    const takeaway = m.idea?.takeaway?.trim();
    if (!title || !takeaway || byTitle.has(title)) continue;
    byTitle.set(title, { title, takeaway });
  }
  return [...byTitle.values()];
}

function ideaBoardPath(username: string, projectId?: string): string {
  return igUserFile(username, projectId ? `idea-board-${projectId}.json` : "idea-board.json");
}

async function readIdeaBoard(user: SessionUser, projectId?: string): Promise<IdeaBoard> {
  const files = projectId
    ? [ideaBoardPath(user.username, projectId), ideaBoardPath(user.username)]
    : [ideaBoardPath(user.username)];
  const known = new Set(
    (await metasInProject(user, projectId)).map((m) => m.id),
  );
  for (const file of files) {
    try {
      const raw = JSON.parse(await readFile(file, "utf-8")) as IdeaBoard;
      if (!raw || !Array.isArray(raw.ideas)) continue;
      return {
        generatedAt: typeof raw.generatedAt === "number" ? raw.generatedAt : 0,
        ideas: raw.ideas
          .filter((i) => i && typeof i.title === "string" && Array.isArray(i.postIds))
          .map((i) => ({
            id: typeof i.id === "string" ? i.id : randomUUID(),
            title: i.title,
            description: typeof i.description === "string" ? i.description : "",
            postIds: i.postIds.filter((id) => known.has(id)),
          }))
          .filter((i) => i.postIds.length),
      };
    } catch {
      /* try next */
    }
  }
  return { generatedAt: 0, ideas: [] };
}

async function writeIdeaBoard(user: SessionUser, board: IdeaBoard, projectId?: string): Promise<void> {
  await mkdir(igCredsDir(user.username), { recursive: true });
  await writeFile(ideaBoardPath(user.username, projectId), JSON.stringify(board));
}

function ideaCatalog(metas: PostMeta[]): IdeaCatalogRow[] {
  return [...metas]
    .sort((a, b) => (b.rank ?? -1) - (a.rank ?? -1) || virality(b.counts) - virality(a.counts))
    .slice(0, 80)
    .map((m) => ({
      id: m.id,
      kind: m.kind,
      handle: m.creator.username,
      ideaTitle: m.idea?.title,
      ideaTakeaway: m.idea?.takeaway,
      hook: m.slides[0]?.vision.hook,
      caption: m.caption?.slice(0, 160),
    }));
}

/** Source post ids already in this user's workshop sessions. */
async function workshopSourcePostIds(user: SessionUser): Promise<Set<string>> {
  const root = path.join(env.dataDir, "workshop", "sessions");
  let names: string[] = [];
  try {
    names = await readdir(root);
  } catch {
    return new Set();
  }
  const taken = new Set<string>();
  await Promise.all(
    names.map(async (id) => {
      try {
        const raw = JSON.parse(await readFile(path.join(root, id, "meta.json"), "utf-8")) as {
          owner?: string;
          sources?: Array<{ postId?: string }>;
        };
        if (!raw || (user.role !== "admin" && raw.owner !== user.username)) return;
        for (const s of raw.sources ?? []) {
          if (typeof s.postId === "string" && s.postId) taken.add(s.postId);
        }
      } catch {
        /* missing or junk session dir */
      }
    }),
  );
  return taken;
}

const boardLocks = new Map<string, Promise<IdeaBoard>>();
/** Each running idea board's Stop (POST /ideas/stop), by its boardLocks key. */
const boardStops = new Map<string, AbortController>();

async function generateIdeaBoard(
  user: SessionUser,
  signal?: AbortSignal,
  projectId?: string,
): Promise<IdeaBoard> {
  const key = `${user.username}:${projectId ?? ""}`;
  const pending = boardLocks.get(key);
  if (pending) return pending;
  const stop = new AbortController();
  const run: Promise<IdeaBoard> = generateIdeaBoardNow(user, signal ? AbortSignal.any([signal, stop.signal]) : stop.signal, projectId)
    .catch((e: unknown) => {
      throw stop.signal.aborted ? new Error("Stopped") : e;
    })
    .finally(() => {
      // a run started after this one was stopped keeps its own lock
      if (boardLocks.get(key) === run) boardLocks.delete(key);
      if (boardStops.get(key) === stop) boardStops.delete(key);
      announceSoon(user.username, "instagram");
    });
  boardLocks.set(key, run);
  boardStops.set(key, stop);
  announceSoon(user.username, "instagram"); // Home's chip (api/activity.ts analyzerWork)
  return run;
}

async function generateIdeaBoardNow(
  user: SessionUser,
  signal?: AbortSignal,
  projectId?: string,
): Promise<IdeaBoard> {
  if (!anyAiConfigured(user)) throw new Error("Needs an AI provider");
  const metas = (await metasInProject(user, projectId)).filter((m) => !m.duplicateOf);
  const taken = await workshopSourcePostIds(user);
  const catalog = ideaCatalog(metas.filter((m) => !taken.has(m.id)));
  if (!catalog.length) {
    const board: IdeaBoard = { generatedAt: Date.now(), ideas: [] };
    await writeIdeaBoard(user, board, projectId);
    return board;
  }
  const previous = omitWorkshopPiles((await readIdeaBoard(user, projectId)).ideas, taken);
  // the Analyzer's AI (Admin → Your AI), its usage on the board
  let usage: MacUsage | undefined;
  const mac = aiFor(user, "analyzer", "Idea board");
  const packText = await packInstructions(user.username, "analyzer.ideas", projectId ?? null, { ai: mac });
  // the ideas are for the brand to make: it is told which brand (lib/workshop/context.ts); with no workspace, nothing more
  const workspace = await workspaceContext(await workspaceOf(user.username, projectId), 6000);
  const parsed = await completeWithFallback(
    packText ? `${IDEA_BOARD_SYSTEM}\n\n${packText}` : IDEA_BOARD_SYSTEM,
    (workspace
      ? `The workspace these ideas are for. Use it to pick what this brand could remake for its own audience; the ideas and their posts come only from the catalog:\n${workspace}\n\n`
      : "") + ideaBoardUserMessage(catalog, previous.length ? previous : undefined),
    signal,
    (text) => parseIdeaBoard(text, catalog.map((p) => p.id)),
    mac && { ...mac, onUsage: (u) => (usage = u) },
  );
  bumpUsage(user.username, { aiRuns: 1 });
  const board: IdeaBoard = {
    generatedAt: Date.now(),
    ideas: parsed.map((i) => ({ ...i, id: randomUUID() })),
    ...(usage ? { usage } : {}),
  };
  await writeIdeaBoard(user, board, projectId);
  return board;
}

async function ideaPost(meta: PostMeta, user: SessionUser, signal: AbortSignal): Promise<void> {
  const text = await postReadText(meta);
  const folders = await libraryIdeaFolders(user, meta.id);
  const titles = folders.map((f) => f.title);
  const ai = aiFor(user, "analyzer", "Analyzer filing", undefined, { maxEffort: "low" });
  const packText = await packInstructions(user.username, "analyzer.ideas", meta.projectId ?? null, { ai });
  const idea = await completeWithFallback(
    packText ? `${IDEA_SYSTEM}\n\n${packText}` : IDEA_SYSTEM,
    ideaUserMessage(text, folders),
    signal,
    (answer) => parseIdeaPayload(answer, titles),
    ai,
  );
  // a new folder name may still be a topic the library already has
  const tsKey = typesafeFor(user);
  if (tsKey && folders.length && !titles.includes(idea.title)) {
    const existing = await existingFolderFor(tsKey, text, idea, folders, signal).catch((e) => {
      console.warn(`[instagram] folder check failed, keeping the new folder: ${errorMessage(e)}`);
      return null;
    });
    if (existing) idea.title = existing;
  }
  meta.idea = idea;
  bumpUsage(user.username, { aiRuns: 1 });
}

async function postReadText(meta: PostMeta): Promise<string> {
  const parts = [
    `Creator: @${meta.creator.username}`,
    `Kind: ${meta.kind}`,
    meta.caption ? `Caption: ${meta.caption.slice(0, 1500)}` : "",
  ];
  for (const s of meta.slides) {
    if (s.vision.hook) parts.push(`Hook: ${s.vision.hook}`);
    if (s.vision.onScreenText) parts.push(`On-screen${s.vision.textKind === "captions" ? " (only subtitles of what is said)" : ""}: ${s.vision.onScreenText.slice(0, 400)}`);
    if (s.vision.description) parts.push(`Slide: ${s.vision.description}`);
    if (s.transcript.status === "done") {
      const words = await loadTranscript(meta.id, s.index);
      if (words.length) parts.push(`Transcript: ${words.map((w) => w.text).join(" ").slice(0, 800)}`);
    }
  }
  return parts.filter(Boolean).join("\n");
}

async function cachedInfo(meta: PostMeta): Promise<PostInfo | null> {
  try {
    const raw = JSON.parse(await readFile(infoPath(meta.id), "utf-8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object") return null;
    if (meta.platform === "youtube") {
      const ref = parseYoutubeUrl(meta.url);
      return ref ? normalizeYoutubeItem(raw, ref) : null;
    }
    // an Apify item; anything else (read some other way before) is read again
    return "shortCode" in raw || "shortcode" in raw || "childPosts" in raw ? normalizeApifyPost(raw, meta.url) : null;
  } catch {
    return null;
  }
}

async function processPost(id: string): Promise<void> {
  const meta = active.get(id);
  if (!meta) return;
  const user = jobUsers.get(id)!;
  const requested = expandJobs(jobKinds.get(id) ?? meta.recipe?.jobs ?? ["info", "stats"]);
  const opts = jobOpts.get(id) ?? {};
  const ac = new AbortController();
  aborts.set(id, ac);
  const signal = ac.signal;
  let stopCrawl = () => {};
  const still = () => active.get(id) === meta && !signal.aborted;
  let fetched: { raw: unknown; info: PostInfo } | undefined;
  try {
    const gate = await ingestGate(user.username);
    if (!gate.ok) throw new InstagramError(gate.error, "APIFY", false);
    // YouTube has no album to crawl: its thumbnail is the one slide, so the slide always exists.
    const youtube = meta.platform === "youtube";
    const srcMode = youtube ? "apify" : gate.mode;
    const includeSlides = requested.includes("media") || youtube;

    const ensureInfo = async (): Promise<PostInfo> => {
      if (fetched) return fetched.info;
      const hadShortcode = Boolean(meta.shortcode);
      await setStep(meta, "info", 0.06);
      fetched = await loadPostInfo(meta, gate.mode, user.username, signal);
      await writeFile(infoPath(id), JSON.stringify(fetched.raw)).catch(() => {});
      applyInfo(meta, fetched.info, includeSlides);
      // A YouTube channel is not an Instagram account; never file it as one.
      if (!youtube) await ensureAccountForCreator(meta, user);
      await persist(meta);
      if (!hadShortcode && meta.shortcode) {
        const dup = await findByShortcode(meta.shortcode, user, meta.id);
        if (dup) {
          meta.duplicateOf = dup.id;
          throw new Error("This post is already saved");
        }
      }
      return fetched.info;
    };

    for (const job of requested) {
      if (!still()) return;
      const already = isJobDone(meta.jobs, job);
      if (already && !opts.force && !(job === "comments" && opts.more) && job !== "stats") continue;
      if (job === "stats" && already && !opts.force && requested.length > 1 && fetched) {
        meta.jobs = patchJob(meta.jobs, job, { status: "done" });
        continue;
      }
      if (SKIP_FOR_DUPLICATES.has(job) && meta.duplicateOf) {
        if (opts.force || opts.ignoreDuplicate) {
          reopenSkippedParts(meta);
        } else {
          meta.jobs = patchJob(meta.jobs, job, { status: "skipped", error: undefined });
          await persist(meta);
          continue;
        }
      }
      if (youtube && job === "comments") {
        meta.comments = { ...meta.comments, status: "skipped" };
        meta.jobs = patchJob(meta.jobs, job, { status: "skipped" });
        continue;
      }
      meta.jobs = patchJob(meta.jobs, job, { status: "running", error: undefined });
      await persist(meta);
      try {
        if (job === "info") {
          const info = await ensureInfo();
          await recordPostSnapshot(meta, srcMode);
          if (!includeSlides) {
            for (const s of meta.slides) {
              s.transcript = { status: "skipped" };
              s.vision = { status: "skipped" };
            }
            if (meta.comments.status === "pending") meta.comments = { ...meta.comments, status: "skipped" };
          }
          void info;
        } else if (job === "stats") {
          const info = fetched ? fetched.info : await ensureInfo();
          if (!fetched) {
            applyInfo(meta, info, false);
          }
          meta.counts = { ...info.counts, fetchedAt: Date.now() };
          await recordPostSnapshot(meta, srcMode);
        } else if (job === "media") {
          let info = fetched?.info ?? (await cachedInfo(meta));
          if (!info) info = await ensureInfo();
          applyInfo(meta, info, true);
          await setStep(meta, "download", 0.1);
          if (youtube) await downloadYoutubeThumb(meta, info, signal);
          else {
            try {
              await downloadSlides(meta, info, signal);
            } catch (e) {
              // links kept from an earlier run expire within hours: read the post again, once, and use the fresh ones
              if (fetched || !(e instanceof DownloadError && e.code === "HTTP_FINAL")) throw e;
              info = await ensureInfo();
              applyInfo(meta, info, true);
              await downloadSlides(meta, info, signal);
            }
          }
          if (!still()) return;
          await setStep(meta, "thumbs", 0.45);
          // the run's other media in the same go: its transcript's sound and its slide text's frames
          const media = info;
          if (!opts.computed) await postMedia(meta, user, { prepare: true, fingerprint: true, wav: requested.includes("transcript"), frames: requested.includes("vision") }, (i) => media.slides[i]?.coverUrl);
          if (!still()) return;
          if (!opts.force && !opts.ignoreDuplicate) {
            const dup = await findSameMedia(meta, user);
            if (dup) markDuplicate(meta, dup);
            else if (meta.duplicateOf && !(await readMeta(meta.duplicateOf))) meta.duplicateOf = undefined;
          }
        } else if (job === "transcript") {
          if (youtube) {
            const info = fetched?.info ?? (await cachedInfo(meta)) ?? (await ensureInfo());
            if (await saveYoutubeTranscript(meta, info)) {
              meta.jobs = patchJob(meta.jobs, job, { status: "done" });
            } else {
              pushWarning(meta, "No transcript: YouTube has no captions for this video, and the server cannot download its audio");
              meta.jobs = patchJob(meta.jobs, job, { status: "skipped" });
            }
            await persist(meta);
            continue;
          }
          for (const slide of meta.slides) {
            if (
              slide.kind === "video" &&
              slide.transcript.status === "done" &&
              !existsSync(transcriptPath(id, slide.index))
            ) {
              slide.transcript = { status: "pending" };
            }
          }
          const videos = meta.slides.filter(
            (s) => s.kind === "video" && s.transcript.status === "pending",
          );
          if (!videos.length) {
            meta.jobs = patchJob(meta.jobs, job, { status: "skipped" });
            continue;
          }
          const blocked = wavBlock(user, getPostTranscriptLanguages(meta.id));
          if (blocked) {
            for (const s of videos) s.transcript = { status: "skipped" };
            pushWarning(meta, `${TRANSCRIPTS_SKIPPED} ${blocked}`);
            meta.jobs = patchJob(meta.jobs, job, { status: "skipped" });
            continue;
          }
          await setStep(meta, "transcribe", 0.52);
          if (!opts.computed) await postMedia(meta, user, { wav: true });
          stopCrawl = crawlProgress(meta, 0.7);
          await mapLimit(videos, 2, async (slide) => {
            if (!still()) return;
            await transcribeSlide(meta, slide, user);
            await persist(meta);
          });
          stopCrawl();
          if (meta.slides.every((s) => s.kind !== "video" || s.transcript.status === "done" || s.transcript.status === "skipped")) {
            clearPostTranscriptLanguages(meta.id);
          }
        } else if (job === "vision") {
          const pending = meta.slides.filter((s) => s.vision.status === "pending" || (opts.force && s.file));
          if (opts.force) {
            for (const s of pending) s.vision = { status: "pending" };
          }
          const work = meta.slides.filter((s) => s.vision.status === "pending");
          if (!work.length) {
            meta.jobs = patchJob(meta.jobs, job, { status: "skipped" });
            continue;
          }
          if (!anyVisionConfigured(user)) {
            for (const s of work) s.vision = { status: "skipped" };
            pushWarning(meta, "On-screen text skipped: needs an AI provider that reads images");
            meta.jobs = patchJob(meta.jobs, job, { status: "skipped" });
            continue;
          }
          await setStep(meta, "vision", 0.7);
          if (!opts.computed) await postMedia(meta, user, { frames: true });
          stopCrawl = crawlProgress(meta, 0.88);
          await mapLimit(work, 2, async (slide) => {
            if (!still()) return;
            await visionSlide(meta, slide, user, signal);
            await persist(meta);
          });
          cleanPostSlideText(meta.slides, meta.creator);
          stopCrawl();
        } else if (job === "comments") {
          await setStep(meta, "comments", 0.88);
          stopCrawl = crawlProgress(meta, 0.98);
          await collectCommentsForPost(meta, gate.mode, user.username, signal, opts.more === true);
          stopCrawl();
        } else if (job === "tags") {
          if (!anyAiConfigured(user)) {
            pushWarning(meta, "Tags skipped: needs an AI provider");
            meta.jobs = patchJob(meta.jobs, job, { status: "skipped" });
            continue;
          }
          await setStep(meta, "vision", 0.9);
          await tagPost(meta, user, signal);
        } else if (job === "idea") {
          if (!anyAiConfigured(user)) {
            pushWarning(meta, "Idea skipped: needs an AI provider");
            meta.jobs = patchJob(meta.jobs, job, { status: "skipped" });
            continue;
          }
          await setStep(meta, "idea", 0.94);
          await ideaPost(meta, user, signal);
        }
        if (job !== "comments") {
          const failedPart =
            job === "transcript"
              ? meta.slides.some((s) => s.transcript.status === "error")
              : job === "vision"
                ? meta.slides.some((s) => s.vision.status === "error")
                : false;
          meta.jobs = patchJob(meta.jobs, job, {
            status: failedPart ? "error" : "done",
            error: failedPart ? "Could not read every slide" : undefined,
          });
        } else {
          meta.jobs = patchJob(meta.jobs, job, {
            status: meta.comments.status === "failed" ? "error" : "done",
            error: meta.comments.error,
          });
        }
        await persist(meta);
      } catch (e) {
        // stopped: its Stop wrote "Stopped" on the job already
        if ((e instanceof InstagramError && e.code === "CANCELLED") || e instanceof WaitsForComputer || signal.aborted) throw e;
        meta.jobs = patchJob(meta.jobs, job, {
          status: "error",
          error: errorMessage(e).slice(0, 300),
        });
        throw e;
      }
    }

    if (!still()) return;
    await writeSearchText(meta);
    await saveEmbedding(meta);
    if (!still()) return;
    meta.status = "ready";
    meta.step = undefined;
    meta.progress = 1;
    meta.error = undefined;
    meta.autoRetries = undefined;
    if (
      !meta.idea &&
      !meta.duplicateOf &&
      !meta.knowhow &&
      anyAiConfigured(user) &&
      jobStatusOf(meta.jobs, "idea") === "idle"
    ) {
      const user = jobUsers.get(id);
      if (user) {
        const prev = followUps.get(id);
        followUps.set(id, {
          user: prev?.user ?? user,
          jobs: expandJobs([...(prev?.jobs ?? []), "idea"]),
          opts: prev?.opts ?? {},
        });
        meta.jobs = patchJob(meta.jobs, "idea", { status: "pending" });
      }
    }
    await persist(meta);
  } catch (e) {
    stopCrawl();
    if (active.get(id) !== meta) return;
    if (e instanceof WaitsForComputer) {
      // its jobs stay open: the task's result enqueues them again (filePostMedia), as a restart does (resumeInterrupted)
      meta.step = "computer";
      await persist(meta);
      return;
    }
    meta.status = "error";
    meta.step = undefined;
    meta.error = errorMessage(e);
    const tries = meta.autoRetries ?? 0;
    const again = e instanceof DownloadError && (e.code === "FAILED" || e.code === "HTTP") && tries < AUTO_RETRY_MS.length;
    await persist(meta);
    console.warn(`[instagram] ${meta.shortcode || meta.input} failed: ${meta.error}${again ? ` (trying again in ${AUTO_RETRY_MS[tries]! / 1000} s)` : ""}`);
    if (again) setTimeout(() => void autoRetry(id).catch(() => {}), AUTO_RETRY_MS[tries]).unref();
  } finally {
    stopCrawl();
    if (aborts.get(id) === ac) aborts.delete(id);
    // stopped, its entries went with the Stop; a Retry since then owns them now
    const mine = active.get(id) === meta;
    if (mine) {
      active.delete(id);
      jobUsers.delete(id);
      jobKinds.delete(id);
      jobOpts.delete(id);
    }
    const next = mine ? followUps.get(id) : undefined;
    if (mine) followUps.delete(id);
    if (next && existsSync(metaPath(id))) {
      enqueue(meta, next.user, next.jobs, next.opts);
      await persist(meta).catch(() => {});
    }
  }
}

/**
 * Collect comments on the user's Apify key and store them with the low-value filter applied.
 * Never fatal for the post: a failure leaves `comments.status = "failed"`
 * plus a warning, and the UI offers Re-fetch.
 */
async function collectCommentsForPost(
  meta: PostMeta,
  mode: IngestMode,
  username: string,
  signal: AbortSignal,
  more: boolean,
): Promise<void> {
  if (meta.counts.comments === 0) {
    meta.comments = { status: "complete", count: 0, replies: 0, fetchedAt: Date.now() };
    await persist(meta);
    return;
  }
  const existing = await loadComments(meta.id);
  const have = existing?.comments.length ?? 0;
  const cap = more ? have + countReplies(existing?.comments ?? []) + MAX_COMMENTS : MAX_COMMENTS;
  try {
    const result: { comments: Comment[]; status: CommentsFile["status"]; cursor?: string } =
      mode === "session" ? await readSessionComments(username, meta.url, cap, signal) : await fetchCommentsViaApify(meta.url, { username, cap, signal });
    const merged = mergeComments(existing?.comments ?? [], result.comments);
    // Jev scores new comments; the word filter decides without a key
    const { filteredOut, questions, keywords } = await annotateComments(typesafeFor(username), merged, { caption: meta.caption, handle: meta.creator.username }, signal);
    const file: CommentsFile = {
      status: result.status,
      fetchedAt: Date.now(),
      total: meta.counts.comments,
      cursor: result.cursor,
      comments: merged,
    };
    await writeFile(commentsPath(meta.id), JSON.stringify(file));
    meta.comments = {
      status: result.status,
      count: merged.length,
      replies: countReplies(merged),
      filteredOut,
      questions,
      keywords,
      fetchedAt: Date.now(),
    };
    meta.warnings = (meta.warnings ?? []).filter((w) => !w.startsWith("Comments:"));
  } catch (e) {
    if (signal.aborted || (e instanceof InstagramError && e.code === "CANCELLED")) throw e;
    const message = errorMessage(e).slice(0, 300);
    meta.comments = {
      ...meta.comments,
      status: "failed",
      error: message,
      fetchedAt: Date.now(),
    };
    pushWarning(meta, `Comments: ${message}`);
    console.warn(`[instagram] ${meta.shortcode} comments failed: ${message}`);
  }
  await persist(meta);
}

function enqueue(
  meta: PostMeta,
  user: SessionUser,
  jobs: JobType[],
  opts: JobOptions = {},
): void {
  active.set(meta.id, meta);
  jobUsers.set(meta.id, user);
  const ai = aiScope.getStore() ?? meta.ai;
  if (ai) {
    meta.ai = ai;
    jobAi.set(meta.id, ai);
  } else {
    jobAi.delete(meta.id);
  }
  const expanded = expandJobs(jobs);
  jobKinds.set(meta.id, expanded);
  jobOpts.set(meta.id, opts);
  if (!isJobDone(meta.jobs, "info") || opts.force || expanded.includes("stats")) {
    prefetchInfo(meta, user);
  }
  meta.status = "processing";
  meta.step = "queued";
  meta.progress = jobs.length === 1 && jobs[0] === "comments" ? 0.88 : 0;
  meta.error = undefined;
  if (!queue.some((q) => q.kind === "post" && q.id === meta.id)) {
    queue.push({ kind: "post", id: meta.id });
  }
  pump();
}

export function enqueueAccount(
  meta: AccountMeta,
  user: SessionUser,
  jobs: AccountJobType[],
  opts: { count?: number; more?: boolean } = {},
): void {
  accountActive.set(meta.id, meta);
  jobUsers.set(`a:${meta.id}`, user);
  const ai = aiScope.getStore();
  if (ai) jobAi.set(`a:${meta.id}`, ai);
  else jobAi.delete(`a:${meta.id}`);
  accountJobKinds.set(meta.id, jobs);
  accountJobOpts.set(meta.id, opts);
  meta.status = "processing";
  meta.step = "queued";
  meta.progress = 0;
  meta.error = undefined;
  if (!queue.some((q) => q.kind === "account" && q.id === meta.id)) {
    queue.push({ kind: "account", id: meta.id });
  }
  pump();
}

/**
 * A download that failed on the network is tried again by itself, this many times and this far apart; after that the
 * post stays failed until someone presses Retry. The count is kept on the post, so a restart cannot start it over.
 */
const AUTO_RETRY_MS = [30_000, 5 * 60_000, 30 * 60_000];

/** Runs a failed post's open jobs again as its owner, and counts the try. Nothing is read again unless the kept media links have expired. */
async function autoRetry(id: string): Promise<void> {
  if (active.has(id)) return;
  const meta = await readMeta(id);
  // retried by hand, stopped, removed, or its owner is gone or has no key now: leave it
  if (!meta || meta.status !== "error" || meta.error === "Stopped" || !canMove(POST_STATUS_MOVES, meta.status, "processing")) return;
  const user = sessionUserFor(meta.owner);
  if (!user || !(await ingestGate(user.username)).ok) return;
  const open = (meta.jobs ?? []).filter((j) => j.status === "error" || j.status === "pending").map((j) => j.type);
  if (!open.length) return;
  meta.autoRetries = (meta.autoRetries ?? 0) + 1;
  enqueue(meta, user, open, {});
  await persist(meta);
}

/** Queue a run, or — if the post is already running — remember it for right after. */
function queueOrFollowUp(
  meta: PostMeta,
  user: SessionUser,
  jobs: JobType[],
  opts: JobOptions,
): "started" | "queued" {
  if (!active.has(meta.id)) {
    enqueue(meta, user, jobs, opts);
    return "started";
  }
  const prev = followUps.get(meta.id);
  const merged = expandJobs([...(prev?.jobs ?? []), ...jobs]);
  followUps.set(meta.id, {
    user,
    jobs: merged,
    opts: {
      force: Boolean(prev?.opts.force || opts.force),
      more: Boolean(prev?.opts.more || opts.more),
      ignoreDuplicate: Boolean(prev?.opts.ignoreDuplicate || opts.ignoreDuplicate),
    },
  });
  for (const t of merged) meta.jobs = patchJob(meta.jobs, t, { status: "pending" });
  return "queued";
}

function queueOrFollowUpAccount(
  meta: AccountMeta,
  user: SessionUser,
  jobs: AccountJobType[],
  opts: { count?: number; more?: boolean },
): "started" | "queued" {
  if (!accountActive.has(meta.id)) {
    enqueueAccount(meta, user, jobs, opts);
    return "started";
  }
  const prev = accountFollowUps.get(meta.id);
  const merged = [...new Set([...(prev?.jobs ?? []), ...jobs])];
  accountFollowUps.set(meta.id, {
    user,
    jobs: merged,
    opts: { count: opts.count ?? prev?.opts.count, more: Boolean(prev?.opts.more || opts.more) },
  });
  // Patch only the named jobs (like the post side): a running one keeps its status, the others keep their errors until re-queued.
  meta.jobs = merged.reduce<NonNullable<AccountMeta["jobs"]>>(
    (list, type) => {
      if (list.find((j) => j.type === type)?.status === "running") return list;
      return [...list.filter((j) => j.type !== type), { type, status: "pending" as JobStatus }];
    },
    [...(meta.jobs ?? [])],
  );
  return "queued";
}

function pump(): void {
  while (running < MAX_CONCURRENT && queue.length > 0) {
    const item = queue.shift()!;
    if (item.kind === "post" && !active.has(item.id)) continue;
    if (item.kind === "account" && !accountActive.has(item.id)) continue;
    running++;
    const key = item.kind === "account" ? `a:${item.id}` : item.id;
    const ai = jobAi.get(key) ?? (item.kind === "post" ? active.get(item.id)?.ai : undefined);
    const start = () => (item.kind === "account" ? processAccount(item.id) : processPost(item.id));
    const run = ai ? aiScope.run(ai, start) : start();
    void run.catch(() => {}).finally(() => {
      if (!queue.some((q) => (q.kind === "account" ? `a:${q.id}` : q.id) === key)) jobAi.delete(key);
      running--;
      pump();
    });
  }
}

/** Stop: an account's pull taken off the queue or ended, as "Stopped"; what it pulled before stays. */
function stopAccount(id: string): void {
  const at = queue.findIndex((q) => q.kind === "account" && q.id === id);
  if (at >= 0) queue.splice(at, 1);
  const live = accountActive.get(id);
  // a pull that has just ended Ready keeps it; one that just failed is Stopped all the same
  if (live && live.status !== "ready") {
    if (live.status === "processing") live.status = move(POST_STATUS_MOVES, live.status, "error", "account");
    live.step = undefined;
    live.error = "Stopped";
    live.jobs = (live.jobs ?? []).map((j) => (j.status === "running" || j.status === "pending" ? { ...j, status: "error" as JobStatus, error: "Stopped" } : j));
    void persistAccount(live).catch(() => {});
  }
  accountActive.delete(id);
  aborts.get(`a:${id}`)?.abort();
  aborts.delete(`a:${id}`);
  jobUsers.delete(`a:${id}`);
  jobAi.delete(`a:${id}`);
  accountJobKinds.delete(id);
  accountJobOpts.delete(id);
  accountFollowUps.delete(id);
  settleIdle(id);
}

function cancel(id: string): void {
  const at = queue.findIndex((q) => q.kind === "post" && q.id === id);
  if (at >= 0) queue.splice(at, 1);
  // Terminal on disk too: a cancelled run must not look "processing" to the boot pass.
  const live = active.get(id);
  // a run that has just ended Ready keeps it; one that just failed is Stopped all the same, so autoRetry leaves it
  if (live && live.status !== "ready") {
    if (live.status === "processing") live.status = move(POST_STATUS_MOVES, live.status, "error", "post");
    live.step = undefined;
    live.error = "Stopped";
    live.jobs = (live.jobs ?? []).map((j) =>
      j.status === "running" || j.status === "pending" ? { ...j, status: "error" as JobStatus, error: "Stopped" } : j,
    );
    void persist(live).catch(() => {});
  }
  active.delete(id);
  aborts.get(id)?.abort();
  aborts.delete(id);
  dropTask("post-media", id);
  jobUsers.delete(id);
  jobAi.delete(id);
  jobKinds.delete(id);
  jobOpts.delete(id);
  followUps.delete(id);
  infoPrefetch.delete(id);
}

/** What a plug-in hears when an account run ends, ready or failed (the social feed writer listens here). A throw is logged. */
export type AccountRunListener = (meta: AccountMeta, jobs: AccountJobType[], error?: string) => Promise<void>;
const accountRunListeners: AccountRunListener[] = [];
export function onAccountRunDone(listener: AccountRunListener): void {
  accountRunListeners.push(listener);
}
async function notifyAccountRunDone(meta: AccountMeta, jobs: AccountJobType[], error?: string): Promise<void> {
  for (const listener of accountRunListeners) {
    await listener(meta, jobs, error).catch((e) => console.warn(`[instagram] run listener failed: ${errorMessage(e)}`));
  }
}

async function processAccount(id: string): Promise<void> {
  const meta = accountActive.get(id);
  if (!meta) return;
  // the account's own Meta login when it has one (Settings → Connectors), else the install's
  return withGraphCreds(graphCredsFor(meta), () => processAccountWith(id, meta));
}

async function processAccountWith(id: string, meta: NonNullable<ReturnType<typeof accountActive.get>>): Promise<void> {
  const user = jobUsers.get(`a:${id}`)!;
  const jobs = accountJobKinds.get(id) ?? ["profile", "catalog"];
  const opts = accountJobOpts.get(id) ?? {};
  const ac = new AbortController();
  aborts.set(`a:${id}`, ac);
  const signal = ac.signal;
  try {
    const mode = await accountPullMode(user.username, meta);
    const url = canonicalProfileUrl(meta.username);
    // the profile once per run: each read is a paid Apify run or a call on the Instagram sign-in's account
    let profiled = false;
    const profileOnce = async () => {
      if (profiled) return;
      await refreshProfile(meta, url, mode, user.username, signal);
      profiled = true;
    };
    for (const job of jobs) {
      meta.step = job;
      meta.progress = job === "profile" ? 0.2 : job === "catalog" ? 0.5 : 0.8;
      await persistAccount(meta);
      if (job === "profile") {
        await profileOnce();
      } else if (job === "catalog" || job === "stats") {
        const existing = await loadCatalog(meta.id);
        // Apify bills each read: an Update's stats read (below) lists the new posts too, so its catalog read is skipped
        if (job === "catalog" && mode !== "graph" && !opts.more && existing.length && jobs.includes("stats")) continue;
        await profileOnce();
        if (job === "stats") {
          if (existing.length > 0) {
            const page = await fetchAccountFeed(
              meta,
              url,
              mode,
              user.username,
              mode === "graph" ? MINE_CATALOG_CAP : existing.length,
              signal,
            );
            const library = (await allMetas()).filter((m) => listedFor(m, user) && accountOwnsPost(meta, m));
            let merged = mergeLibraryIntoCatalog(
              // the Meta sign-in lists every post; a paid read only refreshes the listed ones and adds newer ones
              mergeCatalog(existing, mode === "graph" ? page.items : updateRows(existing, page.items)),
              library,
            );
            if (mode === "graph") {
              merged = await enrichMineCatalog(merged, meta, user.username, signal);
              meta.catalogHasMore = page.more;
              if (page.nextMaxId) meta.catalogCursor = page.nextMaxId;
              else if (!page.more) meta.catalogCursor = undefined;
            }
            await saveCatalog(meta.id, merged);
            if (mode === "graph") {
              // a full Graph pull: keep the incremental catalog watermark in step
              const newest = catalogNewestAt(merged);
              if (newest && !page.more) meta.catalogNewestAt = newest;
              meta.lastCatalogAt = Date.now();
              await refreshMineGraphStats(meta.id, signal);
            }
          }
        } else {
          // only the Meta sign-in (free) lists everything; a paid read lists the number the person picked
          const pageSize = mode === "graph" ? MINE_CATALOG_CAP : parseCatalogCount(opts.count);
          const watermark =
            meta.catalogHasMore === false
              ? (meta.catalogNewestAt ?? catalogNewestAt(existing))
              : undefined;
          const incremental = Boolean(meta.mine && !opts.more && existing.length && watermark);
          let cap = incremental && mode === "apify" ? 100 : pageSize;
          let after: string | undefined;
          if (opts.more) {
            // a session read has no cursor: it reads the newest `cap` again, as Apify does
            if (mode !== "apify" && mode !== "session" && meta.catalogCursor) {
              after = meta.catalogCursor;
              cap = pageSize;
            } else {
              cap = existing.length + pageSize;
            }
          }
          const page = await fetchAccountFeed(
            meta,
            url,
            mode,
            user.username,
            cap,
            signal,
            after,
            incremental ? watermark : undefined,
          );
          if (!incremental) {
            if (page.nextMaxId) meta.catalogCursor = page.nextMaxId;
            else if (!page.more) meta.catalogCursor = undefined;
            meta.catalogHasMore = page.more;
          }
          const library = (await allMetas()).filter((m) => listedFor(m, user) && accountOwnsPost(meta, m));
          let merged = mergeLibraryIntoCatalog(mergeCatalog(existing, page.items), library);
          if (mode === "graph") {
            merged = await enrichMineCatalog(
              merged,
              meta,
              user.username,
              signal,
              incremental ? existing : [],
            );
          }
          await saveCatalog(meta.id, merged);
          const newest = catalogNewestAt(merged);
          if (newest && meta.catalogHasMore === false) meta.catalogNewestAt = newest;
          meta.lastCatalogAt = Date.now();
          if (mode === "graph") await refreshMineGraphStats(meta.id, signal);
        }
      } else if (job === "tags") {
        if (!anyAiConfigured(user)) throw new Error("Tags skipped: needs an AI provider");
        const catalog = await loadCatalog(meta.id);
        const captions = catalog
          .slice(0, 12)
          .map((c) => c.captionPreview)
          .filter(Boolean)
          .join("\n");
        const ai = aiFor(user, "analyzer", "Analyzer tags", undefined, { maxEffort: "low" });
        const packText = await packInstructions(user.username, "analyzer.ideas", meta.projectId ?? null, { ai });
        const tags = await completeWithFallback(
          packText ? `${TAGS_SYSTEM}\n\n${packText}` : TAGS_SYSTEM,
          [`@${meta.username}`, meta.biography || "", captions].filter(Boolean).join("\n"),
          signal,
          parseTagsPayload,
          ai,
        );
        meta.tags = mergeTags(meta.tags, tags);
        bumpUsage(user.username, { aiRuns: 1 });
      }
    }
    // stopped while a step swallowed the abort (the stats and Reels reads): it stays Stopped
    if (accountActive.get(id) !== meta || signal.aborted) return;
    meta.status = "ready";
    meta.step = undefined;
    meta.progress = 1;
    meta.error = undefined;
    await persistAccount(meta);
    await notifyAccountRunDone(meta, jobs);
  } catch (e) {
    if (accountActive.get(id) !== meta) return;
    meta.status = "error";
    meta.step = undefined;
    meta.error = errorMessage(e);
    await persistAccount(meta);
    console.warn(`[instagram] account @${meta.username} failed: ${meta.error}`);
    await notifyAccountRunDone(meta, jobs, meta.error);
  } finally {
    if (aborts.get(`a:${id}`) === ac) aborts.delete(`a:${id}`);
    // as a post's: a pull started after a Stop keeps its own entries
    const mine = accountActive.get(id) === meta;
    if (mine) {
      accountActive.delete(id);
      jobUsers.delete(`a:${id}`);
      accountJobKinds.delete(id);
      accountJobOpts.delete(id);
    }
    const next = mine ? accountFollowUps.get(id) : undefined;
    if (mine) accountFollowUps.delete(id);
    if (next && existsSync(accountDir(id))) {
      enqueueAccount(meta, next.user, next.jobs, next.opts);
      await persistAccount(meta).catch(() => {});
    }
    if (!accountActive.has(id)) settleIdle(id);
  }
}

/* ---- retention ---- */

async function sweep(): Promise<void> {
  const now = Date.now();
  const hour = 3600 * 1000;
  for (const id of await allIds()) {
    if (active.has(id)) continue;
    const dir = postDir(id);
    if (!existsSync(metaPath(id))) {
      const st = await stat(dir).catch(() => null);
      if (st && now - st.mtimeMs > hour) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
      continue;
    }
    for (const sub of [dir, mediaDir(id), thumbsDir(id)]) {
      const names = await readdir(sub).catch(() => [] as string[]);
      for (const name of names) {
        if (!/\.(part|download)$/.test(name) && !/^audio-\d+\.wav$/.test(name)) continue;
        const p = path.join(sub, name);
        const st = await stat(p).catch(() => null);
        if (st && now - st.mtimeMs > hour) await rm(p, { force: true }).catch(() => {});
      }
    }
    if (KEEP_DAYS > 0) {
      const meta = await readMeta(id);
      if (meta && meta.status !== "processing" && now - meta.createdAt > KEEP_DAYS * 86400 * 1000) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}
void sweep();
setInterval(() => void sweep(), 6 * 3600 * 1000).unref();

/* ---- resume after a restart ---- */

export function sessionUserFor(owner: string | undefined): SessionUser | null {
  if (!env.appSecret) return LOCAL_USER;
  if (!owner) return null;
  const rec = findUser(owner);
  return rec && sessionOf(rec);
}

/**
 * A deploy or crash used to leave every in-flight post as "Interrupted by
 * a server restart". Instead, re-queue the jobs that were pending or
 * running when the process died, so work started from the UI finishes
 * without anyone watching.
 */
async function resumeInterrupted(): Promise<void> {
  let resumed = 0;
  for (const id of await allIds()) {
    if (active.has(id)) continue;
    let meta: PostMeta;
    try {
      meta = JSON.parse(await readFile(metaPath(id), "utf-8")) as PostMeta;
    } catch {
      continue;
    }
    if (meta.status !== "processing") continue;
    const pending = (meta.jobs ?? [])
      .filter((j) => j.status === "running" || j.status === "pending")
      .map((j) => j.type);
    const user = sessionUserFor(meta.owner);
    if (!pending.length || !user) {
      // Nothing to resume: fail the post and its open jobs, so Retry offers them.
      meta.status = move(POST_STATUS_MOVES, meta.status, "error", "post");
      meta.step = undefined;
      meta.error = RESTART_MSG;
      meta.jobs = (meta.jobs ?? []).map((j) =>
        j.status === "running" || j.status === "pending" ? { ...j, status: "error" as JobStatus, error: RESTART_MSG } : j,
      );
      await persist(meta);
      continue;
    }
    pushWarning(meta, "Resumed after a server restart");
    enqueue(meta, user, pending, {});
    await persist(meta);
    resumed++;
  }
  if (resumed) console.log(`[instagram] resumed ${resumed} interrupted post job(s)`);
  // A download that failed on the network and still has automatic tries left (its timer died with the old process,
  // or it failed before there were any): one of them is used now.
  for (const id of await allIds()) {
    const meta = active.has(id) ? null : await readMeta(id);
    if (!meta || meta.status !== "error" || (meta.autoRetries ?? 0) >= AUTO_RETRY_MS.length) continue;
    if (!(meta.jobs ?? []).some((j) => j.type === "media" && j.status === "error" && j.error?.startsWith("Download failed:"))) continue;
    await autoRetry(id);
  }
  // Accounts have no resume path: a run cut off by the restart fails, with its open jobs.
  for (const id of await allAccountIds()) {
    if (accountActive.has(id)) continue;
    let meta: AccountMeta;
    try {
      meta = JSON.parse(await readFile(accountMetaPath(id), "utf-8")) as AccountMeta;
    } catch {
      continue;
    }
    if (meta.status !== "processing") continue;
    meta.status = "error";
    meta.step = undefined;
    meta.error = RESTART_MSG;
    meta.jobs = (meta.jobs ?? []).map((j) =>
      j.status === "running" || j.status === "pending" ? { ...j, status: "error" as JobStatus, error: RESTART_MSG } : j,
    );
    await persistAccount(meta);
  }
}
setTimeout(() => void resumeInterrupted().catch(() => {}), 1500).unref();

/**
 * Older posts were saved before fingerprints existed; hash them once so duplicates are caught. Each goes to the
 * post-media task: here only where the server's video work is on, else to the owner's computers (filed when they come).
 */
export async function backfillFingerprints(): Promise<void> {
  let asked = 0;
  for (const id of await allIds()) {
    if (active.has(id)) continue;
    const meta = await readMeta(id);
    if (!meta || meta.status === "processing") continue;
    if (!meta.slides.some((s) => s.file && !s.fingerprint)) continue;
    const user = sessionUserFor(meta.owner);
    if (!user) continue;
    await postMedia(meta, user, { fingerprint: true }).catch(() => {});
    asked++;
  }
  if (asked) console.log(`[instagram] fingerprints asked for on ${asked} post(s)`);
}
setTimeout(() => void backfillFingerprints().catch(() => {}), 8000).unref();

/** Earlier builds could create one account per in-flight post; fold those into one. */
async function mergeDuplicateAccounts(): Promise<void> {
  const groups = new Map<string, AccountMeta[]>();
  for (const a of await allAccounts()) {
    const key = `${a.owner}|${a.username.toLowerCase()}`;
    groups.set(key, [...(groups.get(key) ?? []), a]);
  }
  let merged = 0;
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    list.sort(
      (a, b) =>
        (b.counts.fetchedAt > 0 ? 1 : 0) - (a.counts.fetchedAt > 0 ? 1 : 0) || a.createdAt - b.createdAt,
    );
    const keep = list[0]!;
    if (keep.status === "processing" || list.some((a) => accountActive.has(a.id))) continue;
    let catalog = await loadCatalog(keep.id);
    for (const dup of list.slice(1)) {
      catalog = mergeCatalog(catalog, await loadCatalog(dup.id));
      if (!keep.igUserId || keep.igUserId === keep.username) keep.igUserId = dup.igUserId || keep.igUserId;
      keep.fullName ||= dup.fullName;
      for (const m of await allMetas()) {
        if (m.accountId !== dup.id) continue;
        m.accountId = keep.id;
        await persist(m);
      }
      await rm(accountDir(dup.id), { recursive: true, force: true }).catch(() => {});
      merged++;
    }
    await saveCatalog(keep.id, catalog);
    await persistAccount(keep);
  }
  if (merged) console.log(`[instagram] merged ${merged} duplicate account(s)`);
}
setTimeout(() => void mergeDuplicateAccounts().catch(() => {}), 4000).unref();

/** True once nothing is queued or running for the account (follow-ups included), false on timeout. */
export function whenAccountIdle(id: string, timeoutMs: number): Promise<boolean> {
  if (!accountActive.has(id)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const waiters = idleWaiters.get(id) ?? new Set<() => void>();
    idleWaiters.set(id, waiters);
    const timer = setTimeout(() => {
      waiters.delete(onIdle);
      resolve(false);
    }, timeoutMs);
    timer.unref();
    const onIdle = () => {
      clearTimeout(timer);
      resolve(true);
    };
    waiters.add(onIdle);
  });
}

function settleIdle(id: string): void {
  const waiters = idleWaiters.get(id);
  idleWaiters.delete(id);
  for (const done of waiters ?? []) done();
}


/* ---- routes: capability + Apify key (before /:id) ---- */

instagramApp.get("/availability", async (c) => {
  const user = c.get("user");
  const snap = await availabilitySnapshot(user.username);
  return c.json({
    available: snap.available,
    allowed: user.role === "admin",
    cloud: !cloudTranscribeBlock(user),
    cloudWhy: cloudTranscribeBlock(user) ?? undefined,
    ai: anyVisionConfigured(user),
    apify: snap.apify,
    graph: { configured: graphConfigured() },
    limits: {
      maxSlideMb: Math.round(MAX_SLIDE_BYTES / 1024 / 1024),
      maxPostMb: Math.round(MAX_POST_BYTES / 1024 / 1024),
    },
  });
});

/** What the workers are doing right now, for the queue dock. In-memory only. */
instagramApp.get("/queue", async (c) => {
  const user = c.get("user");
  const queuedKeys = new Set(queue.map((q) => `${q.kind}:${q.id}`));
  const items: Array<{
    kind: "post" | "account";
    id: string;
    label: string;
    detail: string;
    state: "running" | "queued" | "failed";
    step?: string;
    progress: number;
    next?: string[];
    error?: string;
    /** Failed items: which jobs errored, so a retry can target them. */
    jobs?: string[];
    at?: number;
  }> = [];
  for (const [id, m] of active) {
    if (!listedFor(m, user)) continue;
    items.push({
      kind: "post",
      id,
      label: m.creator.username ? `@${m.creator.username}` : m.shortcode || m.input,
      detail: (m.caption.split("\n").find((l) => l.trim()) ?? "").slice(0, 80),
      state: queuedKeys.has(`post:${id}`) ? "queued" : "running",
      step: m.step,
      progress: m.progress,
      next: followUps.get(id)?.jobs,
    });
  }
  for (const [id, m] of accountActive) {
    if (!listedAccount(m, user)) continue;
    items.push({
      kind: "account",
      id,
      label: `@${m.username}`,
      detail: m.fullName ?? "",
      state: queuedKeys.has(`account:${id}`) ? "queued" : "running",
      step: m.step,
      progress: m.progress,
      next: accountFollowUps.get(id)?.jobs,
    });
  }
  items.sort((a, b) => (a.state === b.state ? 0 : a.state === "running" ? -1 : 1));
  const failed: typeof items = [];
  for (const m of await allMetas()) {
    if (m.status !== "error" || active.has(m.id) || !listedFor(m, user)) continue;
    failed.push({
      kind: "post",
      id: m.id,
      label: m.creator.username ? `@${m.creator.username}` : m.shortcode || m.input,
      detail: (m.caption.split("\n").find((l) => l.trim()) ?? "").slice(0, 80),
      state: "failed",
      progress: 0,
      error: (m.error ?? "Failed").slice(0, 200),
      jobs: (m.jobs ?? []).filter((j) => j.status === "error").map((j) => j.type),
      at: m.updatedAt,
    });
  }
  for (const a of await allAccounts()) {
    if (a.status !== "error" || accountActive.has(a.id) || !listedAccount(a, user)) continue;
    failed.push({
      kind: "account",
      id: a.id,
      label: `@${a.username}`,
      detail: a.fullName ?? "",
      state: "failed",
      progress: 0,
      error: (a.error ?? "Failed").slice(0, 200),
      jobs: (a.jobs ?? []).filter((j) => j.status === "error").map((j) => j.type),
      at: a.updatedAt,
    });
  }
  failed.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  return c.json({ running, max: MAX_CONCURRENT, items: [...items, ...failed.slice(0, 50)] });
});

instagramApp.get("/apify", async (c) => {
  const username = c.get("user").username;
  return c.json(publicApifyStatus(await readApify(username)));
});

instagramApp.put("/apify", async (c) => {
  const username = c.get("user").username;
  const body = (await c.req.json().catch(() => null)) as { token?: unknown } | null;
  const token = typeof body?.token === "string" ? body.token.trim() : "";
  if (token.length < 8) {
    return c.json(
      { error: "Paste an Apify key from console.apify.com → Settings → Integrations" },
      400,
    );
  }
  const stored: StoredApify = {
    token,
    savedAt: Date.now(),
    savedBy: username,
    valid: null,
    source: "file",
  };
  await writeApify(username, stored);
  const checked = await checkApify(username);
  return c.json(publicApifyStatus(checked ?? stored));
});

instagramApp.put("/apify/slow", async (c) => {
  const username = c.get("user").username;
  const body = (await c.req.json().catch(() => null)) as { slow?: unknown } | null;
  const next = await updateApify(username, (s) => ({ ...s, slow: body?.slow === true }));
  if (!next) return c.json({ error: "No Apify key saved" }, 404);
  return c.json(publicApifyStatus(next));
});

instagramApp.post("/apify/check", async (c) => {
  const username = c.get("user").username;
  const checked = await checkApify(username);
  if (!checked) return c.json({ error: "No Apify key saved" }, 404);
  return c.json(publicApifyStatus(checked));
});

instagramApp.delete("/apify", async (c) => {
  const username = c.get("user").username;
  await clearApify(username);
  return c.json(publicApifyStatus(await readApify(username)));
});

/* ---- routes: library ---- */

const bareLinkUrl = (u: unknown) =>
  String(u ?? "").trim().split(/[?#]/)[0]!.replace(/^https?:\/\/(?:www\.|m\.)?/i, "").replace(/\/$/, "");
const normLinkUrl = (u: unknown) =>
  String(u ?? "").trim().replace(/#.*$/, "").replace(/^https?:\/\/(?:www\.|m\.)?/i, "").replace(/\/+$/, "").toLowerCase();

interface LookupIndexEntry {
  id: string;
  mtimeMs: number;
  size: number;
  shortcode: string;
  url: string;
  input: string;
}

/** Lightweight mtime-validated lookup index so ?shortcode= and ?link= avoid re-reading or returning the whole library. */
const postLookupIndex = new Map<string, LookupIndexEntry>();

async function syncLookupIndex(): Promise<LookupIndexEntry[]> {
  const ids = await allIds();
  const active = new Set<string>();
  const entries: LookupIndexEntry[] = [];
  await Promise.all(
    ids.map(async (id) => {
      const file = metaPath(id);
      active.add(file);
      let st: { mtimeMs: number; size: number };
      try {
        st = await stat(file);
      } catch {
        postLookupIndex.delete(file);
        return;
      }
      const cached = postLookupIndex.get(file);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        entries.push(cached);
        return;
      }
      const meta = await readMeta(id);
      if (!meta) {
        postLookupIndex.delete(file);
        return;
      }
      const fresh: LookupIndexEntry = {
        id: meta.id,
        mtimeMs: st.mtimeMs,
        size: st.size,
        shortcode: meta.shortcode || "",
        url: meta.url || "",
        input: meta.input || "",
      };
      postLookupIndex.set(file, fresh);
      entries.push(fresh);
    }),
  );
  for (const key of postLookupIndex.keys()) {
    if (!active.has(key)) postLookupIndex.delete(key);
  }
  return entries;
}

function lookupMatcher(shortcode: string, link: string): (e: Pick<LookupIndexEntry, "id" | "shortcode" | "url" | "input">) => boolean {
  const checks: Array<(e: Pick<LookupIndexEntry, "id" | "shortcode" | "url" | "input">) => boolean> = [];
  if (shortcode) {
    checks.push((e) => e.shortcode === shortcode || e.shortcode === `yt-${shortcode}` || e.id === shortcode);
  }
  if (link) {
    let code = "";
    let bare = "";
    let parsedSocial = false;
    try {
      const yt = parseYoutubeUrl(link);
      if (yt) {
        parsedSocial = true;
        code = `yt-${yt.videoId}`;
      } else {
        const ig = parseInstagramUrl(link);
        parsedSocial = true;
        if (ig.kind === "post") code = ig.shortcode;
        bare = bareLinkUrl(ig.kind === "share" ? ig.url : link);
      }
    } catch {
      parsedSocial = false;
    }
    if (parsedSocial) {
      checks.push((e) => (!!code && e.shortcode === code) || (!!bare && (bareLinkUrl(e.url) === bare || bareLinkUrl(e.input) === bare)));
    } else {
      const norm = normLinkUrl(link);
      checks.push((e) => !!norm && (normLinkUrl(e.url) === norm || normLinkUrl(e.input) === norm));
    }
  }
  return (e) => checks.every((fn) => fn(e));
}

instagramApp.get("/", async (c) => {
  const user = c.get("user");
  const shortcode = (c.req.query("shortcode") || "").trim();
  const link = (c.req.query("link") || "").trim();
  const q = (c.req.query("q") || "").trim();
  const account = (c.req.query("account") || "").trim();
  const tag = (c.req.query("tag") || "").trim().toLowerCase();
  const sort = (c.req.query("sort") || "pulled").trim();
  const starred = c.req.query("starred") === "1";
  const idea = parseIdeaStatus(c.req.query("idea"));
  const savedFor = parseSavedFor(c.req.query("savedFor"));
  const stack = (c.req.query("stack") || "").trim();
  const shelf = parseShelf(c.req.query("shelf"));
  const projectId = queryProjectId(c);
  const focus = account
    ? okId(account)
      ? await ownedAccount(account, user)
      : await findAccount(user, "", account.replace(/^@/, ""))
    : null;

  if (shortcode || link) {
    const match = lookupMatcher(shortcode, link);
    const candidates = (await syncLookupIndex()).filter(match);
    if (!candidates.length) return c.json([]);
    const scope = await projectScope(user, projectId);
    const loaded = (await Promise.all(candidates.map((e) => readMeta(e.id)))).filter(
      (m): m is PostMeta =>
        !!m &&
        onShelf(m, shelf) &&
        listedFor(m, user) &&
        scope.postIn(m) &&
        postInProject(m, projectId, { focus: focus && { ...focus, mine: isMine(focus, scope.links) }, mine: scope.mine }),
    );
    return c.json(loaded.map(publicMeta));
  }

  const metas = await metasInProject(user, projectId, focus, shelf);
  let out = metas;
  if (account && !focus) {
    out = out.filter(
      (m) => m.accountId === account || m.creator.username.toLowerCase() === account.replace(/^@/, "").toLowerCase(),
    );
  }
  if (starred) out = out.filter((m) => m.starred);
  if (idea) out = out.filter((m) => ideaStatusOf(m.ideaStatus) === idea);
  if (savedFor?.length) out = out.filter((m) => savedFor.every((k) => matchesSavedFor(m.savedFor, k)));
  if (stack) out = out.filter((m) => m.stackId === stack);
  if (tag) {
    out = out.filter((m) => (m.tags ?? []).some((t) => t.label.toLowerCase() === tag || `${t.kind}:${t.label}`.toLowerCase() === tag));
  }
  if (q) {
    const kept: PostMeta[] = [];
    for (const m of out) {
      const hay =
        (await readSearchText(m.id)) ||
        buildSearchText([`@${m.creator.username}`, m.creator.fullName, m.caption, tagsHaystack(m.tags)]);
      if (matchesQuery(q, hay)) kept.push(m);
    }
    out = kept;
  }
  out.sort((a, b) => {
    if (sort === "posted") return (b.takenAt || 0) - (a.takenAt || 0);
    if (sort === "plays" || sort === "virality") return virality(b.counts) - virality(a.counts);
    if (sort === "rank") return (b.rank ?? -1) - (a.rank ?? -1);
    if (sort === "account") return (a.creator.username || "").localeCompare(b.creator.username || "");
    if (sort === "age") return (b.ageAtPullMs || 0) - (a.ageAtPullMs || 0);
    return (b.pulledAt || b.createdAt) - (a.pulledAt || a.createdAt);
  });
  return c.json(out.map(publicMeta));
});

type IngestOne =
  | { ok: true; meta: PostMeta; existing?: boolean }
  | { ok: false; error: string; status: 400 | 409 | 500 };

async function ingestOne(
  input: string,
  user: SessionUser,
  mode: IngestMode,
  queued: Map<string, PostMeta>,
  recipe: Recipe,
  run: "now" | "later",
  projectId?: string,
  keep?: KeepChoice,
): Promise<IngestOne> {
  let ytRef: YoutubeRef | null;
  let parsed: ReturnType<typeof parseInstagramUrl> | null = null;
  try {
    ytRef = parseYoutubeUrl(input);
    if (!ytRef) parsed = parseInstagramUrl(input);
  } catch (e) {
    return {
      ok: false,
      error: e instanceof InstagramUrlError || e instanceof YoutubeUrlError ? e.message : "Invalid link",
      status: 400,
    };
  }
  if (parsed?.kind === "profile") {
    return { ok: false, error: "Use Add account for profile links", status: 400 };
  }
  const shortcode = ytRef ? `yt-${ytRef.videoId}` : parsed?.kind === "post" ? parsed.shortcode : "";
  const reelHint = ytRef ? ytRef.short : parsed?.kind === "post" ? parsed.reelHint : false;
  const url = ytRef ? ytRef.canonical : parsed?.kind === "post" ? parsed.canonical : (parsed?.url ?? "");
  if (shortcode && queued.has(shortcode)) {
    return { ok: true, meta: queued.get(shortcode)!, existing: true };
  }
  if (shortcode) {
    const existing = await findByShortcode(shortcode, user);
    if (existing) {
      const mineAcc = await ownerMine(user);
      if (projectId && !existing.projectId && !(mineAcc && accountOwnsPost(mineAcc, existing))) {
        existing.projectId = projectId;
        await persist(existing);
      }
      queued.set(shortcode, existing);
      return { ok: true, meta: existing, existing: true };
    }
  }
  if (wants(recipe, "media") && (await libraryBytes(user)) >= MAX_TOTAL_BYTES) {
    return {
      ok: false,
      error: `Saved posts are over the ${Math.round(MAX_TOTAL_BYTES / 1024 ** 3)} GB limit: delete some posts first`,
      status: 409,
    };
  }
  const id = randomUUID();
  const now = Date.now();
  const later = run === "later";
  const meta: PostMeta = {
    id,
    owner: user.username,
    ...(projectId ? { projectId } : {}),
    ...(ytRef ? { platform: "youtube" as const } : {}),
    status: later ? "ready" : "processing",
    step: later ? undefined : "queued",
    progress: later ? 0 : 0,
    input,
    url,
    shortcode,
    mediaId: shortcode && !ytRef ? shortcodeToMediaId(shortcode) : "",
    kind: reelHint ? "reel" : "post",
    creator: { username: "", id: "" },
    takenAt: 0,
    caption: "",
    counts: { fetchedAt: 0 },
    slides: [],
    comments: {
      status: wants(recipe, "comments") ? "pending" : "skipped",
      count: 0,
      replies: 0,
    },
    bytes: 0,
    createdAt: now,
    updatedAt: now,
    recipe,
    jobs: jobRecords(recipe, later ? "pending" : "pending"),
    source: parsed?.kind === "share" ? "share" : "paste",
    tags: [],
    ideaStatus: "inbox",
  };
  if (keep) applyKeep(meta, keep);
  try {
    await mkdir(postDir(id), { recursive: true });
    await persist(meta);
  } catch (e) {
    await rm(postDir(id), { recursive: true, force: true }).catch(() => {});
    return { ok: false, error: errorMessage(e), status: 500 };
  }
  if (shortcode) queued.set(shortcode, meta);
  if (!later) enqueue(meta, user, recipe.jobs);
  return { ok: true, meta };
}

instagramApp.post("/", async (c) => {
  const user = c.get("user");
  const body = (await c.req.json().catch(() => null)) as {
    url?: unknown;
    urls?: unknown;
    recipe?: unknown;
    run?: unknown;
    projectId?: unknown;
    savedFor?: unknown;
    knowhow?: unknown;
  } | null;
  const keep = parseKeep(body);
  if (!keep) return c.json({ error: "Kept for must be content, format, both, or Know-how" }, 400);
  const chunks: string[] = [];
  if (Array.isArray(body?.urls)) {
    for (const u of body.urls) if (typeof u === "string") chunks.push(u);
  }
  if (typeof body?.url === "string") chunks.push(body.url);
  const blob = chunks.join("\n");
  const inputs = [...new Set([...extractInstagramUrls(blob, MAX_BATCH + 1), ...extractYoutubeUrls(blob, MAX_BATCH + 1)])];
  if (!inputs.length) {
    return c.json({ error: "Paste a link to an Instagram post, reel or carousel, or a YouTube video or Short" }, 400);
  }
  if (inputs.length > MAX_BATCH) {
    return c.json({ error: `Paste at most ${MAX_BATCH} links at a time` }, 400);
  }
  const recipe = parseRecipe(body?.recipe);
  const run = parseRunWhen(body?.run);
  const projectId = await resolveProjectId(
    user,
    typeof body?.projectId === "string" ? body.projectId : undefined,
  );
  let mode: IngestMode = "apify";
  if (run === "now") {
    const gate = await ingestGate(user.username);
    if (!gate.ok) return c.json({ error: gate.error, code: gate.code }, 409);
    mode = gate.mode;
  }
  const posts: Array<ReturnType<typeof publicMeta> & { existing?: boolean }> = [];
  const errors: { input: string; error: string }[] = [];
  const queued = new Map<string, PostMeta>();
  let created = 0;
  let toppedUp = 0;
  let failStatus: 400 | 409 | 500 = 400;
  for (const input of inputs) {
    const result = await ingestOne(input, user, mode, queued, recipe, run, projectId, keep);
    if (result.ok) {
      if (result.existing) {
        // Already in the library: run whatever this recipe adds; finished jobs are skipped.
        const moved = applyKeep(result.meta, keep);
        const action = stampExistingPull(result.meta, recipe, run);
        if (action === "enqueue") {
          enqueue(result.meta, user, recipe.jobs);
          toppedUp++;
        }
        if (action !== "skip" || moved) await persist(result.meta);
      }
      posts.push({ ...publicMeta(result.meta), existing: result.existing === true });
      if (!result.existing) created++;
    } else {
      errors.push({ input, error: result.error });
      failStatus = result.status;
    }
  }
  if (!posts.length) {
    return c.json({ error: errors[0]?.error || "Could not save the post", errors }, failStatus);
  }
  return c.json({ posts, errors }, (created || toppedUp) && run === "now" ? 202 : 200);
});

/** Why a shared link was saved but not crawled, worded for a phone (no "paste above"). */
function shareLaterReason(code: string): string {
  if (code === "APIFY_INVALID") return "needs a new Apify key";
  return "needs an Apify key";
}

/**
 * POST /share {text, savedFor?, knowhow?}: whatever a phone's share sheet hands
 * over, a bare link or a caption with one inside (the Creator Toolset iPhone
 * app's share extension), and why it is kept: content, format, or Know-how.
 * Post links are saved and crawled now when crawling is set up, otherwise saved
 * for later; with no post link, a profile link adds the account. `message` is
 * the one line the phone shows.
 */
instagramApp.post("/share", async (c) => {
  const user = c.get("user");
  const body = (await c.req.json().catch(() => null)) as {
    text?: unknown;
    savedFor?: unknown;
    knowhow?: unknown;
    projectId?: unknown;
  } | null;
  const text = typeof body?.text === "string" ? body.text : "";
  const keep = parseKeep(body);
  if (!keep) return c.json({ error: "Kept for must be content, format, both, or Know-how" }, 400);
  const gate = await ingestGate(user.username);
  const run = gate.ok ? "now" : "later";
  const later = gate.ok ? "" : ` for later: ${shareLaterReason(gate.code)}`;

  const inputs = [...new Set([...extractInstagramUrls(text, MAX_BATCH), ...extractYoutubeUrls(text, MAX_BATCH)])].slice(0, MAX_BATCH);
  if (inputs.length) {
    // Kept from the phone to read or remake: transcript and slide text come with it.
    const recipe = recipeFromPreset("watch");
    // the project picked on the phone's share card, else the current one
    const projectId = await resolveProjectId(user, typeof body?.projectId === "string" && okId(body.projectId) ? body.projectId : undefined);
    const queued = new Map<string, PostMeta>();
    const posts: ReturnType<typeof publicMeta>[] = [];
    const errors: { input: string; error: string }[] = [];
    let created = 0;
    let moved = false;
    let failStatus: 400 | 409 | 500 = 400;
    for (const input of inputs) {
      const result = await ingestOne(input, user, gate.mode, queued, recipe, run, projectId, keep);
      if (!result.ok) {
        errors.push({ input, error: result.error });
        failStatus = result.status;
        continue;
      }
      if (!result.existing) created++;
      else {
        const changed = applyKeep(result.meta, keep);
        moved ||= changed;
        // Shared again: refresh its numbers, as a paste would.
        const refresh = run === "now" && stampExistingPull(result.meta, recipe, run) === "enqueue";
        if (refresh) enqueue(result.meta, user, recipe.jobs);
        if (refresh || changed) await persist(result.meta);
      }
      posts.push(publicMeta(result.meta));
    }
    if (!posts.length) return c.json({ error: errors[0].error, errors }, failStatus);
    const where = keepLabel(posts[0]);
    const saved = `${created > 1 ? `Saved ${created} posts` : "Saved"} to ${where}`;
    const message = created
      ? gate.ok
        ? where === "Know-how" ? saved : `${saved}, analyzing`
        : `${saved}${later}`
      : moved
        ? `Already saved, moved to ${where}`
        : "Already saved";
    return c.json({ message, posts, accounts: [], errors }, created && gate.ok ? 202 : 200);
  }

  const profile = extractInstagramProfiles(text, 1)[0];
  if (profile) {
    const result = await addAccountFor(user, profile, { run, mine: false });
    if (!result.ok) return c.json({ error: result.error }, result.status);
    const name = `@${result.meta.username}`;
    const message = result.existing
      ? `${name} is already added`
      : gate.ok
        ? `Added ${name}, listing the posts`
        : `Added ${name}${later}`;
    return c.json(
      { message, posts: [], accounts: [await publicAccount(result.meta)], errors: [] },
      !result.existing && gate.ok ? 202 : 200,
    );
  }

  return c.json({ error: "No Instagram link in the shared text" }, 400);
});

instagramApp.get("/stacks", async (c) => {
  const user = c.get("user");
  const projectId = queryProjectId(c);
  const posts = await metasInProject(user, projectId);
  const byStack = new Map<string, PostMeta[]>();
  for (const p of posts) {
    if (!p.stackId) continue;
    const list = byStack.get(p.stackId) ?? [];
    list.push(p);
    byStack.set(p.stackId, list);
  }
  const stacks = (await allStacks()).filter((s) => listedStack(s, user) && inProject(s, projectId));
  return c.json(stacks.map((s) => publicStack(s, byStack.get(s.id) ?? [])));
});

instagramApp.post("/stacks", async (c) => {
  const user = c.get("user");
  const body = (await c.req.json().catch(() => null)) as {
    title?: unknown;
    postIds?: unknown;
  } | null;
  const title =
    typeof body?.title === "string" ? body.title.trim().slice(0, 80) : "";
  const ids = Array.isArray(body?.postIds)
    ? body.postIds.filter((id): id is string => typeof id === "string" && okId(id))
    : [];
  if (!title) return c.json({ error: "Needs a topic name" }, 400);
  if (ids.length < 2) return c.json({ error: "A topic needs at least two posts" }, 400);
  const now = Date.now();
  const projectId = await resolveProjectId(user);
  const stack: StackMeta = {
    id: randomUUID(),
    title,
    owner: user.username,
    ...(projectId ? { projectId } : {}),
    createdAt: now,
    updatedAt: now,
    ideaStatus: "inbox",
  };
  const members: PostMeta[] = [];
  for (const id of ids) {
    const meta = await ownedMeta(id, user);
    if (!meta) continue;
    meta.stackId = stack.id;
    await persist(meta);
    members.push(meta);
  }
  if (members.length < 2) {
    for (const m of members) {
      delete m.stackId;
      await persist(m);
    }
    return c.json({ error: "A topic needs at least two posts you own" }, 400);
  }
  await persistStack(stack);
  return c.json(publicStack(stack, members), 201);
});

instagramApp.patch("/stacks/:id", async (c) => {
  const user = c.get("user");
  const stack = await ownedStack(c.req.param("id"), user);
  if (!stack) return c.json({ error: "Not found" }, 404);
  const body = (await c.req.json().catch(() => null)) as {
    title?: unknown;
    add?: unknown;
    remove?: unknown;
    ideaStatus?: unknown;
  } | null;
  if (body && "ideaStatus" in body) {
    const s = parseIdeaStatus(body.ideaStatus);
    if (!s) return c.json({ error: "Status must be inbox, idea, done, or skip" }, 400);
    stack.ideaStatus = s;
    for (const m of await allMetas()) {
      if (m.stackId !== stack.id || !listedFor(m, user)) continue;
      m.ideaStatus = s;
      await persist(m);
    }
  }
  if (typeof body?.title === "string" && body.title.trim()) {
    stack.title = body.title.trim().slice(0, 80);
  }
  await persistStack(stack);
  const add = Array.isArray(body?.add)
    ? body.add.filter((id): id is string => typeof id === "string" && okId(id))
    : [];
  const remove = Array.isArray(body?.remove)
    ? body.remove.filter((id): id is string => typeof id === "string" && okId(id))
    : [];
  for (const id of add) {
    const meta = await ownedMeta(id, user);
    if (!meta) continue;
    meta.stackId = stack.id;
    await persist(meta);
  }
  for (const id of remove) {
    const meta = await ownedMeta(id, user);
    if (!meta || meta.stackId !== stack.id) continue;
    delete meta.stackId;
    await persist(meta);
  }
  const members = (await allMetas()).filter((m) => listedFor(m, user) && m.stackId === stack.id);
  if (members.length < 2) {
    for (const m of members) {
      delete m.stackId;
      await persist(m);
    }
    await rm(stackPath(stack.id), { force: true });
    return c.json({ ok: true, dissolved: true });
  }
  return c.json(publicStack(stack, members));
});

instagramApp.delete("/stacks/:id", async (c) => {
  const user = c.get("user");
  const stack = await ownedStack(c.req.param("id"), user);
  if (!stack) return c.json({ error: "Not found" }, 404);
  for (const m of await allMetas()) {
    if (m.stackId !== stack.id || !listedFor(m, user)) continue;
    delete m.stackId;
    await persist(m);
  }
  await rm(stackPath(stack.id), { force: true });
  return c.json({ ok: true });
});

instagramApp.post("/research", async (c) => {
  const user = c.get("user");
  const body = (await c.req.json().catch(() => null)) as {
    ids?: unknown;
    ideaStatus?: unknown;
    rank?: unknown;
    stackId?: unknown;
    savedFor?: unknown;
    knowhow?: unknown;
  } | null;
  const ids = Array.isArray(body?.ids)
    ? body.ids.filter((id): id is string => typeof id === "string" && okId(id))
    : [];
  if (!ids.length) return c.json({ error: "Pick at least one post" }, 400);
  const posts: PostMeta[] = [];
  for (const id of ids) {
    const meta = await ownedMeta(id, user);
    if (!meta) continue;
    const err = await applyResearch(meta, body ?? {}, user);
    if (err) return c.json({ error: err }, 400);
    await persist(meta);
    posts.push(meta);
  }
  return c.json({ posts: posts.map(publicMeta) });
});

instagramApp.get("/ideas", async (c) => {
  return c.json(await readIdeaBoard(c.get("user"), queryProjectId(c)));
});

instagramApp.post("/ideas", async (c) => {
  try {
    const body = (await c.req.json().catch(() => null)) as { projectId?: unknown } | null;
    const projectId =
      typeof body?.projectId === "string" && okId(body.projectId) ? body.projectId : queryProjectId(c);
    return c.json(await generateIdeaBoard(c.get("user"), undefined, projectId));
  } catch (e) {
    return c.json({ error: errorMessage(e) }, 400);
  }
});

// POST /api/instagram/ideas/stop → { ok }: every idea board this account is finding now ends, as "Stopped"
instagramApp.post("/ideas/stop", (c) => {
  const user = c.get("user");
  for (const [key, stop] of boardStops) {
    if (!key.startsWith(`${user.username}:`)) continue;
    stop.abort();
    // the lock goes now, not when the stopped run unwinds, so Find ideas right after starts a new one
    boardLocks.delete(key);
    boardStops.delete(key);
  }
  announceSoon(user.username, "instagram");
  return c.json({ ok: true });
});

instagramApp.get("/analysis", async (c) => {
  const user = c.get("user");
  const projectId = queryProjectId(c);
  const posts = await metasInProject(user, projectId);
  const scope = await projectScope(user, projectId);
  const accounts = (await allAccounts()).filter((a) => listedAccountIn(a, user, scope));
  const hooks = hookPatterns(
    posts.map((p) => ({
      id: p.id,
      hook: p.slides[0]?.vision.hook || (p.tags ?? []).find((t) => t.kind === "hook")?.label,
      rank: p.rank,
      virality: virality(p.counts),
    })),
  );
  const velocity: Array<{
    id: string;
    username: string;
    caption: string;
    playsPerDay: number;
    elapsedMs: number;
    firstPlays?: number;
    lastPlays?: number;
  }> = [];
  for (const p of posts) {
    const snaps = await loadSnapshots(snapshotsPath(p.id));
    if (snaps.length < 2) continue;
    const first = snaps[0]!;
    const last = snaps[snaps.length - 1]!;
    const rate = playsPerDay(first, last);
    if (rate === undefined) continue;
    velocity.push({
      id: p.id,
      username: p.creator.username,
      caption: p.caption.split("\n")[0]?.slice(0, 80) || p.url,
      playsPerDay: Math.round(rate),
      elapsedMs: last.at - first.at,
      firstPlays: first.plays,
      lastPlays: last.plays,
    });
  }
  velocity.sort((a, b) => Math.abs(b.playsPerDay) - Math.abs(a.playsPerDay));
  const catalogs = await Promise.all(
    accounts.map(async (a) => ({
      id: a.id,
      username: a.username,
      catalog: await loadCatalog(a.id),
    })),
  );
  const cadence = postingCadence(catalogs);
  const mix = catalogs
    .filter((a) => a.catalog.length > 0)
    .map((a) => ({
      accountId: a.id,
      username: a.username,
      ...catalogMix(a.catalog),
      byKind: kindAverages(a.catalog),
      medianPlays: medianPlays(a.catalog),
      postsPerWeek: cadence.find((c) => c.accountId === a.id)?.postsPerWeek,
      medianGapDays: cadence.find((c) => c.accountId === a.id)?.medianGapDays,
    }));
  const duplicates = catalogs.flatMap((a) =>
    detectReposts(
      a.catalog.map((row) => ({
        shortcode: row.shortcode,
        captionPreview: row.captionPreview,
        caption: row.caption,
        kind: row.kind,
        postId: row.postId,
      })),
      posts.map((p) => ({
        id: p.id,
        shortcode: p.shortcode,
        caption: p.caption,
        username: p.creator.username,
        kind: p.kind,
      })),
    ).map((cluster) => ({ ...cluster, accountId: a.id, username: a.username })),
  );
  duplicates.sort((a, b) => b.score - a.score);
  const texts: string[] = [];
  // what commenters say, from Jev's read of each comment
  const commentKinds: Record<string, number> = {};
  const openQuestions: { postId: string; text: string; likes: number; p: number }[] = [];
  for (const p of posts) {
    const file = await loadComments(p.id);
    if (!file) continue;
    const walk = (list: Comment[]) => {
      for (const cm of list) {
        if (!cm.lowValue) texts.push(cm.text);
        if (cm.judged) {
          commentKinds[cm.judged.kind] = (commentKinds[cm.judged.kind] ?? 0) + 1;
          if (cm.judged.needsAnswer >= QUESTION_MIN) {
            openQuestions.push({ postId: p.id, text: cm.text, likes: cm.likeCount, p: cm.judged.needsAnswer });
          }
        }
        if (cm.replies?.length) walk(cm.replies);
      }
    };
    walk(file.comments);
  }
  openQuestions.sort((a, b) => b.likes - a.likes || b.p - a.p);
  return c.json({
    hooks,
    velocity: velocity.slice(0, 24),
    cadence,
    mix,
    duplicates: duplicates.slice(0, 24),
    commentThemes: commentThemes(texts),
    commentKinds,
    topQuestions: openQuestions.slice(0, 12).map(({ postId, text, likes }) => ({ postId, text, likes })),
  });
});

instagramApp.get("/similar", async (c) => {
  const user = c.get("user");
  const q = (c.req.query("q") || "").trim();
  if (q.length < 3) return c.json({ error: "Describe the idea in a few words" }, 400);
  const projectId = queryProjectId(c);
  const query = makeEmbedding(q);
  const scored = [];
  for (const p of await metasInProject(user, projectId)) {
    const emb = await embeddingFor(p);
    scored.push({ post: publicMeta(p), score: cosine(query.vector, emb.vector) });
  }
  scored.sort((a, b) => b.score - a.score);
  return c.json(scored.filter((s) => s.score > 0).slice(0, 24));
});

/**
 * Everything in a research library is the same niche, so "similar" only
 * means near-duplicates: the same media, or text so close it is the same
 * script. Loose topical overlap is what the stacks and tags are for.
 */
// 0.9, as a repost is told apart elsewhere (lib/instagram/duplicates.ts REPOST_MIN): at 0.55 every post of the same
// niche scored about 0.75 against every other one, and the list was full of posts that had nothing in common.
const SAME_TEXT_MIN = 0.9;

instagramApp.get("/similar/:id", async (c) => {
  const user = c.get("user");
  const meta = await ownedMeta(c.req.param("id"), user);
  if (!meta) return c.json({ error: "Not found" }, 404);
  const mine = await embeddingFor(meta);
  const myFps = meta.slides.map((s) => s.fingerprint);
  const scored: Array<{ post: ReturnType<typeof publicMeta>; score: number; reason: "media" | "text" }> = [];
  for (const p of (await allMetas()).filter((m) => onShelf(m, "library") && listedFor(m, user) && m.id !== meta.id)) {
    const theirs = p.slides.map((s) => s.fingerprint);
    const whole = myFps.length > 0 && myFps.every(Boolean) && samePost(myFps, theirs);
    const anySlide =
      !whole && myFps.some((f) => !!f && theirs.some((t) => !!t && sameMedia(f, t)));
    const text = cosine(mine.vector, (await embeddingFor(p)).vector);
    if (whole || anySlide) scored.push({ post: publicMeta(p), score: Math.max(text, 0.99), reason: "media" });
    else if (text >= SAME_TEXT_MIN) scored.push({ post: publicMeta(p), score: text, reason: "text" });
  }
  scored.sort((a, b) => b.score - a.score);
  return c.json(scored.slice(0, 8));
});

/** Ranked topic search: any query term can match, more terms in better fields rank higher. */
/** What each source has, by part, so the Workshop's AI can decide what to pull. */
export interface SourceIndexEntry {
  id: string;
  handle: string;
  kind: PostKind;
  url: string;
  hook: string;
  has: { slides: number; transcript: number; caption: number; comments: number };
  savedFor?: PostMeta["savedFor"];
  accountId?: string;
}

/**
 * Workshop: transcribe the posts that were never transcribed and wait for it
 * (up to `waitMs`), so the AI reads the words instead of an empty pull.
 */
export async function transcribeForUser(ids: string[], user: SessionUser, waitMs = 90_000, languages?: string[]): Promise<void> {
  const metas = (await Promise.all(ids.map((id) => ownedMeta(id, user)))).filter(
    (m): m is PostMeta => !!m && !isJobDone(m.jobs, "transcript"),
  );
  if (!metas.length || !(await ingestGate(user.username)).ok) return;
  // a project's language is the person's own speech: another creator's reel added as a source keeps its own (detected)
  const links = languages?.length ? await accountProjects(user.username) : new Map<string, string>();
  const own = languages?.length ? (await allAccounts()).filter((a) => a.owner === user.username && isMine(a, links)) : [];
  for (const meta of metas) {
    if (languages?.length && own.some((a) => accountOwnsPost(a, meta))) setPostTranscriptLanguages(meta.id, languages);
    meta.jobs = patchJob(meta.jobs, "transcript", { status: "pending" });
    queueOrFollowUp(meta, user, ["transcript"], {});
    await persist(meta);
  }
  for (const until = Date.now() + waitMs; Date.now() < until; ) {
    await new Promise((r) => setTimeout(r, 1500));
    const now = await Promise.all(metas.map((m) => readMeta(m.id)));
    if (now.every((m) => !m || ["done", "skipped", "error"].includes(jobStatusOf(m.jobs, "transcript")))) return;
  }
}

export async function sourceIndexForUser(ids: string[], user: SessionUser): Promise<SourceIndexEntry[]> {
  const out: SourceIndexEntry[] = [];
  for (const id of ids) {
    const m = okId(id) ? await readMeta(id) : null;
    if (!m || !canSee(m, user)) continue;
    const slides = m.slides.reduce((n, s) => n + (s.vision.hook?.length ?? 0) + (s.vision.onScreenText?.length ?? 0) + (s.vision.description?.length ?? 0) + (s.caption?.length ?? 0), 0);
    const transcript = m.slides.reduce((n, s) => n + (s.transcript.status === "done" ? (s.transcript.words ?? 0) : 0), 0);
    const hook =
      m.idea?.title?.trim() ||
      m.slides[0]?.vision.hook?.trim() ||
      m.caption.split("\n").find((l) => l.trim())?.trim() ||
      "";
    out.push({
      id: m.id,
      handle: m.creator.username,
      kind: m.kind,
      url: m.url,
      hook: hook.slice(0, 140),
      has: { slides, transcript, caption: m.caption.trim().length, comments: m.comments?.count ?? 0 },
      savedFor: m.savedFor,
      accountId: m.accountId,
    });
  }
  return out;
}

/** Jev's relevance per search, briefly: the search box re-asks as you type. */
const rerankCache = new Map<string, { scores: Map<string, number>; at: number }>();
const RERANK_TTL_MS = 10 * 60_000;
function pruneRerankCache(): void {
  const now = Date.now();
  for (const [k, v] of rerankCache) if (now - v.at > RERANK_TTL_MS) rerankCache.delete(k);
  while (rerankCache.size > 500) rerankCache.delete(rerankCache.keys().next().value!);
}

/** What a post is about, for the re-ranker. */
function rerankText(m: PostMeta): string {
  return [
    m.idea ? `Topic: ${m.idea.title} — ${m.idea.takeaway}` : "",
    m.slides[0]?.vision.hook ? `Hook: ${m.slides[0].vision.hook}` : "",
    m.caption ? `Caption: ${m.caption.slice(0, 700)}` : "",
    m.slides[0]?.vision.description ? `Shows: ${m.slides[0].vision.description.slice(0, 300)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Ranked topic search over the library this user can see (the Workshop's AI uses it too). */
export async function findPostsForUser(
  q: string,
  user: SessionUser,
  opts: { kind?: PostKind; limit?: number; accountId?: string; projectId?: string } = {},
) {
  const focus = opts.accountId ? await ownedAccount(opts.accountId, user) : null;
  const metas = opts.accountId && !focus
    ? []
    : await metasInProject(user, opts.projectId, focus);
  const byId = new Map(metas.map((m) => [m.id, m]));
  const docs: FindDoc[] = [];
  for (const m of metas) docs.push(await findDocFor(m));
  const all = rankFind(q, docs);
  const counts: Record<PostKind, number> = { reel: 0, carousel: 0, post: 0 };
  for (const h of all) counts[byId.get(h.id)!.kind]++;
  const limit = Math.max(1, Math.min(200, opts.limit ?? 80));
  let ranked: ((typeof all)[number] & { relevance?: number })[] = opts.kind
    ? all.filter((h) => byId.get(h.id)!.kind === opts.kind)
    : all;
  // a descriptive search: Jev re-orders the top by what the posts are about
  const tsKey = typesafeFor(user);
  if (tsKey && queryTerms(q).length >= RERANK_MIN_TERMS && ranked.length > 1) {
    const top = ranked.slice(0, RERANK_TOP);
    const key = `${user.username}|${opts.projectId ?? ""}|${q.toLowerCase()}|${top.map((h) => h.id).join(",")}`;
    try {
      let scores = rerankCache.get(key)?.scores;
      if (!scores) {
        scores = await relevance(tsKey, q, top.map((h) => ({ id: h.id, text: rerankText(byId.get(h.id)!) })));
        rerankCache.set(key, { scores, at: Date.now() });
        pruneRerankCache();
      }
      ranked = applyRelevance(ranked, scores);
    } catch (e) {
      console.warn(`[instagram] search re-rank failed, keeping word order: ${errorMessage(e)}`);
    }
  }
  const hits = ranked.slice(0, limit).map((h) => ({
    post: publicMeta(byId.get(h.id)!),
    score: Math.round(h.score * 1000) / 1000,
    matches: h.matches,
    commentsOnly: h.commentsOnly,
    ...(h.relevance !== undefined ? { relevance: h.relevance } : {}),
  }));
  return { hits, counts };
}

instagramApp.get("/find", async (c) => {
  const user = c.get("user");
  const q = (c.req.query("q") || "").trim();
  if (q.length < 2) return c.json({ error: "Type at least two characters" }, 400);
  const kindRaw = c.req.query("kind");
  const kind = kindRaw === "reel" || kindRaw === "carousel" || kindRaw === "post" ? kindRaw : undefined;
  const accountId = (c.req.query("account") || "").trim();
  const limit = Number(c.req.query("limit")) || 80;
  return c.json(
    await findPostsForUser(q, user, {
      kind,
      limit,
      accountId: okId(accountId) ? accountId : undefined,
      projectId: queryProjectId(c),
    }),
  );
});

instagramApp.post("/packs", async (c) => {
  const user = c.get("user");
  const body = (await c.req.json().catch(() => null)) as {
    ids?: unknown;
    perPost?: unknown;
    total?: unknown;
  } | null;
  const ids = Array.isArray(body?.ids)
    ? body.ids.filter((x): x is string => typeof x === "string").slice(0, 40)
    : [];
  if (!ids.length) return c.json({ error: "Pick at least one post" }, 400);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);
  try {
    return c.json(await packPostsForUser(ids, user, { perPost: num(body?.perPost), total: num(body?.total) }));
  } catch (e) {
    return c.json({ error: errorMessage(e) }, 400);
  }
});

const publicAccount = async (m: AccountMeta, catalogCount = 0, links?: Map<string, string>) => ({
  ...m,
  own: isMine(m, links ?? (await accountProjects(m.owner))) || undefined,
  profilePic: undefined,
  avatarUrl: existsSync(accountAvatarPath(m.id))
    ? `/api/instagram/accounts/${m.id}/avatar`
    : undefined,
  catalogCount,
});

instagramApp.get("/accounts", async (c) => {
  const user = c.get("user");
  const q = (c.req.query("q") || "").trim().replace(/^@/, "");
  const projectId = queryProjectId(c);
  const scope = await projectScope(user, projectId);
  const list = (await allAccounts()).filter((a) => listedAccountIn(a, user, scope));
  const posts = (await allMetas()).filter((m) => listedFor(m, user));
  const out = [];
  for (const a of list) {
    if (q && !a.username.toLowerCase().includes(q.toLowerCase()) && !a.fullName?.toLowerCase().includes(q.toLowerCase())) {
      continue;
    }
    const catalog = await loadCatalog(a.id);
    const owned = posts.filter((p) => accountOwnsPost(a, p) && (isMine(a, scope.links) || inProject(p, projectId))).length;
    out.push({ ...(await publicAccount(a, Math.max(catalog.length, owned), scope.links)), libraryCount: owned });
  }
  out.sort((a, b) => Number(!!b.own) - Number(!!a.own) || b.updatedAt - a.updatedAt);
  return c.json(out);
});

type AddAccount =
  | { ok: true; meta: AccountMeta; existing: boolean }
  | { ok: false; error: string; code?: string; status: 400 | 409 };

/** Add a profile (URL or @handle) to the library, or find it there; pull it when run is "now". */
async function addAccountFor(
  user: SessionUser,
  raw: string,
  opts: { run: "now" | "later"; mine: boolean; count?: unknown; projectId?: string },
): Promise<AddAccount> {
  const { run, mine } = opts;
  const username = parseProfileHandle(raw) || (raw.startsWith("@") ? raw.slice(1) : "");
  if (!username) {
    return { ok: false, error: "Paste an Instagram profile link or @username", status: 400 };
  }
  const existing = await findAccount(user, "", username);
  const projectId = await resolveProjectId(user, opts.projectId);
  if (mine && opts.projectId && projectId !== opts.projectId) return { ok: false, error: "Workspace changed. Try again.", status: 409 };
  const login = readConnectors(user.username).accounts.find(a =>
    a.platform === "instagram" && a.via === "login" && a.handle.toLowerCase() === username.toLowerCase());
  const linked = login ? login.projectId : existing && (await accountProjects(user.username)).get(existing.id);
  if ((login || linked) && linked !== projectId) {
    return { ok: false, error: "This Instagram account is linked elsewhere. Move it in Settings → Social accounts first.", status: 409 };
  }
  if (run === "now") {
    const pullingMine = mine || existing?.mine === true;
    // read through its own login, or through Business Discovery on the person's: no Apify key needed
    if (!mineUsesGraph({ mine: pullingMine, owner: existing?.owner ?? user.username, username }) && !discoveryCredsFor(user.username, projectId)) {
      const gate = await ingestGate(user.username);
      if (!gate.ok) return { ok: false, error: gate.error, code: gate.code, status: 409 };
    }
  }
  const now = Date.now();
  let meta =
    existing ??
    ({
      id: randomUUID(),
      igUserId: "",
      username,
      owner: user.username,
      ...(projectId && !mine ? { projectId } : {}),
      tags: [],
      counts: { fetchedAt: 0 },
      status: run === "later" ? "ready" : "processing",
      progress: run === "later" ? 0 : 0,
      createdAt: now,
      updatedAt: now,
    } satisfies AccountMeta);
  if (!existing) await persistAccount(meta);
  else if (projectId && !meta.projectId && !mine) {
    meta.projectId = projectId;
    await persistAccount(meta);
  }
  if (mine) {
    await assignMine(meta.owner, meta.id);
    // assignMine wrote its own copy of the record: the run below must keep that one, or its first save drops the flag
    meta = (await readAccount(meta.id)) ?? meta;
  }
  if (run === "now") enqueueAccount(meta, user, ["profile", "catalog"], { count: parseCatalogCount(opts.count) });
  return { ok: true, meta: (await readAccount(meta.id)) ?? meta, existing: !!existing };
}

/**
 * An Instagram account connected through its own Meta login (Settings → Connectors) goes into the Analyzer and is
 * pulled on that login (graphCredsFor). The first one becomes "my account" when there is none yet.
 */
export async function addLoginAccount(user: SessionUser, username: string, projectId?: string): Promise<string | undefined> {
  const r = await addAccountFor(user, `@${username}`, { run: "now", mine: !(await mineAccountId(user)), projectId });
  return r.ok ? r.meta.id : undefined;
}

instagramApp.post("/accounts", async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    url?: unknown;
    username?: unknown;
    run?: unknown;
    count?: unknown;
    mine?: unknown;
    projectId?: unknown;
  } | null;
  const raw =
    typeof body?.username === "string"
      ? body.username
      : typeof body?.url === "string"
        ? body.url
        : "";
  const result = await addAccountFor(c.get("user"), raw, {
    run: parseRunWhen(body?.run),
    mine: body?.mine === true,
    count: body?.count,
    projectId: typeof body?.projectId === "string" ? body.projectId : undefined,
  });
  if (!result.ok) {
    const { error, code, status } = result;
    return c.json(code ? { error, code } : { error }, status);
  }
  return c.json(await publicAccount(result.meta), result.existing ? 200 : 202);
});

instagramApp.get("/accounts/:id/avatar", async (c) => {
  const meta = await ownedAccount(c.req.param("id"), c.get("user"));
  if (!meta) return c.json({ error: "Not found" }, 404);
  const p = accountAvatarPath(meta.id);
  if (!existsSync(p)) return c.json({ error: "No avatar" }, 404);
  return sendFile(c, p, "image/jpeg");
});

instagramApp.get("/accounts/:id", async (c) => {
  const user = c.get("user");
  const meta = await ownedAccount(c.req.param("id"), user);
  if (!meta) return c.json({ error: "Not found" }, 404);
  // a read never writes: the posts are linked to this account in the view only (ingest links and saves them)
  const posts = (await allMetas())
    .filter((m) => listedFor(m, user) && accountOwnsPost(meta, m))
    .map((m) => (m.accountId === meta.id ? m : { ...m, accountId: meta.id }));
  posts.sort((a, b) => (b.takenAt || b.createdAt) - (a.takenAt || a.createdAt));
  const catalog = mergeLibraryIntoCatalog(await loadCatalog(meta.id), posts);
  const snapshots = await loadSnapshots(accountSnapshotsPath(meta.id));
  const library = (await allMetas()).filter((m) => listedFor(m, user));
  const cadence = postingCadence([
    { id: meta.id, username: meta.username, catalog },
  ])[0];
  const [graph, daily] = await Promise.all([loadGraphStats(meta.id), loadGraphDaily(meta.id)]);
  // ?lite=1 (the AI's tools): the rows only, without labelling every new caption with an AI first
  const whatWorks = c.req.query("lite") === "1" ? null : await whatWorksFor(user, meta, catalog, c.req.raw.signal);
  return c.json({
    ...(await publicAccount(meta, catalog.length)),
    // the page never reads a row's Graph record (signed media links, half the response) or its full caption
    catalog: catalog.map(({ graph: _graph, caption: _caption, ...row }) => row),
    posts: posts.map(publicMeta),
    snapshots,
    insights: {
      cadence: cadence ?? {
        accountId: meta.id,
        username: meta.username,
        count: catalog.length,
      },
      mix: catalogMix(catalog),
      byKind: kindAverages(catalog),
      medianPlays: medianPlays(catalog),
      split: visibilitySplit(catalog),
      graph,
      history: daily?.days,
      whatWorks,
      duplicates: detectReposts(
        catalog.map((row) => ({
          shortcode: row.shortcode,
          captionPreview: row.captionPreview,
          caption: row.caption,
          kind: row.kind,
          postId: row.postId,
        })),
        library.map((p) => ({
          id: p.id,
          shortcode: p.shortcode,
          caption: p.caption,
          username: p.creator.username,
          kind: p.kind,
        })),
      ).map((cluster) => ({ ...cluster, members: cluster.members.map(({ caption: _caption, ...m }) => m) })),
    },
  });
});

/** The account's record alone (status, step, progress, counts): what its page asks for while a run is on. */
instagramApp.get("/accounts/:id/status", async (c) => {
  const meta = await ownedAccount(c.req.param("id"), c.get("user"));
  return meta ? c.json(await publicAccount(meta)) : c.json({ error: "Not found" }, 404);
});

instagramApp.post("/accounts/:id/jobs", async (c) => {
  const user = c.get("user");
  const meta = await ownedAccount(c.req.param("id"), user);
  if (!meta) return c.json({ error: "Not found" }, 404);
  const body = (await c.req.json().catch(() => null)) as {
    types?: unknown;
    count?: unknown;
    more?: unknown;
  } | null;
  const types: AccountJobType[] = Array.isArray(body?.types)
    ? body.types.filter((t): t is AccountJobType =>
        t === "profile" || t === "catalog" || t === "stats" || t === "tags",
      )
    : ["catalog"];
  if (!types.length) return c.json({ error: "Pick at least one job" }, 400);
  if (!mineUsesGraph(meta) && !discoveryCredsFor(user.username, meta.projectId)) {
    const gate = await ingestGate(user.username);
    if (!gate.ok) return c.json({ error: gate.error, code: gate.code }, 409);
  }
  queueOrFollowUpAccount(meta, user, types, {
    count: parseCatalogCount(body?.count),
    more: body?.more === true,
  });
  await persistAccount(meta);
  return c.json(await publicAccount(meta), 202);
});

instagramApp.post("/accounts/:id/pull", async (c) => {
  const user = c.get("user");
  const meta = await ownedAccount(c.req.param("id"), user);
  if (!meta) return c.json({ error: "Not found" }, 404);
  const body = (await c.req.json().catch(() => null)) as {
    shortcodes?: unknown;
    recipe?: unknown;
    run?: unknown;
  } | null;
  const codes = Array.isArray(body?.shortcodes)
    ? body.shortcodes.filter((s): s is string => typeof s === "string" && s.length >= 5)
    : [];
  if (!codes.length) return c.json({ error: "Pick at least one video" }, 400);
  const recipe = parseRecipe(body?.recipe);
  const run = parseRunWhen(body?.run);
  let mode: IngestMode = "apify";
  if (run === "now") {
    const gate = await ingestGate(user.username);
    if (!gate.ok) return c.json({ error: gate.error, code: gate.code }, 409);
    mode = gate.mode;
  }
  const catalog = await loadCatalog(meta.id);
  const queued = new Map<string, PostMeta>();
  const posts: Array<ReturnType<typeof publicMeta> & { existing?: boolean }> = [];
  const errors: { input: string; error: string }[] = [];
  let started = false;
  for (const code of codes) {
    const row = catalog.find((x) => x.shortcode === code);
    const url = row?.url || canonicalPostUrl(code, row?.kind === "reel");
    const result = await ingestOne(url, user, mode, queued, recipe, run, meta.projectId);
    if (result.ok) {
      let dirty = false;
      let action: ReturnType<typeof stampExistingPull> | null = null;
      if (result.existing) {
        action = stampExistingPull(result.meta, recipe, run);
        dirty = action !== "skip";
      } else {
        result.meta.source = "account-catalog";
        result.meta.accountId = meta.id;
        result.meta.starred = true;
        dirty = true;
        if (run === "now") started = true;
      }
      if (row?.ideaStatus) {
        result.meta.ideaStatus = row.ideaStatus;
        dirty = true;
      }
      if (typeof row?.rank === "number") {
        result.meta.rank = row.rank;
        dirty = true;
      }
      if (action === "enqueue") {
        enqueue(result.meta, user, recipe.jobs);
        started = true;
        dirty = true;
      }
      if (dirty) await persist(result.meta);
      if (row) {
        row.postId = result.meta.id;
        row.starred = true;
      }
      posts.push({ ...publicMeta(result.meta), existing: result.existing === true });
    } else {
      errors.push({ input: url, error: result.error });
    }
  }
  await saveCatalog(meta.id, catalog);
  return c.json({ posts, errors }, started ? 202 : 200);
});

instagramApp.put("/accounts/:id/tags", async (c) => {
  const user = c.get("user");
  const meta = await ownedAccount(c.req.param("id"), user);
  if (!meta) return c.json({ error: "Not found" }, 404);
  const body = (await c.req.json().catch(() => null)) as { tags?: unknown } | null;
  if (!Array.isArray(body?.tags)) return c.json({ error: "tags must be an array" }, 400);
  meta.tags = parseUserTags(body.tags);
  await persistAccount(meta);
  return c.json(await publicAccount(meta));
});

instagramApp.patch("/accounts/:id", async (c) => {
  const user = c.get("user");
  const meta = await ownedAccount(c.req.param("id"), user);
  if (!meta) return c.json({ error: "Not found" }, 404);
  const body = (await c.req.json().catch(() => null)) as { mine?: unknown } | null;
  if (!body || !("mine" in body)) return c.json({ error: "Nothing to update" }, 400);
  if (body.mine === true) await assignMine(meta.owner, meta.id);
  else {
    if (hasLogin(meta)) return c.json({ error: "This account is connected: disconnect it in Settings → Social accounts first" }, 409);
    // only this account: another account's flag is not this button's to clear. No project keeps it as its own either.
    if (meta.mine) await assignMine(meta.owner, null);
    await unlinkAccount(meta.owner, meta.id);
  }
  const next = (await readAccount(meta.id)) ?? meta;
  return c.json(await publicAccount(next));
});

instagramApp.patch("/accounts/:id/catalog", async (c) => {
  const user = c.get("user");
  const acc = await ownedAccount(c.req.param("id"), user);
  if (!acc) return c.json({ error: "Not found" }, 404);
  const body = (await c.req.json().catch(() => null)) as {
    shortcode?: unknown;
    ideaStatus?: unknown;
    rank?: unknown;
  } | null;
  const code = typeof body?.shortcode === "string" ? body.shortcode : "";
  const catalog = await loadCatalog(acc.id);
  const row = catalog.find((r) => r.shortcode === code);
  if (!row) return c.json({ error: "Post not listed" }, 404);
  if (body && "ideaStatus" in body) {
    const s = parseIdeaStatus(body.ideaStatus);
    if (!s) return c.json({ error: "Status must be inbox, idea, done, or skip" }, 400);
    row.ideaStatus = s;
  }
  if (body && "rank" in body) {
    if (body.rank === null || body.rank === "") delete row.rank;
    else {
      const r = parseRank(body.rank);
      if (r === undefined) return c.json({ error: "Rank must be 1–10" }, 400);
      row.rank = r;
    }
  }
  await saveCatalog(acc.id, catalog);
  if (row.postId) {
    const post = await ownedMeta(row.postId, user);
    if (post) {
      const err = await applyResearch(post, body ?? {}, user);
      if (!err) await persist(post);
    }
  }
  return c.json(row);
});

// POST /api/instagram/accounts/:id/stop → { ok }: the account's pull ends, as "Stopped"; nothing it pulled is removed
instagramApp.post("/accounts/:id/stop", async (c) => {
  const user = c.get("user");
  const meta = await ownedAccount(c.req.param("id"), user);
  if (!meta) return c.json({ error: "Not found" }, 404);
  stopAccount(meta.id);
  announceSoon(user.username, "instagram");
  return c.json({ ok: true });
});

instagramApp.delete("/accounts/:id", async (c) => {
  const meta = await ownedAccount(c.req.param("id"), c.get("user"));
  if (!meta) return c.json({ error: "Not found" }, 404);
  await rm(accountDir(meta.id), { recursive: true, force: true });
  return c.json({ ok: true });
});

instagramApp.get("/:id", async (c) => {
  const user = c.get("user");
  const meta = await ownedMeta(c.req.param("id"), user);
  if (!meta) return c.json({ error: "Not found" }, 404);
  if (!meta.accountId && (meta.creator.id || meta.creator.username)) {
    const acc = await findAccount(user, meta.creator.id, meta.creator.username);
    if (acc) meta.accountId = acc.id;
  }
  return c.json(publicMeta(meta), 200, { "Cache-Control": "no-store" });
});

function slideOf(meta: PostMeta, raw: string): Slide | null {
  if (!okSlide(raw)) return null;
  return meta.slides[Number(raw)] ?? null;
}

const SLIDE_CACHE_S = 30 * 24 * 3600;

instagramApp.get("/:id/media/:slide", async (c) => {
  const meta = await ownedMeta(c.req.param("id"), c.get("user"));
  if (!meta) return c.json({ error: "Not found" }, 404);
  const slide = slideOf(meta, c.req.param("slide"));
  if (!slide?.file) return c.json({ error: "Not ready" }, 409);
  const p = abs(meta.id, slide.file);
  if (!existsSync(p)) return c.json({ error: "Not ready" }, 409);
  return sendFile(c, p, slide.mime || (slide.kind === "video" ? "video/mp4" : "image/jpeg"), undefined, `private, max-age=${SLIDE_CACHE_S}`);
});

instagramApp.get("/:id/thumb/:slide", async (c) => {
  const meta = await ownedMeta(c.req.param("id"), c.get("user"));
  if (!meta) return c.json({ error: "Not found" }, 404);
  const slide = slideOf(meta, c.req.param("slide"));
  if (!slide) return c.json({ error: "Not found" }, 404);
  const p = slide.thumb ? abs(meta.id, slide.thumb) : "";
  if (!p || !existsSync(p)) return c.json({ error: "No thumbnail" }, 404);
  return sendFile(c, p, "image/jpeg", undefined, `private, max-age=${SLIDE_CACHE_S}`);
});

/** How many of a post's slides an AI is shown, and how big. */
const PICTURES_MAX = 10;
const PICTURE_SIDE = 768;

/**
 * A saved post's slides as small JPEGs for an AI to look at (instagram_post with pictures): an image slide's own
 * picture, a video slide's thumbnail, the first PICTURES_MAX. A slide not downloaded yet is passed over.
 */
instagramApp.get("/:id/pictures", async (c) => {
  const meta = await ownedMeta(c.req.param("id"), c.get("user"));
  if (!meta) return c.json({ error: "Not found" }, 404);
  const pictures: { slide: number; jpeg: string }[] = [];
  for (const s of meta.slides) {
    if (pictures.length >= PICTURES_MAX) break;
    const file = s.kind === "video" ? s.thumb : s.file;
    const p = file ? abs(meta.id, file) : "";
    const jpeg = p && existsSync(p) ? await smallJpeg(p, PICTURE_SIDE) : null;
    if (jpeg) pictures.push({ slide: s.index + 1, jpeg });
  }
  return c.json({ pictures });
});

instagramApp.get("/:id/transcript/:slide", async (c) => {
  const meta = await ownedMeta(c.req.param("id"), c.get("user"));
  if (!meta) return c.json({ error: "Not found" }, 404);
  const slide = slideOf(meta, c.req.param("slide"));
  if (!slide) return c.json({ error: "Not found" }, 404);
  return c.json({ words: await loadTranscript(meta.id, slide.index) });
});

const hasUnjudged = (list: Comment[]): boolean =>
  list.some((cm) => (!cm.judged && cm.text.trim() !== "") || hasUnjudged(cm.replies ?? []));

const stripLowValue = (list: Comment[]): Comment[] =>
  list
    .filter((cm) => !cm.lowValue)
    .map((cm) => ({ ...cm, replies: stripLowValue(cm.replies ?? []) }));

instagramApp.get("/:id/comments", async (c) => {
  const meta = await ownedMeta(c.req.param("id"), c.get("user"));
  if (!meta) return c.json({ error: "Not found" }, 404);
  const file = await loadComments(meta.id);
  if (!file) {
    return c.json({ status: meta.comments.status, fetchedAt: 0, comments: [] });
  }
  // comments fetched before Jev scored them get scored the first time
  // they're opened, once
  const tsKey = typesafeFor(c.get("user"));
  if (tsKey && hasUnjudged(file.comments)) {
    const tally = await annotateComments(tsKey, file.comments, { caption: meta.caption, handle: meta.creator.username }, c.req.raw.signal).catch(
      () => null,
    );
    if (tally && !hasUnjudged(file.comments)) {
      await writeFile(commentsPath(meta.id), JSON.stringify(file));
      meta.comments = { ...meta.comments, ...tally };
      await persist(meta);
    }
  }
  const all = c.req.query("all") === "1";
  return c.json({
    ...file,
    comments: all ? file.comments : stripLowValue(file.comments),
  });
});

instagramApp.post("/:id/retry", async (c) => {
  const user = c.get("user");
  const meta = await ownedMeta(c.req.param("id"), user);
  if (!meta) return c.json({ error: "Not found" }, 404);
  const gate = await ingestGate(user.username);
  if (!gate.ok) return c.json({ error: gate.error, code: gate.code }, 409);
  const body = (await c.req.json().catch(() => null)) as { force?: unknown } | null;
  const force = body?.force === true;
  if (force && meta.status === "processing") {
    return c.json({ error: "Wait for the current run to finish before redoing everything" }, 409);
  }
  reopenSkippedTranscripts(meta, user);
  const jobs = retryJobs(meta.recipe, meta.jobs);
  if (force) await resetParts(meta);
  meta.autoRetries = undefined;
  queueOrFollowUp(meta, user, jobs, { force });
  await persist(meta);
  return c.json(publicMeta(meta), 202);
});

instagramApp.post("/:id/jobs", async (c) => {
  const user = c.get("user");
  const meta = await ownedMeta(c.req.param("id"), user);
  if (!meta) return c.json({ error: "Not found" }, 404);
  const gate = await ingestGate(user.username);
  if (!gate.ok) return c.json({ error: gate.error, code: gate.code }, 409);
  const body = (await c.req.json().catch(() => null)) as {
    types?: unknown;
    recipe?: unknown;
    force?: unknown;
    ignoreDuplicate?: unknown;
  } | null;
  if (body?.force === true && meta.status === "processing") {
    return c.json({ error: "Wait for the current run to finish before redoing everything" }, 409);
  }
  const recipe = body?.recipe ? parseRecipe(body.recipe) : meta.recipe;
  const types = Array.isArray(body?.types)
    ? (body.types as JobType[])
    : recipe?.jobs ?? ["info", "stats"];
  const jobs = expandJobs(types);
  if (body?.force === true && jobs.includes("media")) await resetParts(meta);
  if (jobs.includes("transcript")) reopenSkippedTranscripts(meta, user);
  meta.recipe = recipe ?? meta.recipe;
  for (const t of jobs) {
    meta.jobs = patchJob(meta.jobs, t, { status: "pending" });
  }
  queueOrFollowUp(meta, user, jobs, {
    force: body?.force === true,
    ignoreDuplicate: body?.ignoreDuplicate === true,
  });
  await persist(meta);
  return c.json(publicMeta(meta), 202);
});

instagramApp.post("/:id/comments/refetch", async (c) => {
  const user = c.get("user");
  const meta = await ownedMeta(c.req.param("id"), user);
  if (!meta) return c.json({ error: "Not found" }, 404);
  if (!meta.shortcode && !meta.url) return c.json({ error: "Analyze the post first" }, 409);
  const gate = await ingestGate(user.username);
  if (!gate.ok) return c.json({ error: gate.error, code: gate.code }, 409);
  const body = (await c.req.json().catch(() => null)) as { more?: unknown } | null;
  queueOrFollowUp(meta, user, ["comments"], { more: body?.more === true });
  await persist(meta);
  return c.json(publicMeta(meta), 202);
});

instagramApp.post("/:id/refresh-counts", async (c) => {
  const user = c.get("user");
  const meta = await ownedMeta(c.req.param("id"), user);
  if (!meta) return c.json({ error: "Not found" }, 404);
  if (meta.status === "processing") return c.json({ error: "Already working" }, 409);
  const gate = await ingestGate(user.username);
  if (!gate.ok) {
    return c.json({ error: gate.error, code: gate.code }, 409);
  }
  try {
    const snaps = await loadSnapshots(snapshotsPath(meta.id));
    const { info } = await loadPostInfo(meta, gate.mode, user.username);
    meta.counts = { ...info.counts, fetchedAt: Date.now() };
    meta.caption = info.caption || meta.caption;
    const list = await appendSnapshot(snapshotsPath(meta.id), snapshotFromCounts(meta.counts, gate.mode));
    const prev = snaps[snaps.length - 1] ?? list[0];
    const latest = list[list.length - 1];
    await persist(meta);
    return c.json({
      ...publicMeta(meta),
      diff: prev && latest ? diffSnapshots(prev, latest) : undefined,
      snapshots: list,
    });
  } catch (e) {
    const status =
      e instanceof InstagramError && e.code === "APIFY" ? 409 : 502;
    return c.json({ error: errorMessage(e) }, status);
  }
});

instagramApp.get("/:id/snapshots", async (c) => {
  const meta = await ownedMeta(c.req.param("id"), c.get("user"));
  if (!meta) return c.json({ error: "Not found" }, 404);
  const snapshots = await loadSnapshots(snapshotsPath(meta.id));
  const first = snapshots[0];
  const prev = snapshots.length > 1 ? snapshots[snapshots.length - 2] : first;
  const last = snapshots[snapshots.length - 1];
  return c.json({
    snapshots,
    vsFirst: first && last ? diffSnapshots(first, last) : null,
    vsPrevious: prev && last ? diffSnapshots(prev, last) : null,
  });
});

instagramApp.put("/:id/tags", async (c) => {
  const user = c.get("user");
  const meta = await ownedMeta(c.req.param("id"), user);
  if (!meta) return c.json({ error: "Not found" }, 404);
  const body = (await c.req.json().catch(() => null)) as { tags?: unknown } | null;
  if (!Array.isArray(body?.tags)) return c.json({ error: "tags must be an array" }, 400);
  meta.tags = parseUserTags(body.tags);
  await writeSearchText(meta);
  await persist(meta);
  await saveEmbedding(meta);
  return c.json(publicMeta(meta));
});

instagramApp.patch("/:id/research", async (c) => {
  const user = c.get("user");
  const meta = await ownedMeta(c.req.param("id"), user);
  if (!meta) return c.json({ error: "Not found" }, 404);
  const body = (await c.req.json().catch(() => null)) as {
    ideaStatus?: unknown;
    rank?: unknown;
    stackId?: unknown;
    savedFor?: unknown;
    knowhow?: unknown;
    idea?: unknown;
  } | null;
  const err = await applyResearch(meta, body ?? {}, user);
  if (err) return c.json({ error: err }, 400);
  if (body && "idea" in body) {
    await writeSearchText(meta);
    await saveEmbedding(meta);
  }
  await persist(meta);
  return c.json(publicMeta(meta));
});

// POST /api/instagram/:id/stop → { ok }: the post's analysis ends, as "Stopped" (Retry runs it again); its files stay
instagramApp.post("/:id/stop", async (c) => {
  const user = c.get("user");
  const meta = await ownedMeta(c.req.param("id"), user);
  if (!meta) return c.json({ error: "Not found" }, 404);
  cancel(meta.id);
  // a post waiting for a computer runs in no process here (cancel had no live run to end): its record ends the same way
  if (meta.status === "processing") {
    meta.status = move(POST_STATUS_MOVES, meta.status, "error", "post");
    meta.step = undefined;
    meta.error = "Stopped";
    meta.jobs = (meta.jobs ?? []).map((j) => (j.status === "running" || j.status === "pending" ? { ...j, status: "error" as JobStatus, error: "Stopped" } : j));
    await persist(meta);
  }
  announceSoon(user.username, "instagram");
  return c.json({ ok: true });
});

instagramApp.delete("/:id", async (c) => {
  const meta = await ownedMeta(c.req.param("id"), c.get("user"));
  if (!meta) return c.json({ error: "Not found" }, 404);
  await dropPost(meta.id);
  return c.json({ ok: true });
});

async function dropPost(id: string): Promise<void> {
  cancel(id);
  findIndex.delete(id);
  await rm(postDir(id), { recursive: true, force: true });
}

/**
 * The account's Content Analyzer records in workspace `id`, being deleted (lib/workspace-delete.ts), by kind: the accounts
 * it links or keeps, the posts kept to it or of those accounts, its topics, its idea board. One kept to no workspace is in
 * every one (projectScope, inProject) and stays.
 */
export async function workspaceAnalyzer(username: string, id: string): Promise<Record<"accounts" | "posts" | "topics" | "board", { n: number; drop: () => Promise<void> }>> {
  const links = await accountProjects(username);
  const accounts = (await allAccounts()).filter((a) => a.owner === username && (links.get(a.id) ?? a.projectId) === id);
  const posts = (await allMetas()).filter((m) => m.owner === username && (m.projectId === id || accounts.some((a) => accountOwnsPost(a, m))));
  const topics = (await allStacks()).filter((s) => s.owner === username && s.projectId === id);
  const board = ideaBoardPath(username, id);
  const gone = new Set(posts.map((m) => m.id));
  return {
    accounts: { n: accounts.length, drop: async () => void (await Promise.all(accounts.map((a) => rm(accountDir(a.id), { recursive: true, force: true })))) },
    posts: { n: posts.length, drop: async () => void (await Promise.all(posts.map((m) => dropPost(m.id)))) },
    topics: {
      n: topics.length,
      drop: async () => {
        const ids = new Set(topics.map((s) => s.id));
        for (const m of await allMetas()) {
          if (!m.stackId || !ids.has(m.stackId) || gone.has(m.id)) continue;
          delete m.stackId;
          await persist(m);
        }
        for (const s of topics) await rm(stackPath(s.id), { force: true });
      },
    },
    board: { n: existsSync(board) ? 1 : 0, drop: () => rm(board, { force: true }) },
  };
}

export { okId as okInstagramId, DownloadError as InstagramDownloadError };
