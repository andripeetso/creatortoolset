import { storedOriginal } from "./availability";
import { Hono, type Context } from "hono";
import { createHash, randomBytes } from "node:crypto";
import type { AuthVars } from "../auth";
import {
  SHARE_PASSWORD_MAX,
  checkShareUnlockRateLimit,
  clearShareUnlockRateLimit,
  hashSharePassword,
  isShareCookieUnlocked,
  setShareUnlockCookie,
  verifySharePassword,
} from "../lib/share-auth";
import type { AssetCard, ShareCreated, ShareFile, ShareInput, ShareRow, SharedItem, SharedView } from "../../contracts/library";
import { libraryChanged, libraryRole } from "./access";
import { blobs, fileBlur, isBlurred, libraryDb, linkOriginal } from "./db";
import { downloadName } from "./helpers";
import { enqueueJob } from "./jobs";
import { savedQuery } from "./collections";
import { mediaFile, serveBlob, serveGate, viewerOf, visibleCards } from "./routes";
import { buildAssetQuery, CARD, MAX_LIMIT, pageOf, toCard, type CardRow } from "./query";
import { assetRef, canSee } from "./sources";

/**
 * Share links (tasks/media-library-plan.md, section 9). A link is a random token shown once; the database keeps only its
 * sha256. A link shows one asset, one version or a collection, and nothing else in the library. Scopes: view (the
 * player) and download (plus the original). Expiry and an optional password (scrypt); the password unlock is a cookie
 * scoped to the link's path. A link to comment is still Review's own share link (api/review.ts).
 *
 * `shareApp` is for members (mounted at /api/library); `publicShareApp` needs no account and is listed in
 * api/boot.ts's public paths next to the Review share links.
 */

export const shareApp = new Hono<{ Variables: AuthVars }>();
export const publicShareApp = new Hono<{ Variables: AuthVars }>();
type Ctx = Context<{ Variables: AuthVars }>;

const DAY = 86_400_000;
const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;
const db = () => libraryDb();
const notFound = (c: Context) => c.json({ error: "Not found", code: "not_found" }, 404);
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

interface ShareDb {
  token_hash: string;
  library_id: string;
  target_kind: "asset" | "version" | "collection" | "piece";
  target_id: string;
  scope: "view" | "download" | "comment";
  password_hash: string | null;
  created_by: string;
  expires_at: number;
  views: number;
}

/** The target is still there for the library: an asset not in the trash, a version of one, a piece, a collection. */
function targetExists(libraryId: string, kind: string, id: string): boolean {
  const sql =
    kind === "asset"
      ? "SELECT 1 FROM delivery_items WHERE id = ? AND library_id = ? AND trashed_at IS NULL AND left_hidden_at IS NULL"
      : kind === "version"
        ? "SELECT 1 FROM delivery_versions v JOIN delivery_items a ON a.id = v.asset_id WHERE v.id = ? AND a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL"
        : kind === "piece"
          ? "SELECT 1 FROM pieces WHERE id = ? AND library_id = ? AND trashed_at IS NULL"
          : "SELECT 1 FROM collections WHERE id = ? AND library_id = ?";
  return !!db().prepare(sql).get(id, libraryId);
}

/** The live share behind a link: not expired, not revoked (its row is gone), and its target still in the library. */
function liveShare(token: string): ShareDb | null {
  if (!TOKEN_RE.test(token)) return null;
  const s = db().prepare("SELECT * FROM shares WHERE token_hash = ?").get(sha256(token)) as ShareDb | undefined;
  if (!s || s.expires_at <= Date.now() || !targetExists(s.library_id, s.target_kind, s.target_id)) return null;
  return s;
}

function shareName(s: ShareDb): string {
  const sql =
    s.target_kind === "asset"
      ? "SELECT title FROM delivery_items WHERE id = ?"
      : s.target_kind === "version"
        ? "SELECT a.title AS title FROM delivery_versions v JOIN delivery_items a ON a.id = v.asset_id WHERE v.id = ?"
        : s.target_kind === "piece"
          ? "SELECT label AS title FROM pieces WHERE id = ?"
          : "SELECT name AS title FROM collections WHERE id = ?";
  return (db().prepare(sql).get(s.target_id) as { title: string } | undefined)?.title ?? "";
}

/**
 * The cards a link shows, read from the database each time, and only those its creator may still see (the policies
 * are asked on every view, so a link stops showing what its creator lost access to).
 */
async function sharedCards(s: ShareDb): Promise<AssetCard[]> {
  return visibleCards(viewerOf(s.created_by, s.library_id), s.library_id, targetCards(s.library_id, s.target_kind, s.target_id));
}

/**
 * A link target's cards before the policies: an asset's current version, a version, a piece's versions in order, a
 * collection's current members, or a smart collection's query.
 */
function targetCards(libraryId: string, kind: ShareDb["target_kind"], id: string): AssetCard[] {
  const d = db();
  if (kind === "asset") {
    return (d.prepare(`SELECT ${CARD} FROM delivery_items a JOIN delivery_versions v ON v.id = a.current_version_id WHERE a.id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL`).all(id) as unknown as CardRow[]).map(toCard);
  }
  if (kind === "version") {
    return (d.prepare(`SELECT ${CARD} FROM delivery_items a JOIN delivery_versions v ON v.asset_id = a.id WHERE v.id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL`).all(id) as unknown as CardRow[]).map(toCard);
  }
  if (kind === "piece") {
    return (
      d.prepare(
        `SELECT ${CARD} FROM piece_items pi JOIN delivery_versions v ON v.id = pi.version_id JOIN delivery_items a ON a.id = v.asset_id
         WHERE pi.piece_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL ORDER BY pi.position LIMIT ?`,
      ).all(id, MAX_LIMIT) as unknown as CardRow[]
    ).map(toCard);
  }
  const col = d.prepare("SELECT kind, query FROM collections WHERE id = ?").get(id) as { kind: string; query: string | null };
  if (col.kind === "smart") {
    const { sql, params, limit } = buildAssetQuery(libraryId, { ...savedQuery(JSON.parse(col.query ?? "{}")), limit: MAX_LIMIT });
    return pageOf(d.prepare(sql).all(...params) as unknown as CardRow[], limit).items;
  }
  return (
    d.prepare(
      `SELECT ${CARD} FROM collection_items ci JOIN delivery_items a ON a.id = ci.asset_id JOIN delivery_versions v ON v.id = a.current_version_id
       WHERE ci.collection_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL ORDER BY ci.position LIMIT ?`,
    ).all(id, MAX_LIMIT) as unknown as CardRow[]
  ).map(toCard);
}

/**
 * Direct indexed membership check for one `versionId` under share `s`, followed by a single-item policy check for
 * the share's creator — avoiding loading all cards of large collections or pieces on every media request.
 */
async function shareContainsVersion(s: ShareDb, versionId: string): Promise<boolean> {
  const d = db();
  let row: { asset_id: string } | undefined;
  if (s.target_kind === "asset") {
    row = d
      .prepare(
        `SELECT a.id AS asset_id FROM delivery_items a
         WHERE a.id = ? AND a.current_version_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL
         LIMIT 1`,
      )
      .get(s.target_id, versionId) as { asset_id: string } | undefined;
  } else if (s.target_kind === "version") {
    if (versionId !== s.target_id) return false;
    row = d
      .prepare(
        `SELECT a.id AS asset_id FROM delivery_versions v JOIN delivery_items a ON a.id = v.asset_id
         WHERE v.id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL
         LIMIT 1`,
      )
      .get(versionId) as { asset_id: string } | undefined;
  } else if (s.target_kind === "piece") {
    row = d
      .prepare(
        `SELECT a.id AS asset_id FROM piece_items pi JOIN delivery_versions v ON v.id = pi.version_id JOIN delivery_items a ON a.id = v.asset_id
         WHERE pi.piece_id = ? AND pi.version_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL
         LIMIT 1`,
      )
      .get(s.target_id, versionId) as { asset_id: string } | undefined;
  } else {
    const col = d.prepare("SELECT kind, query FROM collections WHERE id = ?").get(s.target_id) as { kind: string; query: string | null } | undefined;
    if (!col) return false;
    if (col.kind === "smart") {
      const sq = savedQuery(JSON.parse(col.query ?? "{}"));
      const { sql, params } = buildAssetQuery(s.library_id, { ...sq, limit: 1 }, { select: "a.id AS asset_id", versionId });
      row = d.prepare(sql).get(...params) as { asset_id: string } | undefined;
    } else {
      row = d
        .prepare(
          `SELECT a.id AS asset_id FROM collection_items ci JOIN delivery_items a ON a.id = ci.asset_id
           WHERE ci.collection_id = ? AND a.current_version_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL
           LIMIT 1`,
        )
        .get(s.target_id, versionId) as { asset_id: string } | undefined;
    }
  }
  if (!row) return false;
  const viewer = viewerOf(s.created_by, s.library_id);
  if (!viewer) return false;
  return canSee(viewer, assetRef(s.library_id, row.asset_id, versionId));
}

/** Use the same choice of file and the same gate for the link, its owner and the media response. A proxy
 * may be unavailable even after an owner supplied an original specifically for this download link. */
async function sharedFile(s: ShareDb, versionId: string, kind: string): Promise<ReturnType<typeof mediaFile>> {
  if (kind === "source" && (s.scope !== "download" || !storedOriginal(versionId))) return null;
  const file = mediaFile(versionId, kind);
  if (file?.key && !file.key.startsWith("mac:") && (await serveGate(versionId, kind, file, s.token_hash)).ok) return file;
  if (kind === "play" && s.scope === "download" && linkOriginal(versionId, s.token_hash)) return sharedFile(s, versionId, "source");
  return null;
}

const stored = async (key?: string) => !!key && !!(await blobs.stat(key).catch(() => null))?.bytes;

async function availability(s: ShareDb, versionId: string) {
  const [play, source] = await Promise.all([sharedFile(s, versionId, "play"), sharedFile(s, versionId, "source")]);
  // For a single clip, verify the stored file too. Avoid a bucket request per item on a folder or piece.
  if (s.target_kind !== "asset" && s.target_kind !== "version") return { playable: !!play, downloadable: !!source };
  const playable = await stored(play?.key);
  return { playable, downloadable: source?.key === play?.key ? playable : await stored(source?.key) };
}

/** A card as a link's visitor sees it: only URLs the server can serve under this link's permissions. */
async function sharedItem(c: AssetCard, token: string, s: ShareDb): Promise<SharedItem> {
  const base = `/api/library/s/${token}/media/${c.versionId}`;
  const { playable, downloadable } = await availability(s, c.versionId);
  return {
    id: c.id,
    title: c.title,
    kind: c.kind,
    versionId: c.versionId,
    ...(c.durationS ? { durationS: c.durationS } : {}),
    ...(c.width ? { width: c.width, height: c.height } : {}),
    ...(c.thumbUrl ? { thumbUrl: `${base}/thumb` } : {}),
    ...(playable ? { playUrl: `${base}/play` } : {}),
    ...(downloadable ? { sourceUrl: `${base}/source` } : {}),
  };
}

// The unlock cookie: an HMAC over the share's hash and its password hash, so changing the password locks everyone out.
const unlockName = (tokenHash: string) => `ctl_share_${tokenHash.slice(0, 16)}`;
const unlocked = (c: Context, s: ShareDb) =>
  isShareCookieUnlocked(c, unlockName(s.token_hash), s.token_hash, s.password_hash);

// ---------- members ----------

// POST /api/library/:id/shares { target, scope, expiresInDays?, password? } → 201 ShareCreated (any member; the token once)
shareApp.post("/:id/shares", async (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  if (!libraryRole(user.username, libraryId)) return notFound(c);
  const body = (await c.req.json().catch(() => null)) as Partial<ShareInput> | null;
  const target = body?.target;
  if (!target || !["asset", "version", "collection", "piece"].includes(target.kind) || typeof target.id !== "string") {
    return c.json({ error: "Say what to share", code: "invalid" }, 400);
  }
  if (body?.scope !== "view" && body?.scope !== "download") {
    return c.json({ error: "A link is view or download; comment links come with Review", code: "invalid" }, 400);
  }
  const days = body.expiresInDays === undefined ? 7 : body.expiresInDays;
  if (!Number.isInteger(days) || days < 1 || days > 90) return c.json({ error: "Expiry is 1 to 90 days", code: "invalid" }, 400);
  const password = typeof body.password === "string" && body.password !== "" ? body.password : null;
  if (password && password.length > SHARE_PASSWORD_MAX) return c.json({ error: "Password is too long", code: "invalid" }, 400);
  if (!targetExists(libraryId, target.kind, target.id)) return notFound(c);
  // the creator may share only what the policies let them see: a link to one hidden asset is refused, and a collection
  // or piece with cards, all hidden from the creator, is refused too (a partly visible one shares what is visible)
  const cards = targetCards(libraryId, target.kind, target.id);
  if (cards.length && !(await visibleCards(viewerOf(user.username, libraryId), libraryId, cards)).length) return notFound(c);

  const token = randomBytes(16).toString("base64url");
  const tokenHash = sha256(token);
  const expiresAt = Date.now() + days * DAY;
  db()
    .prepare(
      `INSERT INTO shares (token_hash, library_id, target_kind, target_id, scope, password_hash, created_by, expires_at, views)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    )
    .run(tokenHash, libraryId, target.kind, target.id, body.scope, password ? await hashSharePassword(password) : null, user.username, expiresAt);
  const created: ShareCreated = { id: tokenHash, token, url: `/library/s/${token}`, expiresAt };
  return c.json(created, 201);
});

// GET /api/library/:id/shares → the library's live links, for the account the library is (libraryRole knows no other
// role; anyone else gets 404). If members ever get a role here, a member must list only their own links
shareApp.get("/:id/shares", (c) => {
  const user = c.get("user");
  const libraryId = c.req.param("id");
  const role = libraryRole(user.username, libraryId);
  if (!role) return notFound(c);
  const rows = db()
    .prepare("SELECT * FROM shares WHERE library_id = ? AND expires_at > ? ORDER BY expires_at DESC")
    .all(libraryId, Date.now()) as unknown as ShareDb[];
  const shares: ShareRow[] = rows.map((r) => ({
    id: r.token_hash,
    target: { kind: r.target_kind, id: r.target_id },
    scope: r.scope,
    locked: !!r.password_hash,
    createdBy: r.created_by,
    expiresAt: r.expires_at,
    views: r.views,
  }));
  return c.json({ shares });
});

// DELETE /api/library/shares/:tokenHash → revoke, for the library's own account (the same rule as the list); the link
// is 404 from then on
shareApp.delete("/shares/:tokenHash", (c) => {
  const user = c.get("user");
  const s = db().prepare("SELECT library_id, created_by FROM shares WHERE token_hash = ?").get(c.req.param("tokenHash")) as
    | { library_id: string; created_by: string }
    | undefined;
  const role = s ? libraryRole(user.username, s.library_id) : null;
  if (!s || !role) return notFound(c);
  db().prepare("DELETE FROM shares WHERE token_hash = ?").run(c.req.param("tokenHash"));
  return c.json({ ok: true });
});

// PATCH /api/library/shares/:tokenHash { scope?, expiresInDays?, password? } → ShareRow: the same link, changed in place
// (its address stays). `expiresInDays` counts from now; `password` "" or null takes it off, a new one locks out
// whoever unlocked the old one.
shareApp.patch("/shares/:tokenHash", async (c) => {
  const user = c.get("user");
  const hash = c.req.param("tokenHash");
  const s = db().prepare("SELECT * FROM shares WHERE token_hash = ?").get(hash) as ShareDb | undefined;
  if (!s || s.expires_at <= Date.now() || !libraryRole(user.username, s.library_id)) return notFound(c);
  const b = (await c.req.json().catch(() => null)) as { scope?: unknown; expiresInDays?: unknown; password?: unknown } | null;
  if (!b) return c.json({ error: "Say what to change", code: "invalid" }, 400);
  if (b.scope !== undefined && b.scope !== "view" && b.scope !== "download") return c.json({ error: "A link is view or download", code: "invalid" }, 400);
  const days = b.expiresInDays;
  if (days !== undefined && (!Number.isInteger(days) || (days as number) < 1 || (days as number) > 90)) return c.json({ error: "Expiry is 1 to 90 days", code: "invalid" }, 400);
  if (b.password !== undefined && b.password !== null && (typeof b.password !== "string" || b.password.length > SHARE_PASSWORD_MAX)) return c.json({ error: "Password is too long", code: "invalid" }, 400);
  const password = b.password === undefined ? s.password_hash : b.password ? await hashSharePassword(b.password as string) : null;
  const scope = (b.scope as ShareDb["scope"] | undefined) ?? s.scope;
  const expiresAt = days === undefined ? s.expires_at : Date.now() + (days as number) * DAY;
  db().prepare("UPDATE shares SET scope = ?, expires_at = ?, password_hash = ?, original_version = CASE WHEN ? = 'download' THEN original_version END WHERE token_hash = ?").run(scope, expiresAt, password, scope, hash);
  const row: ShareRow = { id: hash, target: { kind: s.target_kind, id: s.target_id }, scope, locked: !!password, createdBy: s.created_by, expiresAt, views: s.views };
  return c.json(row);
});

/** Only the owner can offer an original, and only the exact version shown when they choose it. */
async function singleClip(username: string, hash: string) {
  const s = db().prepare("SELECT * FROM shares WHERE token_hash = ? AND expires_at > ?").get(hash, Date.now()) as ShareDb | undefined;
  if (!s || !libraryRole(username, s.library_id) || (s.target_kind !== "asset" && s.target_kind !== "version")) return null;
  const [card] = await sharedCards(s);
  return card ? { s, versionId: card.versionId } : null;
}

function originalState(versionId: string): ShareFile["original"] {
  if (fileBlur(versionId)?.blur !== "no" && !isBlurred(versionId)) return "unavailable";
  const source = mediaFile(versionId, "source");
  if (source?.key && storedOriginal(versionId)) return "available";
  if (!source?.onMac) return "unavailable";
  const job = db().prepare("SELECT state FROM jobs WHERE version_id = ? AND kind = 'send'").get(versionId) as { state: string } | undefined;
  if (job?.state === "queued" || job?.state === "running") return "sending";
  return job?.state === "failed" ? "failed" : "onComputer";
}

shareApp.get("/shares/:tokenHash/file", async (c) => {
  const clip = await singleClip(c.get("user").username, c.req.param("tokenHash"));
  if (!clip) return notFound(c);
  const { s, versionId } = clip;
  const ready = await availability(s, versionId);
  const original = originalState(versionId);
  const missing = original === "available" && !ready.downloadable && !(await stored(mediaFile(versionId, "source")?.key));
  return c.json({ versionId, ...ready, original: missing ? "unavailable" : original } satisfies ShareFile);
});

shareApp.post("/shares/:tokenHash/file", async (c) => {
  const body = await c.req.json<{ versionId?: string }>().catch(() => null);
  const clip = await singleClip(c.get("user").username, c.req.param("tokenHash"));
  if (!clip || clip.versionId !== body?.versionId) return notFound(c);
  const { s, versionId } = clip;
  const state = originalState(versionId);
  if (state === "unavailable") return c.json({ error: "This original isn't available for sharing." }, 409);
  const d = db();
  const set = d.prepare(
    `UPDATE shares SET original_version = ? WHERE token_hash = ? AND scope = 'download' AND expires_at > ?
       AND ((target_kind = 'version' AND target_id = ?) OR (target_kind = 'asset' AND EXISTS
         (SELECT 1 FROM delivery_items WHERE id = shares.target_id AND current_version_id = ? AND trashed_at IS NULL AND left_hidden_at IS NULL)))`,
  ).run(versionId, s.token_hash, Date.now(), versionId, versionId);
  if (!set.changes) return notFound(c);
  if (state !== "available") {
    d.prepare("UPDATE asset_versions SET from_path = mac_path, from_device = mac_device WHERE id = ? AND mac_path IS NOT NULL").run(versionId);
    // A new link is its own request. A stopped/failed catch-up must not override its scope.
    d.prepare("DELETE FROM library_upload_work WHERE job_id IN (SELECT id FROM jobs WHERE version_id = ? AND kind = 'send' AND state NOT IN ('queued','running'))").run(versionId);
    enqueueJob(d, s.library_id, versionId, "send", s.created_by, true);
    libraryChanged(s.library_id);
  }
  return c.json({ ok: true });
});

// ---------- the link holder (no account) ----------

// GET /api/library/s/:token → the shared view; locked (no items) until the password is given
publicShareApp.get("/s/:token", async (c) => {
  const token = c.req.param("token");
  const s = liveShare(token);
  if (!s) return notFound(c);
  if (!unlocked(c, s)) return c.json({ locked: true, items: [] } satisfies SharedView);
  db().prepare("UPDATE shares SET views = views + 1 WHERE token_hash = ?").run(s.token_hash);
  const view: SharedView = {
    locked: false,
    name: shareName(s),
    scope: s.scope,
    items: await Promise.all((await sharedCards(s)).map((card) => sharedItem(card, token, s))),
  };
  return c.json(view);
});

// POST /api/library/s/:token/unlock { password } → 204 and the unlock cookie; 403 for a wrong password; 429 after
// too many wrong ones on the link (shared sliding-window limiter in api/lib/share-auth.ts)
publicShareApp.post("/s/:token/unlock", async (c) => {
  const token = c.req.param("token");
  const s = liveShare(token);
  if (!s) return notFound(c);
  if (!s.password_hash) return c.body(null, 204);
  const rl = checkShareUnlockRateLimit(c, "library", s.token_hash);
  if (!rl.ok) {
    c.header("Retry-After", String(rl.retryAfterS));
    return c.json({ error: "Too many wrong passwords. Try again later.", code: "rate_limited" }, 429);
  }
  const body = (await c.req.json().catch(() => null)) as { password?: unknown } | null;
  const pw = typeof body?.password === "string" ? body.password : "";
  if (!pw || !(await verifySharePassword(pw, s.password_hash))) {
    return c.json({ error: "Wrong password", code: "forbidden" }, 403);
  }
  clearShareUnlockRateLimit(c, "library", s.token_hash);
  setShareUnlockCookie(
    c,
    unlockName(s.token_hash),
    s.token_hash,
    s.password_hash,
    `/api/library/s/${token}`,
    Math.max(0, Math.floor((s.expires_at - Date.now()) / 1000)),
  );
  return c.body(null, 204);
});

// GET /api/library/s/:token/media/:versionId/:kind → thumb | play | source (source only with scope download)
publicShareApp.get("/s/:token/media/:versionId/:kind", async (c) => {
  const token = c.req.param("token");
  const s = liveShare(token);
  if (!s || !unlocked(c, s)) return notFound(c);
  const versionId = c.req.param("versionId");
  const kind = c.req.param("kind");
  if (kind === "source" && s.scope !== "download") return notFound(c);
  if (!(await shareContainsVersion(s, versionId))) return notFound(c);
  const file = await sharedFile(s, versionId, kind);
  if (!file?.key) return c.json({ error: "This file isn't available on the link yet." }, 409);
  const name = kind === "source" ? downloadName(versionId, shareName({ ...s, target_kind: "version", target_id: versionId })) : undefined;
  return serveBlob(c, file.key, file.type, name);
});
