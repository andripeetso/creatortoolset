import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import type { PreparedReview } from "../../contracts/finals-review";
import { POST_LIMIT, TRIALS } from "../../contracts/publish";
import type { SocialVideo } from "../../contracts/social";
import type { AuthVars } from "../auth";
import { workspaceScope } from "../lib/workspace-scope";
import type { SessionUser } from "../users";
import { libraryDb } from "./db";
import { destinations } from "./publish";

type Scope = { owner: string; workspace: string };
const inScope = (s: Scope) => (workspaceScope.getStore()?.id || s.workspace) === s.workspace;
type Cut = PreparedReview["videos"][number];
const itemIds = (cuts: Cut[]) => cuts.flatMap((v) => (typeof v?.itemId === "string" ? [v.itemId] : []));

// The same writable videos as the calendar, indexed once for the entire batch.
function available(videos: SocialVideo[]) {
  const items = new Map(videos.map((v) => [v.itemId, v]));
  return (cut: Cut) => {
    const video = items.get(cut?.itemId);
    return video && video.pieceId === cut.pieceId && video.versionId === cut.versionId;
  };
}

export function reviewRoutes(scope: (user: SessionUser) => Promise<Scope>, videos: (s: Scope, ids: string[]) => Promise<SocialVideo[]>) {
  const app = new Hono<{ Variables: AuthVars }>();
  app.post("/", async (c) => {
    const body = await c.req.json<PreparedReview>().catch(() => null);
    if (!Array.isArray(body?.videos) || !body.videos.length) return c.json({ error: "Choose videos to review." }, 400);

    const s = await scope(c.get("user"));
    if (!inScope(s)) return c.json({ error: "Choose an available workspace." }, 400);
    const [choices, accounts] = await Promise.all([videos(s, itemIds(body.videos)), destinations(s.owner, s.workspace)]);
    const current = available(choices);
    const pieces = new Set<string>();
    const batch: Cut[] = [];
    for (const cut of body.videos) {
      const invalid = (message: string) => c.json({ error: `Video ${batch.length + 1} · ${message}` }, 400);
      if (!current(cut)) return invalid("Check the piece, cut and current file in Finals.");
      const { pieceId, itemId, versionId, note, destinations: targets } = cut;
      if (pieces.has(pieceId)) return invalid("Choose one cut per piece to start the review.");
      pieces.add(pieceId);
      if (note !== undefined && typeof note !== "string") return invalid("Enter a note as text.");
      if (targets !== undefined && !Array.isArray(targets)) return invalid("Give a list of accounts.");
      const seen = new Set<string>();
      const selected = [];
      for (const target of targets ?? []) {
        const account = accounts.find((a) => a.key === target?.account);
        if (!account) return invalid("Choose a connected account in this workspace.");
        if (seen.has(account.key)) return invalid("Choose each account once per cut.");
        seen.add(account.key);
        const { caption, at, trial } = target;
        if (caption !== undefined && (typeof caption !== "string" || caption.length > POST_LIMIT))
          return invalid(`Give a caption of up to ${POST_LIMIT} characters.`);
        if (trial !== undefined && (account.platform !== "instagram" || !TRIALS.includes(trial)))
          return invalid("Choose a manual or automatic trial on Instagram.");
        if (at !== undefined && (!Number.isSafeInteger(at) || at <= Date.now() || !Number.isFinite(new Date(at).getTime())))
          return invalid("Choose a future time.");
        selected.push({ account: account.key, caption, at, trial });
      }
      batch.push({ pieceId, itemId, versionId, note, destinations: targets && selected });
    }

    const id = randomUUID();
    libraryDb()
      .prepare("INSERT INTO finals_reviews(id,owner,workspace,videos) VALUES (?,?,?,?)")
      .run(id, s.owner, s.workspace, JSON.stringify(batch));
    return c.json({ id, workspace: s.workspace, count: batch.length });
  });

  app.get("/:id", async (c) => {
    const s = await scope(c.get("user"));
    const row = libraryDb()
      .prepare("SELECT videos FROM finals_reviews WHERE id=? AND owner=? AND workspace=?")
      .get(c.req.param("id"), s.owner, s.workspace);
    if (!inScope(s) || !row) return c.json({ error: "This review is unavailable in this workspace." }, 404);

    // Never substitute a newer file, even when it has the same Finals item id.
    const original: Cut[] = JSON.parse(String(row.videos));
    const remaining = original.filter(available(await videos(s, itemIds(original))));
    if (!remaining.length) return c.json({ error: "The videos in this review changed or are no longer available." }, 409);
    const unavailable = original.length - remaining.length;
    return c.json({ videos: remaining, ...(unavailable && { unavailable }) } satisfies PreparedReview);
  });
  return app;
}
