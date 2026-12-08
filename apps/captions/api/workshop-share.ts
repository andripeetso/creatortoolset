import { Hono, type Context } from "hono";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Selection } from "../contracts/providers";
import { completeWithFallback, type ProviderOpts } from "./ai-complete";
import type { AuthVars } from "./auth";
import { ownPostComments } from "./instagram";
import { env } from "./lib/env";
import { annotateComments } from "./lib/instagram/comment-judge";
import type { Comment } from "./lib/instagram/types";
import type { MacUsage } from "./lib/mac-claude";
import {
  SHARE_PASSWORD_MAX,
  checkShareUnlockRateLimit,
  clearShareUnlockRateLimit,
  hashSharePassword,
  isShareCookieUnlocked,
  setShareUnlockCookie,
  verifySharePassword,
} from "./lib/share-auth";
import { announce } from "./lib/sync";
import { freeBytes, pendingUploadBytes, reserveProgressive } from "./lib/uploads";
import { withUploadInitLock } from "./lib/upload-reserve";
import { buildAnswerPrompt, listComments, type AnswerMessage, type AnswersFile } from "./lib/workshop/answers";
import { inSlideOrder, storedZip, type Delivery } from "./lib/workshop/deliveries";
import { docToMarkdown } from "./lib/workshop/doc";
import { postingsOf } from "./lib/workshop/posted";
import { setSessionStatus, type Chat, type Document, type PastedRef, type Project, type SessionMeta, type ShareProgressState } from "./lib/workshop/types";
import { LIMITS } from "./lib/workshop/validate";
import { ensureLibrary } from "./library/access";
import { addToFinals, linkFinalsPiece } from "./library/finals";
import { kindOf } from "./library/routes";
import { probe as probeMedia } from "./library/media/probe";
import { keyFor } from "./my-keys";
import { notifyWorkshopOwner, sendFile } from "./review";
import { bumpUsage, findUser, mayUse, type SessionUser } from "./users";

export type WorkshopShareScope = "view_only" | "deliver";

/** token → the pieces it opens. Anyone with the link reads them live (no account) until it's stopped or expires. */
export interface WorkshopShare {
  owner: string;
  sessionId: string;
  /** The whole session: every piece, new ones too. */
  all?: boolean;
  docIds: string[];
  title: string;
  createdAt: number;
  /** Optional scrypt salt:hash password protecting this share link. */
  passwordHash?: string;
  /** Optional ISO timestamp or epoch ms after which the link returns 410 link_expired. */
  expiresAt?: string | number;
  /** Optional link permission scope ("view_only" blocks progress & delivery uploads; default "deliver"). */
  scope?: WorkshopShareScope;
  /** The freelancer's own mark. */
  progress?: { state: ShareProgressState; by?: string; at: number };
  /** Finals the freelancer uploaded through the link: sessions/<id>/deliveries/<did>/<name>. */
  deliveries?: Delivery[];
  /** The Finals piece the share's files went into (a library piece linked to the session), and the delivery ids already sent. */
  finals?: { pieceId?: string; sent: string[]; at: number; error?: string };
}

export const SHARES_FILE = path.join(env.dataDir, "workshop", "shares.json");

export async function readShares(): Promise<Record<string, WorkshopShare>> {
  try {
    return JSON.parse(await readFile(SHARES_FILE, "utf-8")) as Record<string, WorkshopShare>;
  } catch {
    return {};
  }
}

/** Hashes a Workshop share password asynchronously with scrypt and a 16-byte random salt. */
export function hashWorkshopSharePassword(password: string): Promise<string> {
  return hashSharePassword(password);
}

/** Constant-time async verification of a Workshop share password against its stored hash (including legacy `scrypt:<salt>:<hex>`). */
export function verifyWorkshopSharePassword(password: string, stored: string): Promise<boolean> {
  const normalized = stored.startsWith("scrypt:") ? stored.slice("scrypt:".length) : stored;
  return verifySharePassword(password, normalized);
}

const isExpiredAt = (expiresAt: string | number | undefined): boolean => {
  if (expiresAt === undefined || expiresAt === null) return false;
  const ms = typeof expiresAt === "number" ? expiresAt : Date.parse(expiresAt);
  return Number.isFinite(ms) && ms <= Date.now();
};

const unlockCookieName = (token: string) => `ct_ws_share_${token.replace(/[^a-zA-Z0-9]/g, "").slice(0, 16)}`;
const unlockScopeKey = (token: string) => `workshop-share:${token}`;
const unlockCookiePath = (token: string) => `/api/workshop-share/${token}`;

async function checkWorkshopShareAccess(
  c: Context,
  token: string,
  share: WorkshopShare,
  action: "view" | "write",
): Promise<Response | null> {
  if (isExpiredAt(share.expiresAt)) {
    return c.json({ error: "This share link has expired", code: "link_expired" }, 410);
  }
  if (share.passwordHash) {
    if (!isShareCookieUnlocked(c, unlockCookieName(token), unlockScopeKey(token), share.passwordHash)) {
      const supplied = c.req.header("x-share-password");
      if (!supplied) {
        return c.json({ error: "Password required", code: "password_required", passwordRequired: true }, 401);
      }
      const rl = checkShareUnlockRateLimit(c, "workshop", token);
      if (!rl.ok) {
        c.header("Retry-After", String(rl.retryAfterS));
        return c.json({ error: "Too many wrong passwords. Try again later.", code: "rate_limited" }, 429);
      }
      if (!(await verifyWorkshopSharePassword(supplied, share.passwordHash))) {
        return c.json({ error: "Invalid password", code: "invalid_password", passwordRequired: true }, 401);
      }
      clearShareUnlockRateLimit(c, "workshop", token);
    }
  }
  if (action === "write" && share.scope === "view_only") {
    return c.json({ error: "This share link is view-only", code: "scope_forbidden" }, 403);
  }
  return null;
}

export interface WorkshopShareDeps {
  chained: <T>(id: string, fn: () => Promise<T>) => Promise<T>;
  sessionDir: (id: string) => string;
  readJson: <T>(file: string) => Promise<T | null>;
  writeJsonAtomic: (file: string, data: unknown) => Promise<void>;
  readSession: (id: string) => Promise<SessionMeta | null>;
  ownedSession: (id: string, user: SessionUser) => Promise<SessionMeta | null>;
  updateSession: (
    id: string,
    fn: (meta: SessionMeta) => void | Promise<void>,
    opts?: { touch?: boolean },
  ) => Promise<SessionMeta | null>;
  listDocs: (sessionId: string) => Promise<Document[]>;
  finalsKind: (sessionId: string, docId?: string) => Promise<import("../contracts/library").PieceKind | null>;
  readChat: (sessionId: string) => Promise<Chat>;
  readPasted: (sessionId: string, refs: PastedRef[] | undefined) => Promise<Array<PastedRef & { text: string }>>;
  readNotes: (id: string) => Promise<string>;
  readProject: (id: string, user: SessionUser) => Promise<Project | null>;
  projectAccount: (project: Project | null | undefined) => string | null | undefined;
  sharePieces: (sessionId: string, ids: string[]) => Promise<Array<{ updatedAt: number; [k: string]: unknown }>>;
  aiOn: (user: SessionUser) => boolean;
  workshopAi: (user: SessionUser, own?: Selection) => ProviderOpts;
  sumUsage: (a: MacUsage | undefined, b: MacUsage) => MacUsage;
  errorMessage: (e: unknown) => string;
}

const DELIVERY_MAX = 2 * 1024 ** 3;
// a share link is open to anyone who has it: its files are capped in count and total bytes
const DELIVERIES_MAX_FILES = 100;
const DELIVERIES_MAX_BYTES = 20 * 1024 ** 3;
const cleanName = (s: string) => s.replace(/[/\\\u0000-\u001f]/g, "").trim().slice(0, 120) || "file";

/** The posts the saved comments were read from: `shortcodes`, or the one `shortcode` of a file saved before several posts. */
const readFrom = (file: AnswersFile): string[] => file.shortcodes ?? (file.shortcode ? [file.shortcode] : []);

const answersBody = (meta: SessionMeta, file: AnswersFile, handle?: string) => ({
  sessionId: meta.id,
  // the first post (the share page's Open post link); `posts` is every post whose comments are listed
  post: postingsOf(meta)[0] ?? null,
  posts: postingsOf(meta),
  fetchedAt: file.fetchedAt ?? null,
  comments: listComments(file.comments, handle),
  thread: file.thread,
});

/** Public, no login (boot.ts PUBLIC_WORKSHOP): the shared pieces as they stand now, text and the picked slide layouts. */
export function createWorkshopShareApp(deps: WorkshopShareDeps): Hono<{ Variables: AuthVars }> {
  const {
    chained,
    sessionDir,
    readJson,
    writeJsonAtomic,
    readSession,
    ownedSession,
    updateSession,
    listDocs,
    finalsKind,
    readChat,
    readPasted,
    readNotes,
    readProject,
    projectAccount,
    sharePieces,
    aiOn,
    workshopAi,
    sumUsage,
    errorMessage,
  } = deps;

  const app = new Hono<{ Variables: AuthVars }>();
  const deliveryDir = (sessionId: string, did: string) => path.join(sessionDir(sessionId), "deliveries", did);
  const answersPath = (id: string) => path.join(sessionDir(id), "answers.json");
  const readAnswers = async (id: string): Promise<AnswersFile> => (await readJson<AnswersFile>(answersPath(id))) ?? { comments: [], thread: [] };

  /** Unlocks a password-protected Workshop share link and sets an HttpOnly unlock cookie. */
  app.post("/:token/unlock", async (c) => {
    const token = c.req.param("token");
    const share = (await readShares())[token];
    const meta = share ? await readSession(share.sessionId) : null;
    if (!share || !meta) return c.json({ error: "Not found" }, 404);
    if (isExpiredAt(share.expiresAt)) return c.json({ error: "This share link has expired", code: "link_expired" }, 410);
    if (share.passwordHash) {
      const body = (await c.req.json().catch(() => null)) as { password?: unknown } | null;
      const password = typeof body?.password === "string" ? body.password : (c.req.header("x-share-password") ?? "");
      if (!password) return c.json({ error: "Password required", code: "password_required", passwordRequired: true }, 401);
      const rl = checkShareUnlockRateLimit(c, "workshop", token);
      if (!rl.ok) {
        c.header("Retry-After", String(rl.retryAfterS));
        return c.json({ error: "Too many wrong passwords. Try again later.", code: "rate_limited" }, 429);
      }
      if (!(await verifyWorkshopSharePassword(password, share.passwordHash))) {
        return c.json({ error: "Invalid password", code: "invalid_password", passwordRequired: true }, 401);
      }
      clearShareUnlockRateLimit(c, "workshop", token);
      setShareUnlockCookie(c, unlockCookieName(token), unlockScopeKey(token), share.passwordHash, unlockCookiePath(token));
    }
    return c.json({
      ok: true,
      unlocked: true,
      scope: share.scope ?? "deliver",
      ...(share.expiresAt !== undefined ? { expiresAt: share.expiresAt } : {}),
    });
  });

  /** Authenticated owner/teammate updates enterprise share controls (password, expiresAt, scope). */
  app.patch("/:token", async (c) => {
    const token = c.req.param("token");
    const user = c.get("user");
    const existing = (await readShares())[token];
    const meta = existing && user ? await ownedSession(existing.sessionId, user) : null;
    if (!existing || !meta) return c.json({ error: "Not found" }, 404);
    const body = (await c.req.json().catch(() => null)) as { password?: unknown; expiresAt?: unknown; scope?: unknown } | null;
    if (!body || typeof body !== "object") return c.json({ error: "Invalid body" }, 400);
    if (body.scope !== undefined && body.scope !== null && body.scope !== "view_only" && body.scope !== "deliver") {
      return c.json({ error: "scope must be 'view_only' or 'deliver'" }, 400);
    }
    if (typeof body.password === "string" && body.password.length > SHARE_PASSWORD_MAX) {
      return c.json({ error: `Password must be at most ${SHARE_PASSWORD_MAX} characters` }, 400);
    }
    let nextExpiresAt: string | undefined | null = undefined;
    if (body.expiresAt === null || body.expiresAt === "") {
      nextExpiresAt = null;
    } else if (typeof body.expiresAt === "string" || typeof body.expiresAt === "number") {
      const ms = typeof body.expiresAt === "number" ? body.expiresAt : Date.parse(body.expiresAt);
      if (!Number.isFinite(ms)) return c.json({ error: "Invalid expiresAt timestamp" }, 400);
      nextExpiresAt = new Date(ms).toISOString();
    }
    const nextPasswordHash =
      typeof body.password === "string" && body.password !== "" ? await hashWorkshopSharePassword(body.password) : undefined;
    const updated = await chained("shares", async () => {
      const shares = await readShares();
      const live = shares[token];
      if (!live) return null;
      if (body.password === null || body.password === "") {
        delete live.passwordHash;
      } else if (nextPasswordHash) {
        live.passwordHash = nextPasswordHash;
      }
      if (nextExpiresAt === null) delete live.expiresAt;
      else if (nextExpiresAt !== undefined) live.expiresAt = nextExpiresAt;
      if (body.scope === null) delete live.scope;
      else if (body.scope === "view_only" || body.scope === "deliver") live.scope = body.scope;
      await writeJsonAtomic(SHARES_FILE, shares);
      return live;
    });
    if (!updated) return c.json({ error: "Not found" }, 404);
    return c.json({
      token,
      hasPassword: !!updated.passwordHash,
      expiresAt: updated.expiresAt ?? null,
      scope: updated.scope ?? "deliver",
    });
  });

  app.get("/:token", async (c) => {
    const token = c.req.param("token");
    const share = (await readShares())[token];
    const meta = share ? await readSession(share.sessionId) : null;
    if (!share || !meta) return c.json({ error: "Not found" }, 404);
    const denied = await checkWorkshopShareAccess(c, token, share, "view");
    if (denied) return denied;
    const ids = share.all ? (await listDocs(meta.id)).filter((d) => d.kind !== "notes" && d.blocks.some((b) => b.text.trim())).map((d) => d.id) : share.docIds;
    const pieces = await sharePieces(meta.id, ids);
    return c.json(
      {
        title: share.all ? meta.title || share.title : share.title,
        status: meta.status ?? "draft",
        createdAt: meta.createdAt,
        updatedAt: Math.max(meta.updatedAt, ...pieces.map((p) => p.updatedAt)),
        progress: share.progress,
        deliveries: inSlideOrder(share.deliveries ?? []),
        pieces,
        scope: share.scope ?? "deliver",
        hasPassword: !!share.passwordHash,
        ...(share.expiresAt !== undefined ? { expiresAt: share.expiresAt } : {}),
      },
      200,
      { "Cache-Control": "no-store" },
    );
  });

  /* ---- answering the post's comments on the share link, signed in with access to the session (lib/workshop/answers.ts) ---- */

  /** The share's session when the signed-in visitor can open it (not on the public allowlist in boot.ts, so there is a user). */
  async function answerSession(c: Context<{ Variables: AuthVars }>): Promise<{ meta: SessionMeta; user: SessionUser } | null> {
    const share = (await readShares())[c.req.param("token") ?? ""];
    const user = c.get("user");
    const meta = share && user ? await ownedSession(share.sessionId, user) : null;
    return meta && user ? { meta, user } : null;
  }

  /**
   * The comments on every post the session became, as last read (one session can be several posts). Nothing is fetched or scraped until the author asks: `fresh` (Refresh) reads them, keeps judgments already made and judges the new ones; before that the
   * list is empty. Without `fresh`, ownPostComments only reads files (the author's handle, the author's earlier replies). The posts are read one after another and their comments listed together.
   */
  async function loadPostComments(meta: SessionMeta, user: SessionUser, fresh: boolean) {
    const project = meta.projectId ? await readProject(meta.projectId, user) : null;
    const shortcodes = postingsOf(meta).map((p) => p.shortcode);
    const reads: Awaited<ReturnType<typeof ownPostComments>>[] = [];
    for (const shortcode of shortcodes) reads.push(await ownPostComments(user, shortcode, fresh, projectAccount(project)));
    const got = {
      handle: reads.find((r) => r.handle)?.handle,
      comments: reads.flatMap((r) => r.comments),
      replies: reads.flatMap((r) => r.replies),
    };
    return chained(`answers:${meta.id}`, async () => {
      const file = await readAnswers(meta.id);
      if (fresh) {
        const judged = new Map<string, Comment["judged"]>();
        const walk = (list: Comment[]) => list.forEach((x) => (x.judged && judged.set(x.id, x.judged), walk(x.replies ?? [])));
        walk(file.comments);
        const carry = (list: Comment[]) => list.forEach((x) => (judged.has(x.id) && !x.judged && (x.judged = judged.get(x.id)), carry(x.replies ?? [])));
        carry(got.comments);
        // each post's comments are judged with that post's own caption
        for (const r of reads) if (r.comments.length) await annotateComments(keyFor(user, "TYPESAFE_API_KEY").key, r.comments, { caption: r.caption, handle: r.handle }).catch(() => null);
        file.comments = got.comments;
        file.fetchedAt = Date.now();
        file.shortcodes = shortcodes;
        delete file.shortcode; // the one-post field of files saved before several posts
        await mkdir(sessionDir(meta.id), { recursive: true });
        await writeJsonAtomic(answersPath(meta.id), file);
      } else if (readFrom(file).join() !== shortcodes.join()) {
        // never read, or read from posts this session isn't linked to any more
        file.comments = [];
        delete file.fetchedAt;
      }
      return { ...got, file };
    });
  }

  app.get("/:token/answers", async (c) => {
    const got = await answerSession(c);
    if (!got) return c.json({ error: "Not found" }, 404);
    const { handle, file } = await loadPostComments(got.meta, got.user, false);
    return c.json(answersBody(got.meta, file, handle), 200, { "Cache-Control": "no-store" });
  });

  app.post("/:token/answers/refresh", async (c) => {
    const got = await answerSession(c);
    if (!got) return c.json({ error: "Not found" }, 404);
    const { handle, file } = await loadPostComments(got.meta, got.user, true);
    return c.json(answersBody(got.meta, file, handle));
  });

  /** Ask, or Reply on one comment: answers from the post, the session's chat and the comments; edits nothing. */
  app.post("/:token/answers/ask", async (c) => {
    const got = await answerSession(c);
    if (!got) return c.json({ error: "Not found" }, 404);
    const { meta, user } = got;
    const body = (await c.req.json().catch(() => null)) as { question?: unknown; commentId?: unknown } | null;
    const question = typeof body?.question === "string" ? body.question.trim().slice(0, LIMITS.turnText) : "";
    const commentId = typeof body?.commentId === "string" ? body.commentId : undefined;
    if (!question && !commentId) return c.json({ error: "Ask something" }, 400);
    if (!aiOn(user)) return c.json({ error: "Needs an AI provider" }, 503);
    const { handle, replies, file } = await loadPostComments(meta, user, false);
    const all = file.comments.flatMap((x) => [x, ...(x.replies ?? [])]);
    const comment = commentId ? all.find((x) => x.id === commentId) : undefined;
    if (commentId && !comment) return c.json({ error: "Comment not found: refresh the comments" }, 404);
    const docs = await listDocs(meta.id);
    const notesDoc = docs.find((d) => d.kind === "notes");
    const chat = [];
    for (const m of (await readChat(meta.id)).messages) {
      if (m.status === "error" || m.status === "thinking") continue;
      const pasted = m.role === "user" ? await readPasted(meta.id, m.pasted) : [];
      const text = [m.text, ...pasted.map((p) => `[pasted: ${p.name}]\n${p.text}`)].filter((t) => t.trim()).join("\n\n");
      if (text) chat.push({ role: m.role, text });
    }
    const { system, user: prompt } = buildAnswerPrompt({
      pieces: docs.filter((d) => d.kind !== "notes" && d.blocks.some((b) => b.text.trim())).map((d) => `## ${d.title} (${d.kind})\n\n${docToMarkdown(d)}`),
      notes: notesDoc ? docToMarkdown(notesDoc) : await readNotes(meta.id),
      chat,
      comments: file.comments,
      handle,
      replies,
      thread: file.thread.slice(-30),
      question,
      comment,
    });
    try {
      let usage: MacUsage | undefined;
      const answer = await completeWithFallback(system, prompt, undefined, (t) => {
        if (!t.trim()) throw new Error("The reply was empty");
        return t.trim();
      }, { ...workshopAi(user, meta.ai), onUsage: (u) => (usage = sumUsage(usage, u)) });
      bumpUsage(user.username, { aiRuns: 1 });
      const now = Date.now();
      const ask: AnswerMessage = { id: randomUUID(), role: "user", text: question, at: now, ...(commentId ? { commentId } : {}) };
      const reply: AnswerMessage = { id: randomUUID(), role: "assistant", text: answer, at: now + 1, ...(commentId ? { commentId } : {}), ...(usage ? { usage: { tokens: usage.tokens, costUsd: usage.costUsd } } : {}) };
      await chained(`answers:${meta.id}`, async () => {
        const f = await readAnswers(meta.id);
        f.thread.push(ask, reply);
        await writeJsonAtomic(answersPath(meta.id), f);
      });
      return c.json({ ask, reply });
    } catch (e) {
      return c.json({ error: errorMessage(e) }, 502);
    }
  });

  /** The freelancer marks the work: "producing" (the session goes In Production) or "done". */
  app.post("/:token/progress", async (c) => {
    const token = c.req.param("token");
    const initial = (await readShares())[token];
    const meta = initial ? await readSession(initial.sessionId) : null;
    if (!initial || !meta) return c.json({ error: "Not found" }, 404);
    const denied = await checkWorkshopShareAccess(c, token, initial, "write");
    if (denied) return denied;
    const body = (await c.req.json().catch(() => null)) as { state?: unknown; by?: unknown } | null;
    const state = body?.state === "producing" || body?.state === "done" ? body.state : null;
    if (!state) return c.json({ error: "producing or done?" }, 400);
    const by = typeof body?.by === "string" ? body.by.trim().slice(0, 60) : "";
    const share = await chained("shares", async () => {
      const shares = await readShares();
      const live = shares[token];
      if (!live || live.sessionId !== meta.id) return null;
      live.progress = { state, ...(by ? { by } : {}), at: Date.now() };
      await writeJsonAtomic(SHARES_FILE, shares);
      return live;
    });
    if (!share) return c.json({ error: "Not found" }, 404);
    // the editor making it = Editing; "It's done" = Ready to post; published or shelved stay
    await updateSession(meta.id, (m) => {
      if (!["published", "shelved"].includes(m.status ?? "draft")) setSessionStatus(m, state === "done" ? "toPost" : "editing", "freelancer progress");
    });
    await notifyWorkshopOwner(share.owner, { kind: state === "done" ? "delivered" : "producing", by: by || "A freelancer", name: meta.title || share.title, href: `/workshop/sessions/${meta.id}`, ref: meta.id, workspace: meta.projectId });
    announce(share.owner, "workshop", null, undefined, meta.projectId);
    if (state === "done") sendDeliveriesToFinals(token);
    return c.json({ progress: share.progress });
  });

  /** A final the freelancer uploads, streamed to disk (2 GB each; the raw file as the body, ?name=&by=&note=). */
  app.post("/:token/deliveries", async (c) => {
    const token = c.req.param("token");
    const share = (await readShares())[token];
    const meta = share ? await readSession(share.sessionId) : null;
    if (!share || !meta || !c.req.raw.body) return c.json({ error: "Not found" }, 404);
    const denied = await checkWorkshopShareAccess(c, token, share, "write");
    if (denied) return denied;
    const rawLength = c.req.header("content-length");
    if (rawLength === undefined || rawLength.trim() === "" || rawLength.trim() === "0") {
      return c.json({ error: "Send the file as the request body" }, 411);
    }
    const length = Number(rawLength);
    if (!Number.isSafeInteger(length) || length < 0) return c.json({ error: "Invalid Content-Length" }, 400);
    if (length > DELIVERY_MAX) return c.json({ error: "A file can be up to 2 GB" }, 413);
    const reserved = await withUploadInitLock(env.dataDir, async () => {
      const roots = [
        path.join(env.dataDir, "clips"),
        path.join(env.dataDir, "review", "uploads"),
        path.join(env.dataDir, "assistant", "files"),
      ];
      const [free, ...pendingByRoot] = await Promise.all([freeBytes(env.dataDir), ...roots.map((root) => pendingUploadBytes(root))]);
      const pending = pendingByRoot.reduce((sum, n) => sum + n, 0);
      return chained("shares", async () => {
        const current = (await readShares())[token];
        if (!current) return { status: 404 as const, body: { error: "Not found" } };
        const held = current.deliveries ?? [];
        const guard = reserveProgressive({
          diskKey: env.dataDir,
          bytes: length,
          freeBytes: Math.max(0, free - pending),
          quota: {
            key: `workshop-share:${token}`,
            currentCount: held.length,
            maxCount: DELIVERIES_MAX_FILES,
            currentBytes: held.reduce((n, d) => n + d.size, 0),
            maxBytes: DELIVERIES_MAX_BYTES,
          },
        });
        if (!guard.ok) {
          if (guard.reason === "max_files") return { status: 413 as const, body: { error: `A share takes up to ${DELIVERIES_MAX_FILES} files` } };
          if (guard.reason === "max_bytes") return { status: 413 as const, body: { error: `This share is full (${DELIVERIES_MAX_BYTES / 1024 ** 3} GB)` } };
          return { status: 507 as const, body: { error: "Not enough free disk space for this file", code: "disk_reserve" } };
        }
        return { ok: true as const, release: guard.release, onChunk: guard.onChunk };
      });
    });
    if (!("ok" in reserved) || !reserved.release) return c.json("body" in reserved ? reserved.body : { error: "Upload reservation failed" }, "status" in reserved ? reserved.status : 500);
    const { release, onChunk } = reserved;
    const id = randomUUID();
    const name = cleanName(c.req.query("name") ?? "file");
    const dir = deliveryDir(meta.id, id);
    let live: WorkshopShare | null = null;
    let item!: Delivery;
    try {
      await mkdir(dir, { recursive: true });
      let size = 0;
      let overDeclared = false;
      const count = new Transform({
        transform(chunk: Buffer, _enc, done) {
          size += chunk.length;
          if (size > length || size > DELIVERY_MAX) {
            overDeclared = true;
            done(new Error(size > DELIVERY_MAX ? "A file can be up to 2 GB" : "Upload exceeds declared Content-Length"));
            return;
          }
          onChunk(chunk.length);
          done(null, chunk);
        },
      });
      try {
        await pipeline(Readable.fromWeb(c.req.raw.body as never), count, createWriteStream(path.join(dir, name)));
      } catch (e) {
        await rm(dir, { recursive: true, force: true });
        return c.json({ error: errorMessage(e), ...(overDeclared ? { code: "too_large" } : {}) }, overDeclared ? 413 : 400);
      }
      if (size !== length) {
        await rm(dir, { recursive: true, force: true });
        return c.json({ error: "Body shorter than Content-Length", code: "invalid" }, 400);
      }
      const by = (c.req.query("by") ?? "").trim().slice(0, 60);
      const note = (c.req.query("note") ?? "").trim().slice(0, 500);
      item = { id, name, size, type: c.req.header("content-type") ?? "application/octet-stream", ...(by ? { by } : {}), ...(note ? { note } : {}), at: Date.now() };
      live = await chained("shares", async () => {
        const shares = await readShares();
        const current = shares[token];
        if (!current) return null;
        current.deliveries = [...(current.deliveries ?? []), item];
        await writeJsonAtomic(SHARES_FILE, shares);
        release();
        return current;
      });
      if (!live) {
        await rm(dir, { recursive: true, force: true });
        return c.json({ error: "Not found" }, 404);
      }
    } finally {
      release();
    }
    await notifyWorkshopOwner(share.owner, { kind: "delivered", by: item.by || "A freelancer", name: meta.title || share.title, text: name, href: `/workshop/sessions/${meta.id}`, ref: meta.id, workspace: meta.projectId });
    announce(share.owner, "workshop", null, undefined, meta.projectId);
    if (live.progress?.state === "done") sendDeliveriesToFinals(token);
    return c.json(item);
  });

  /* ---- Deliveries into Finals (as Send to Finals does, the library's piece): once the freelancer says it is done, the files go
   *  into one Finals piece of the owner's library and that piece is linked to the session. Later files join it (found by its
   *  title). Available to workspace owners and members with Media Library access (addToFinals enforces addRole). ---- */
  const finalsSends = new Map<string, Promise<void>>();
  function sendDeliveriesToFinals(token: string): void {
    const run = (finalsSends.get(token) ?? Promise.resolve())
      .then(() => finalsOfShare(token))
      .catch((e) => console.error("[workshop] finals", errorMessage(e)))
      .finally(() => {
        if (finalsSends.get(token) === run) finalsSends.delete(token);
      });
    finalsSends.set(token, run);
  }

  async function finalsOfShare(token: string): Promise<void> {
    const share = (await readShares())[token];
    if (!share || share.progress?.state !== "done" || !share.deliveries?.length) return;
    const ownerUser = findUser(share.owner);
    if (!ownerUser || !mayUse(ownerUser, "media")) return;
    const meta = await readSession(share.sessionId);
    if (!meta) return;
    const sent = [...(share.finals?.sent ?? [])];
    let pieceId = share.finals?.pieceId;
    let error: string | undefined;
    try {
      for (const d of inSlideOrder(share.deliveries)) {
        if (sent.includes(d.id)) continue;
        const file = path.join(deliveryDir(meta.id, d.id), d.name);
        const { width, height } = await probeMedia(file);
        const out = await addToFinals(
          // the Finals of the session's own workspace ("": the account's first library, for a session from before workspaces)
          { owner: share.owner, libraryId: (await ensureLibrary(share.owner, meta.projectId ?? "")) ?? "", label: meta.title || share.title, item: d.name, kind: "export", isImage: kindOf(d.name) === "image", width, height },
          { file, filename: d.name, session: meta.id },
        );
        // on its way to a computer that is offline: it goes into Finals, linked to this project, once it is there
        if (!out.ok && out.code === "waiting") {
          sent.push(d.id);
          continue;
        }
        if (!out.ok) throw new Error(out.error);
        pieceId = out.pieceId;
        sent.push(d.id);
      }
      if (pieceId) await linkFinalsPiece(pieceId, meta.id, undefined, share.owner, await finalsKind(meta.id));
    } catch (e) {
      error = errorMessage(e);
    }
    await chained("shares", async () => {
      const shares = await readShares();
      if (!shares[token]) return;
      shares[token].finals = { pieceId, sent, at: Date.now(), ...(error ? { error } : {}) };
      await writeJsonAtomic(SHARES_FILE, shares);
    });
  }

  /** Every delivered file as one ZIP, in slide order: "Save all to phone" (the iPhone app puts each in Photos). */
  app.get("/:token/deliveries.zip", async (c) => {
    const token = c.req.param("token");
    const share = (await readShares())[token];
    const meta = share ? await readSession(share.sessionId) : null;
    if (!share || !meta || !share.deliveries?.length) return c.json({ error: "Not found" }, 404);
    const denied = await checkWorkshopShareAccess(c, token, share, "view");
    if (denied) return denied;
    try {
      const zip = await storedZip(inSlideOrder(share.deliveries).map((d) => ({ path: path.join(deliveryDir(meta.id, d.id), d.name), name: d.name })));
      const name = `${(meta.title || share.title).replace(/[^\w.-]+/g, "_").slice(0, 80) || "finals"}.zip`;
      return new Response(Readable.toWeb(zip.body) as never, {
        headers: { "Content-Type": "application/zip", "Content-Length": String(zip.size), "Content-Disposition": `attachment; filename="${name}"` },
      });
    } catch (e) {
      return c.json({ error: errorMessage(e) }, 500);
    }
  });

  /** A delivered file, for the freelancer and the owner (both have the link): played in the page, `?download=1` saves it. */
  app.get("/:token/deliveries/:did", async (c) => {
    const token = c.req.param("token");
    const share = (await readShares())[token];
    const item = share?.deliveries?.find((d) => d.id === c.req.param("did"));
    if (!share || !item) return c.json({ error: "Not found" }, 404);
    const denied = await checkWorkshopShareAccess(c, token, share, "view");
    if (denied) return denied;
    const file = path.join(deliveryDir(share.sessionId, item.id), item.name);
    const info = await stat(file).catch(() => null);
    if (!info) return c.json({ error: "Not found" }, 404);
    return sendFile(c, file, item.type, c.req.query("download") ? item.name : undefined);
  });

  return app;
}
