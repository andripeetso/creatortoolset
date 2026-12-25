import { Hono } from "hono";
import { randomBytes, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import type { AuthVars } from "../auth";
import { PUBLISH_MOVES, TRIALS, type Publication, type PublishAccount, type PublishInput, type PublishPlatform, type PublishState, type PublishView, type Trial } from "../../contracts/publish";
import { publishReel } from "../lib/connectors/publish";
import { publishingPermission, readConnectors, type StoredAccount } from "../lib/connectors/store";
import { canMove } from "../lib/transition";
import { libraryChanged } from "./access";
import { itemIn, POST_LIMIT, savePosting, writablePiece } from "./collections";
import { blobs, libraryDb } from "./db";
import { libraryWorkspaceId } from "./describe";
import { NOT_HERE } from "./helpers";
import { serveBlob } from "./routes";
import { withPinnedCache } from "./storage/cache";
import { mayServe } from "./upload-gate";

/**
 * Publish a Finals video as a Reel on the person's own Instagram and Facebook accounts (Settings → Social accounts).
 * Each account is one `publications` row, run in the background; a finished one leaves its link on the version as a posting.
 */

export const publishApp = new Hono<{ Variables: AuthVars }>();
/** The file as Instagram fetches it: no account, a random address that lives only while the post is being made. */
export const publishFileApp = new Hono<{ Variables: AuthVars }>();

const db = () => libraryDb();
const files = new Map<string, { key: string; type: string }>();
publishFileApp.get("/s/:token/publish", (c) => {
  const f = files.get(c.req.param("token"));
  return f ? serveBlob(c, f.key, f.type) : c.json({ error: "Not found", code: "not_found" }, 404);
});

interface Row {
  id: string;
  piece_item_id: string;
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
  ...(r.trial ? { trial: r.trial } : {}), ...(r.error ? { error: r.error } : {}), ...(r.url ? { url: r.url } : {}),
});

const publishable = (a: StoredAccount): boolean => (a.platform === "instagram" || a.platform === "facebook") && a.via === "login" && !!a.token && a.loginStatus !== "needs_reconnect";

async function viewOf(username: string, libraryId: string, pieceId: string): Promise<PublishView> {
  const workspace = await libraryWorkspaceId(db(), libraryId);
  const accounts = readConnectors(username).accounts.filter(publishable)
    .map((a): PublishAccount => ({ key: a.key, platform: a.platform as PublishPlatform, handle: a.handle, ...(a.name ? { name: a.name } : {}), here: a.projectId === workspace, publishingPermission: publishingPermission(a) }))
    .sort((a, b) => Number(b.here) - Number(a.here));
  const rows = db().prepare("SELECT p.* FROM publications p JOIN piece_items i ON i.id = p.piece_item_id WHERE i.piece_id = ? ORDER BY p.created_at DESC, p.rowid DESC LIMIT 50").all(pieceId) as unknown as Row[];
  return { accounts, publications: rows.map(shown) };
}

/** Moves a publication on, if it still may: false when another process settled it first. */
function settle(id: string, to: PublishState, set: { error?: string; url?: string } = {}): boolean {
  const from = (db().prepare("SELECT state FROM publications WHERE id = ?").get(id) as { state: PublishState } | undefined)?.state;
  if (!from || from === to || !canMove(PUBLISH_MOVES, from, to)) return false;
  return !!db().prepare("UPDATE publications SET state = ?, error = ?, url = ? WHERE id = ? AND state = ?").run(to, set.error ?? null, set.url ?? null, id, from).changes;
}

let running = 0;
/** Posts being made here now: a deploy waits for them (GET /api/health). */
export const publishesAtRisk = () => running;

/** Where Meta can fetch a stored file: its bucket's signed address, or this server's own when it has a public one. */
async function addressOf(key: string, type: string): Promise<{ url?: string; done: () => void }> {
  const at = await blobs.locate(key, 6 * 3600, { contentType: type });
  if (at.kind === "url") return { url: at.url, done: () => {} };
  const origin = process.env.PUBLIC_ORIGIN?.trim().replace(/\/$/, "") ?? "";
  if (!origin.startsWith("https://")) return { done: () => {} };
  const token = randomBytes(16).toString("base64url");
  files.set(token, { key, type });
  return { url: `${origin}/api/library/s/${token}/publish`, done: () => void files.delete(token) };
}

async function run(id: string, o: { libraryId: string; itemId: string; user: string; account: StoredAccount; caption: string; trial?: Trial; key: string; type: string }): Promise<void> {
  running++;
  let at: Awaited<ReturnType<typeof addressOf>> | undefined;
  try {
    at = await addressOf(o.key, o.type);
    const { url: address } = at;
    const url = await withPinnedCache(o.key, () =>
      publishReel({
        account: { ...o.account, token: o.account.instagramPublishing?.token ?? o.account.token },
        caption: o.caption, trial: o.trial, url: address,
        file: () => blobs.localCopy(o.key),
        posting: () => void db().prepare("UPDATE publications SET posting = 1 WHERE id = ?").run(id),
      }),
    );
    if (settle(id, "done", { url })) savePosting(o.itemId, o.account.platform, url ?? null, o.user);
  } catch (e) {
    settle(id, "failed", { error: (e instanceof Error ? e.message : String(e)).slice(0, 500) });
  } finally {
    at?.done();
    running--;
    libraryChanged(o.libraryId);
  }
}

/** Once at startup: what the process before this one left unfinished. Never sent again by itself, it may be public already. */
export function settleStoppedPublishes(before: number): void {
  for (const r of db().prepare("SELECT * FROM publications WHERE state = 'running' AND created_at < ?").all(before) as unknown as Row[])
    settle(r.id, "failed", { error: r.posting ? "The server restarted while this was being posted. Check the account before publishing it again." : "The server restarted before this was posted." });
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
  const wanted = Array.isArray(body?.accounts) ? [...new Set(body.accounts)] : [];
  if (!wanted.length) return bad("Choose at least one account");
  const mine = readConnectors(user).accounts.filter(publishable);
  const accounts = wanted.flatMap((k) => mine.find((a) => a.key === k) ?? []);
  if (accounts.length !== wanted.length) return bad("Account not found, or its sign-in expired. See Settings → Social accounts.");
  for (const a of accounts) {
    const permission = publishingPermission(a);
    if (permission === "missing" || permission === "expired") {
      const platform = a.platform === "instagram" ? "Instagram" : "Facebook";
      return bad(`Publishing permission for @${a.handle} on ${platform} ${permission === "expired" ? "expired" : "is missing"}. Sign in again in Settings → Social accounts and allow publishing.`);
    }
  }
  if (body?.trial !== undefined && !TRIALS.includes(body.trial)) return bad("A trial reel is manual or auto");
  if (body?.trial && accounts.some((a) => a.platform !== "instagram")) return bad("Trial reels are only for Instagram");
  if (body?.caption !== undefined && typeof body.caption !== "string") return bad("The post description is text");
  const caption = (body?.caption ?? item.post_description ?? "").trim();
  if (caption.length > POST_LIMIT) return bad(`The post description is over ${POST_LIMIT} characters`);

  const v = db().prepare("SELECT v.source_key, v.mime, a.kind, a.library_id FROM delivery_versions v JOIN delivery_items a ON a.id = v.asset_id WHERE v.id = ? AND a.trashed_at IS NULL")
    .get(item.version_id) as { source_key: string; mime: string | null; kind: string; library_id: string } | undefined;
  if (v?.kind !== "video") return bad("Only a video can be published as a Reel");
  const gate = await mayServe({ id: v.library_id, versionId: item.version_id }, "original");
  if (!gate.ok) return c.json(gate.body, gate.status);
  const at = await blobs.locate(v.source_key, 60).catch(() => null);
  if (!at || !(at.kind === "url" ? await blobs.stat(v.source_key).catch(() => null) : (await stat(at.path).catch(() => null))?.isFile())) return c.json({ error: NOT_HERE, code: "conflict" }, 409);

  // no await from here to the inserts: two presses can't both pass
  const busy = db().prepare("SELECT 1 FROM publications WHERE piece_item_id = ? AND account = ? AND state = 'running'");
  if (accounts.some((a) => busy.get(item.id, a.key))) return c.json({ error: "This version is being published there already", code: "conflict" }, 409);
  for (const account of accounts) {
    const id = `pub_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    db().prepare("INSERT INTO publications (id, piece_item_id, account, platform, handle, trial, state, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?)")
      .run(id, item.id, account.key, account.platform, account.handle, body?.trial ?? null, user, Date.now());
    void run(id, { libraryId, itemId: item.id, user, account, caption, trial: body?.trial, key: v.source_key, type: v.mime ?? "video/mp4" });
  }
  return c.json(await viewOf(user, libraryId, piece.id), 202);
});
