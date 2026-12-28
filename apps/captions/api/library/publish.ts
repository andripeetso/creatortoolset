import { ownedProjects } from "../lib/workshop/workspace";
import { Hono } from "hono";
import { randomBytes, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { isPhoneSession, type AuthVars } from "../auth";
import { shortTitle, PUBLISH_LABEL, PUBLISH_MOVES, TRIALS, type DestinationOptions, type PendingPost, type Publication, type PublishAccount, type PublishInput, type PublishPlatform, type PublishState, type PublishView, type Trial } from "../../contracts/publish";
import { publishReel, UnconfirmedPost } from "../lib/connectors/publish";
import { freshToken } from "../lib/connectors/platforms";
import { serviceRefresh } from "../lib/connectors/signin-service";
import { publishingAccounts, readyToPublish } from "../lib/connectors/linked-page";
import { publishingPermission, type StoredAccount } from "../lib/connectors/store";
import { canMove } from "../lib/transition";
import { libraryChanged, libraryRole } from "./access";
import { itemIn, POST_LIMIT, savePosting, writablePiece } from "./collections";
import { blobs, libraryDb } from "./db";
import { libraryWorkspaceId } from "./describe";
import { NOT_HERE } from "./helpers";
import { serveBlob } from "./routes";
import { withPinnedCache } from "./storage/cache";
import { mayServe } from "./upload-gate";

/**
 * Publish a Finals video as a Reel or Short on the person's own connected accounts (Settings → Social accounts).
 * Each account is one `publications` row, run in the background; a finished one leaves its link on the version as a posting.
 */

export const publishApp = new Hono<{ Variables: AuthVars }>();
/** The file as Instagram fetches it: no account, a random address that lives only while the post is being made. */
export const publishFileApp = new Hono<{ Variables: AuthVars }>();

const db = () => libraryDb();
const files = new Map<string, { key: string; type: string }>();
publishFileApp.get("/s/:token/publish", (c) => {
  const f = files.get(c.req.param("token"));
  return f ? serveBlob(c, f.key, f.type, undefined, "private, no-store") : c.json({ error: "Not found", code: "not_found" }, 404);
});

interface Row {
  id: string;
  piece_item_id: string;
  version_id: string | null;
  title: string | null;
  label: string | null;
  caption: string | null;
  finished_at: number | null;
  account: string;
  platform: PublishPlatform;
  handle: string;
  trial: Trial | null;
  state: PublishState;
  posting: number;
  error: string | null;
  url: string | null;
  created_at: number;
}
const shown = (r: Row): Publication => ({
  id: r.id, itemId: r.piece_item_id, account: r.account, platform: r.platform, handle: r.handle, state: r.state, at: r.created_at,
  versionId: r.version_id ?? undefined, title: r.title ?? undefined, label: r.label ?? undefined,
  caption: r.caption ?? undefined, finishedAt: r.finished_at ?? undefined,
  ...(r.trial ? { trial: r.trial } : {}), ...(r.error ? (r.state === "done" ? { warning: r.error } : { error: r.error }) : {}), ...(r.url ? { url: r.url } : {}),
});

export const publishable = (a: StoredAccount): boolean => (a.platform === "instagram" || a.platform === "facebook" || a.platform === "youtube") && a.via === "login" && !!a.token && a.loginStatus !== "needs_reconnect";

export async function destinations(username: string, workspace?: string): Promise<PublishAccount[]> {
  const name = workspace && (await ownedProjects(username)).find((p) => p.id === workspace)?.name;
  return publishingAccounts(username).filter((a) => publishable(a) && (!a.projectId || a.projectId === workspace))
    .map((a): PublishAccount => ({ key: a.key, platform: a.platform as PublishPlatform, handle: a.handle, name: a.name,
      here: !!a.projectId && a.projectId === workspace, workspace: a.projectId ? name || "This workspace" : "All workspaces",
      publishingPermission: publishingPermission(a), publishingCheckFailed: a.publishingCheckFailed, messaging: a.messaging, ads: a.adReporting ?? (a.adsToken ? true : undefined) }))
    .sort((a, b) => Number(b.here) - Number(a.here));
}

async function viewOf(username: string, libraryId: string, pieceId: string): Promise<PublishView> {
  const accounts = await destinations(username, await libraryWorkspaceId(db(), libraryId));
  const scheduled = db().prepare(`SELECT id, revision, item itemId, version versionId, account, at, trial, caption
    FROM social_schedule WHERE owner=? AND started IS NULL AND cancelled IS NULL
    AND version IN (SELECT version_id FROM piece_items WHERE piece_id=?) ORDER BY at`).all(username, pieceId) as unknown as PendingPost[];
  // Keep recent history and the latest result on each destination even for pieces with many versions.
  const rows = db().prepare(`WITH history AS (
      SELECT p.*, ROW_NUMBER() OVER (ORDER BY p.created_at DESC, p.rowid DESC) AS recency,
        ROW_NUMBER() OVER (PARTITION BY p.piece_item_id, p.version_id, p.account ORDER BY p.created_at DESC, p.rowid DESC) AS attempt
      FROM publications p JOIN piece_items i ON i.id = p.piece_item_id WHERE i.piece_id = ?
        OR (p.created_by = ? AND p.version_id IN (SELECT version_id FROM piece_items WHERE piece_id=?))
    ) SELECT * FROM history WHERE recency <= 50 OR attempt = 1 OR state = 'running' ORDER BY recency`).all(pieceId, username, pieceId) as unknown as Row[];
  return { accounts, scheduled, publications: rows.map(shown) };
}

/** Moves a publication on, if it still may: false when another process settled it first. */
function settle(id: string, to: PublishState, set: { error?: string; url?: string } = {}): boolean {
  const from = (db().prepare("SELECT state FROM publications WHERE id = ?").get(id) as { state: PublishState } | undefined)?.state;
  if (!from || from === to || !canMove(PUBLISH_MOVES, from, to)) return false;
  return !!db().prepare("UPDATE publications SET state = ?, error = ?, url = ?, finished_at = ? WHERE id = ? AND state = ?").run(to, set.error ?? null, set.url ?? null, Date.now(), id, from).changes;
}

let running = 0;
/** Posts being made here now: a deploy waits for them (GET /api/health). */
export const publishesAtRisk = () => running;

function publicOrigin() {
  const raw = process.env.PUBLIC_ORIGIN?.trim();
  if (!raw || !URL.canParse(raw)) return;
  const url = new URL(raw);
  if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash) return url.href.replace(/\/$/, "");
}

/** Where Meta can fetch a stored file: its bucket's signed address, or this server's own when it has a public one. */
async function addressOf(key: string, type: string): Promise<{ url?: string; done: () => void }> {
  const at = await blobs.locate(key, 6 * 3600, { contentType: type });
  if (at.kind === "url" && at.url.startsWith("https://")) return { url: at.url, done: () => {} };
  const origin = publicOrigin();
  if (!origin) return { done: () => {} };
  const token = randomBytes(16).toString("base64url");
  files.set(token, { key, type });
  return { url: `${origin}/api/library/s/${token}/publish`, done: () => void files.delete(token) };
}

export async function originalAvailable(key: string): Promise<boolean> {
  const at = await blobs.locate(key, 60).catch(() => null);
  return !!at && !!(at.kind === "url" ? await blobs.stat(key).catch(() => null) : (await stat(at.path).catch(() => null))?.isFile());
}

/** YouTube assigns Shorts automatically from the duration and displayed aspect ratio of the original. */
export function shortProblem(probe: unknown, caption: string) {
  if (/[<>]/.test(caption)) return "Remove angle brackets from the YouTube description.";
  if (Buffer.byteLength(caption) > 5000) return "Shorten the YouTube description to 5,000 bytes or less.";
  const { width, height, rotation, duration } = JSON.parse(String(probe ?? "null")) ?? {};
  if (!width || !height || !duration) return "Wait for Media Library to read the video dimensions and duration before publishing a YouTube Short.";
  if (duration > 180 || (rotation % 180 ? height > width : width > height))
    return "YouTube Shorts must be square or vertical and no longer than three minutes.";
}

export async function deliveryProblem(key: string, trial: boolean, available = originalAvailable(key)) {
  if (!await available) return NOT_HERE;
  if (trial && !publicOrigin()) {
    const location = await blobs.locate(key, 60).catch(() => null);
    if (location?.kind !== "url" || !location.url.startsWith("https://"))
      return "Trial reels need a public https address. Connect storage with a signed link or use a server with a public address.";
  }
}

type Target = { mobile?: boolean; title: string; label: string; retry?: string; user: string; libraryId: string; pieceId: string; itemId: string; versionId: string; key: string; type: string; caption: string; trial?: Trial };

/** Recheck the exact file and connection after every wait that precedes a public post. */
export function currentPublication(o: Target, account: StoredAccount): boolean {
  if (!libraryRole(o.user, o.libraryId)) return false;
  const now = publishingAccounts(o.user).find((a) => a.key === account.key);
  if (!now || !publishable(now) || now.token !== account.token || now.instagramPublishing?.token !== account.instagramPublishing?.token ||
    now.connectedAt !== account.connectedAt || now.projectId !== account.projectId || now.handle !== account.handle) return false;
  const permission = publishingPermission(now);
  if (permission === "expired" || permission === "missing" || (account.publishingPermission === "granted" && !permission)) return false;
  return !!db().prepare(`SELECT 1 FROM piece_items i JOIN pieces p ON p.id=i.piece_id
    JOIN delivery_versions v ON v.id=i.version_id JOIN delivery_items a ON a.id=v.asset_id
    WHERE i.id=? AND i.version_id=? AND p.id=? AND p.library_id=? AND a.library_id=p.library_id AND v.source_key=?
      AND p.trashed_at IS NULL AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL`)
    .get(o.itemId, o.versionId, o.pieceId, o.libraryId, o.key);
}

const CHANGED = "The video or social account changed. Check the version and account before publishing again.";

/** Serialize the duplicate check and the whole batch across server processes. No network calls inside. */
export function writeBatch<T>(fn: () => T): T {
  const d = db();
  d.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    d.exec("COMMIT");
    return result;
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
}

async function run(id: string, o: Target, account: StoredAccount): Promise<void> {
  running++;
  let at: Awaited<ReturnType<typeof addressOf>> | undefined;
  try {
    if (account.platform === "instagram") at = await addressOf(o.key, o.type);
    let token = account.instagramPublishing?.token ?? account.token;
    if (account.platform === "youtube") {
      const fresh = await freshToken(account, account.issuer === "service" ? serviceRefresh : undefined).catch(() => null);
      if (!fresh?.token) throw new Error("Could not renew YouTube access. Sign in again in Settings → Social accounts.");
      token = fresh.token;
    }
    if (!currentPublication(o, account)) throw new Error(CHANGED);
    const { url, warning, mediaId } = await withPinnedCache(o.key, () =>
      publishReel({
        account: { ...account, token },
        caption: o.caption, label: o.label, type: o.type, trial: o.trial, url: at?.url,
        file: () => blobs.localCopy(o.key),
        posting: () => {
          const active = writeBatch(() => currentPublication(o, account) && db().prepare(
            "UPDATE publications SET posting = 1 WHERE id = ? AND state = 'running' AND posting = 0",
          ).run(id).changes);
          if (!active) throw new Error(CHANGED);
        },
      }),
    );
    try {
      writeBatch(() => {
        if (settle(id, "done", { url, error: warning })) {
          db().prepare("UPDATE publications SET media_id = ? WHERE id = ?").run(mediaId ?? null, id);
          savePosting(o.itemId, account.platform, url ?? null, o.user, "published");
        }
      });
    } catch {
      // A local bookkeeping failure cannot undo a confirmed public post.
      settle(id, "done", { url, error: [warning, "Published, but the posting could not be saved on the version."].filter(Boolean).join(" ") });
    }
  } catch (e) {
    // A Graph error may echo the temporary download address or the credentials used for this request.
    let error = e instanceof Error ? e.message : String(e);
    for (const value of [at?.url, account.token, account.instagramPublishing?.token]) {
      if (value) error = error.replaceAll(value, "[hidden]").replaceAll(encodeURIComponent(value), "[hidden]");
    }
    settle(id, e instanceof UnconfirmedPost ? "unconfirmed" : "failed", { error: error.slice(0, 500) });
  } finally {
    at?.done();
    running--;
    libraryChanged(o.libraryId);
  }
}

/** Once at startup: what the process before this one left unfinished. Never sent again by itself, it may be public already. */
export function settleStoppedPublishes(before: number): void {
  for (const r of db().prepare("SELECT * FROM publications WHERE state = 'running' AND created_at < ?").all(before) as unknown as Row[])
    settle(r.id, r.posting ? "unconfirmed" : "failed", { error: r.posting ? "The server restarted while this was being posted. Check the account before publishing it again." : "The server restarted before this was posted." });
}

// GET /api/library/:id/pieces/:pid/publish → PublishView: the accounts it can go to, and what went out
publishApp.get("/:id/pieces/:pid/publish", async (c) => {
  const user = c.get("user").username;
  const piece = await writablePiece(user, c.req.param("id"), c.req.param("pid"));
  return piece ? c.json(await viewOf(user, piece.library_id, piece.id)) : c.json({ error: "Not found", code: "not_found" }, 404);
});

// POST /api/library/:id/pieces/:pid/items/:iid/publish PublishInput → 202 PublishView, one running publication per account
publishApp.post("/:id/pieces/:pid/items/:iid/publish", async (c) => {
  const user = c.get("user").username;
  const libraryId = c.req.param("id");
  const piece = await writablePiece(user, libraryId, c.req.param("pid"));
  const item = piece ? itemIn(piece.id, c.req.param("iid")) : undefined;
  if (!piece || !item?.version_id) return c.json({ error: "Not found", code: "not_found" }, 404);
  const bad = (error: string) => c.json({ error, code: "invalid" }, 400);
  const body = (await c.req.json().catch(() => null)) as Partial<PublishInput> | null;
  if (piece.trashed_at != null || (body?.versionId !== undefined && body.versionId !== item.version_id))
    return c.json({ error: CHANGED, code: "conflict" }, 409);
  const wanted = Array.isArray(body?.accounts) ? [...new Set(body.accounts)] : [];
  if (!wanted.length) return bad("Choose at least one account");
  if (body?.destinations !== undefined && (body.trial !== undefined || body.caption !== undefined || !body.destinations ||
      wanted.some((key) => !Object.hasOwn(body.destinations!, key) || !body.destinations![key])))
    return bad("Give a post description and audience for each selected account.");
  const workspace = await libraryWorkspaceId(db(), libraryId);
  const mine = (await readyToPublish(user, wanted)).filter((a) => publishable(a) && (!a.projectId || a.projectId === workspace));
  const accounts = wanted.flatMap((k) => mine.find((a) => a.key === k) ?? []);
  if (accounts.length !== wanted.length) return bad("Account not found, or its sign-in expired. See Settings → Social accounts.");
  for (const a of accounts) {
    const permission = publishingPermission(a);
    if (permission === "missing" || permission === "expired") {
      const platform = PUBLISH_LABEL[a.platform as PublishPlatform];
      return bad(`Publishing permission for @${a.handle} on ${platform} ${permission === "expired" ? "expired" : "is missing"}. Sign in again in Settings → Social accounts and allow publishing.`);
    }
  }
  const jobs: PostJob[] = [];
  for (const account of accounts) {
    const options = body?.destinations?.[account.key] ?? { caption: body?.caption ?? item.post_description ?? "", trial: body?.trial };
    if (options.trial !== undefined && !TRIALS.includes(options.trial)) return bad("A trial reel is manual or auto");
    if (options.trial && account.platform !== "instagram") return bad("Trial reels are only for Instagram");
    if (typeof options.caption !== "string" || options.caption.length > POST_LIMIT) return bad("Use a post description of up to " + POST_LIMIT + " characters.");
    jobs.push({ account, id: "pub_" + randomUUID().replace(/-/g, ""), options: { ...options, caption: options.caption.trim() } });
  }

  const v = db().prepare("SELECT v.source_key, v.mime, v.probe, a.kind, a.title, a.library_id FROM delivery_versions v JOIN delivery_items a ON a.id = v.asset_id WHERE v.id = ? AND a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL")
    .get(item.version_id, libraryId) as { source_key: string; probe: string | null; mime: string | null; title: string; kind: string; library_id: string } | undefined;
  if (v?.kind !== "video") return bad("Only a video can be published as a Reel or Short");
  for (const job of jobs) {
    if (job.account.platform !== "youtube") continue;
    const options = job.options;
    if (options?.reviewedTitle !== undefined && options.reviewedTitle !== shortTitle(options.caption, item.label || "Video")
      && options.reviewedTitle !== shortTitle(options.caption, item.label || v.title || "Video"))
      return bad("The YouTube title changed. Review it again.");
    const issue = shortProblem(v.probe, job.options?.caption ?? "");
    if (issue) return bad(issue);
  }
  const gate = await mayServe({ id: v.library_id, versionId: item.version_id }, "original");
  if (!gate.ok) return c.json(gate.body, gate.status);
  const problem = await deliveryProblem(v.source_key, jobs.some((j) => !!j.options?.trial));
  if (problem) return c.json({ error: problem, code: "conflict" }, 409);
  const target: Target = { mobile: isPhoneSession(c, user), title: piece.label, label: item.label || v.title || "Video", user, libraryId, pieceId: piece.id, itemId: item.id, versionId: item.version_id, key: v.source_key, type: v.mime ?? "video/mp4", caption: "" };
  const conflict = startPosts(target, jobs);
  if (conflict) return c.json({ error: conflict, code: "conflict" }, 409);
  return c.json(await viewOf(user, libraryId, piece.id), 202);
});

type PostJob = { account: StoredAccount; id: string; options?: DestinationOptions };

export function retryProblem(version: string, account: string, retry?: string, previous?: string | null) {
  const last = db().prepare("SELECT id,state FROM publications WHERE version_id=? AND account=? ORDER BY created_at DESC,rowid DESC LIMIT 1")
    .get(version, account);
  if (previous !== undefined && (last?.id ?? null) !== previous) return "Another post started. Review the latest status before posting again.";
  if (last?.state === "unconfirmed" && last.id !== retry)
    return "The last post may already be live. Check the account before posting again.";
  if (retry && (last?.id !== retry || last.state !== "unconfirmed")) return "The post status changed. Check the account again.";
}

/** Reserve inside writeBatch. The caller only starts the upload after the transaction commits. */
export function reservePublication(id: string, target: Target, account: StoredAccount) {
  db().prepare(`INSERT INTO publications (id, piece_item_id, account, platform, handle, trial, state, created_by, created_at, version_id, title, label, caption, mobile)
    VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?)`).run(id, target.itemId, account.key, account.platform, account.handle,
    target.trial ?? null, target.user, Date.now(), target.versionId, target.title, target.label, target.caption, target.mobile ? 1 : null);
  return () => run(id, target, account);
}

// Check the whole batch before cancelling anything. A changed schedule invalidates a previous decision.
export function startPosts(target: Target, jobs: PostJob[], claim?: () => boolean) {
  const accounts = jobs.map((j) => j.account);
  const posts: Array<() => Promise<void>> = [];
  const conflict = writeBatch(() => {
    if (!accounts.every((a) => currentPublication(target, a))) return CHANGED;
    const cancel: string[] = [];
    for (const { account, options } of jobs) {
      if (db().prepare("SELECT 1 FROM publications WHERE (piece_item_id=? OR version_id=?) AND account=? AND state='running'").get(target.itemId, target.versionId, account.key))
        return "This version is being published there already";
      const problem = retryProblem(target.versionId, account.key, options?.retry ?? target.retry, options?.previous);
      if (problem) return problem;
      if (claim) continue;
      const pending = db().prepare("SELECT id,revision FROM social_schedule WHERE owner=? AND version=? AND account=? AND cancelled IS NULL AND started IS NULL")
        .all(target.user, target.versionId, account.key) as { id: string; revision: string }[];
      const decision = options?.pending;
      if (!pending.length && !decision) continue;
      if (!pending.length || !decision || !["replace","keep"].includes(decision.action) || !Array.isArray(decision.revisions)
        || pending.length !== decision.revisions.length || pending.some((q) => !decision.revisions.includes(q.revision)))
        return "Check the schedule for this video. Choose whether to replace the scheduled post or keep both.";
      if (decision.action === "replace") cancel.push(...pending.map((q) => q.id));
    }
    for (const id of cancel) db().prepare("UPDATE social_schedule SET cancelled=? WHERE id=?").run(Date.now(), id);
    if (claim && !claim()) return "Schedule changed";
    for (const { id, account, options } of jobs) {
      const label = account.platform === "youtube" && options?.reviewedTitle && !options.caption ? options.reviewedTitle : target.label;
      posts.push(reservePublication(id, { ...target, label, trial: options?.trial ?? target.trial, caption: options?.caption ?? target.caption }, account));
    }
  });
  if (!conflict) {
    libraryChanged(target.libraryId);
    for (const post of posts) void post();
  }
  return conflict;
}
