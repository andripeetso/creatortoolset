import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import type { CalendarPost, Plan, ReplyRule, RuleInput, SocialHome, SocialVideo } from "../../contracts/social";
import { matchesComment } from "../../contracts/social";
import { postCaption, POST_LIMIT, TRIALS } from "../../contracts/publish";
import { sessionOf, type AuthVars } from "../auth";
import { adReport, audience, comments, problem, recent, replySender, trialStats } from "../lib/connectors/social";
import { publishingPermission, readConnectors } from "../lib/connectors/store";
import { readyToPublish } from "../lib/connectors/linked-page";
import { env } from "../lib/env";
import { currentWorkspaceId, explicitWorkspaceId, workspaceScope } from "../lib/workspace-scope";
import { workspacePermissionsOf } from "../lib/workspaces";
import { findUser, LOCAL_USER, mayChange, type SessionUser } from "../users";
import { librariesHere, libraryChanged, libraryRole, mayWrite } from "./access";
import { libraryDb as db } from "./db";
import { deliveryProblem, destinations, publishable, retryProblem, startPosts, writeBatch } from "./publish";
import { mayServe } from "./upload-gate";

interface Scope {
  owner: string;
  workspace: string;
}
interface Scheduled extends Scope, Plan {
  id: string;
  handle: string;
  title: string;
  label: string;
  revision: string;
}
class Invalid extends Error {}
const scope = async (user: SessionUser): Promise<Scope> => ({ owner: user.username, workspace: (await currentWorkspaceId(user)) ?? "" });
const accounts = (s: Scope, all = readConnectors(s.owner).accounts) =>
  all.filter((a) => publishable(a) && (!a.projectId || a.projectId === s.workspace));
function accountFor(s: Scope, key?: string, all = readConnectors(s.owner).accounts) {
  const account = accounts(s, all).find((a) => a.key === key);
  if (!account) throw new Invalid("Check the account in Settings → Social accounts.");
  return account;
}

async function permitted(s: Scope) {
  const record = findUser(s.owner);
  const user = !env.appSecret && s.owner === LOCAL_USER.username ? LOCAL_USER : record && sessionOf(record);
  return (
    !!user &&
    (s.workspace ? !!(await explicitWorkspaceId(user, s.workspace)) : !(await currentWorkspaceId(user))) &&
    mayChange(user, "media", s.workspace ? workspacePermissionsOf(s.owner, s.workspace) : null)
  );
}

// Fetch all siblings together. A hidden slide makes its entire piece unavailable for posting.
async function videos(s: Scope, item?: string, captions = false) {
  const result: SocialVideo[] = [];
  const linked = new Set<string>();
  for (const lib of await librariesHere(s.owner)) {
    if (!libraryRole(s.owner, lib.id)) continue;
    const rows = db()
      .prepare(
        `SELECT p.library_id libraryId, p.label title, p.id pieceId, p.workshop_session linked,
      i.id itemId, COALESCE(NULLIF(i.label,''),a.title,'Video') label, i.version_id versionId,
      COALESCE(i.post_description,'') caption, i.winner, v.asset_id asset, a.kind
      FROM pieces p JOIN piece_items i ON i.piece_id=p.id
      LEFT JOIN delivery_versions v ON v.id=i.version_id
      LEFT JOIN delivery_items a ON a.id=v.asset_id AND a.library_id=p.library_id AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL
      WHERE p.library_id=? AND p.trashed_at IS NULL AND (? IS NULL OR p.id=(SELECT piece_id FROM piece_items WHERE id=?))
      ORDER BY p.created_at DESC,i.position`,
      )
      .all(lib.id, item ?? null, item ?? null) as unknown as (SocialVideo & { asset: string | null; kind: string | null; linked: string | null })[];
    const hidden = new Set<string>();
    for (const row of rows) {
      if (!row.asset || !row.versionId || !(await mayWrite(s.owner, lib.id, row.asset, row.versionId))) hidden.add(row.pieceId);
    }
    for (const { asset: _asset, kind, linked: session, ...video } of rows) {
      if (kind !== "video" || hidden.has(video.pieceId) || (item && video.itemId !== item)) continue;
      if (session && !video.caption.trim()) linked.add(video.pieceId);
      result.push(video);
    }
  }
  if (linked.size && captions) {
    const { workshopFinalsFor } = await import("../workshop");
    const links = await workshopFinalsFor(s.owner, linked);
    for (const video of result) {
      const link = links[video.pieceId];
      video.caption = postCaption(video.caption, link?.versions[video.itemId], link?.description);
    }
  }
  return result;
}

function calendar(s: Scope, items: SocialVideo[]) {
  const queue = db()
    .prepare(
      `SELECT q.id, q.account, q.handle, q.platform, q.item itemId, q.version versionId, q.at,
    q.trial, q.caption, q.title, q.label, q.revision, q.late_minutes lateMinutes, q.started startedAt, p.created_at attemptAt, p.finished_at finishedAt, p.url, p.media_id mediaId,
    CASE WHEN q.cancelled IS NOT NULL THEN 'cancelled' WHEN q.error IS NOT NULL THEN 'failed'
      WHEN q.started IS NULL THEN 'scheduled' ELSE COALESCE(p.state,'unconfirmed') END state,
    COALESCE(q.error,p.error) error
    FROM social_schedule q LEFT JOIN publications p ON p.id=q.id WHERE q.owner=? AND q.workspace=?`,
    )
    .all(s.owner, s.workspace) as unknown as CalendarPost[];
  const map = new Map(items.map((v) => [v.itemId, v]));
  const immediate = db()
    .prepare(
      `SELECT p.id, p.account, p.handle, p.platform, p.piece_item_id itemId, p.version_id versionId,
    p.created_at at, p.finished_at finishedAt, p.trial, p.state, p.error, p.url, p.media_id mediaId, p.title, p.label, p.caption FROM publications p
    WHERE p.created_by=? AND NOT EXISTS (SELECT 1 FROM social_schedule s WHERE s.id=p.id)`,
    )
    .all(s.owner) as unknown as CalendarPost[];
  for (const p of immediate) {
    const v = map.get(p.itemId);
    if (v) queue.push({ ...p, title: p.title ?? v.title, label: p.label ?? "Earlier post", caption: p.caption ?? "" });
  }
  return queue.sort((a, b) => a.at - b.at);
}

function rules(s: Scope) {
  return db()
    .prepare(
      `SELECT r.id,r.account,r.post,r.keywords,r.message,r.since,r.revision,r.checked,r.error,
    COUNT(d.sent) sent, COUNT(d.attempted)-COUNT(d.sent) failed, MAX(d.sent) lastSent,
    (SELECT COALESCE(error,'Send unconfirmed. Check your inbox.') FROM social_replies
      WHERE rule=r.id AND sent IS NULL ORDER BY attempted DESC LIMIT 1) lastError
    FROM social_rules r LEFT JOIN social_replies d ON d.rule=r.id WHERE r.owner=? AND r.workspace=?
    GROUP BY r.id ORDER BY r.rowid DESC`,
    )
    .all(s.owner, s.workspace) as unknown as ReplyRule[];
}

async function home(s: Scope, tab?: string, from?: number, until?: number): Promise<SocialHome> {
  const full = !tab || tab === "composer";
  const items = full || tab === "trials" || tab === "calendar" || tab === "ads" ? await videos(s, undefined, full) : [];
  const all = items.length || tab === "calendar" || full ? calendar(s, items) : [];
  const posts = tab === "calendar" && from && until ? all.filter((p) => p.state === "scheduled" || (p.at >= from && p.at < until)) : all;
  const visible = new Set(posts.map((p) => p.itemId));
  return {
    accounts: await destinations(s.owner, s.workspace),
    posts,
    videos: tab === "calendar" ? items.filter((v) => visible.has(v.itemId)) : items,
    rules: !tab || tab === "replies" ? rules(s) : [],
  };
}

async function target(s: Scope, plan: Plan) {
  if (typeof plan?.itemId !== "string" || !plan.itemId || typeof plan.caption !== "string" || plan.caption.length > POST_LIMIT)
    throw new Invalid("Choose a Finals video and a caption of up to " + POST_LIMIT + " characters.");
  const video = (await videos(s, plan.itemId))[0];
  if (!video || video.versionId !== plan.versionId) throw new Invalid("The video changed or is no longer available. Check it in Finals.");
  const account = accountFor(s, plan.account, await readyToPublish(s.owner, [plan.account]));
  if (["missing", "expired"].includes(publishingPermission(account) ?? "")) throw new Invalid("Allow publishing in Settings → Social accounts.");
  if (plan.trial !== undefined && (!TRIALS.includes(plan.trial) || account.platform !== "instagram"))
    throw new Invalid("Choose an Instagram account to publish a trial reel.");
  const gate = await mayServe({ id: video.libraryId, versionId: plan.versionId }, "original");
  if (!gate.ok) throw new Invalid(gate.body.error);
  const file = db().prepare("SELECT source_key, mime FROM delivery_versions WHERE id=?").get(plan.versionId);
  if (!file?.source_key) throw new Invalid("The original video is unavailable.");
  const problem = await deliveryProblem(String(file.source_key), !!plan.trial);
  if (problem) throw new Invalid(problem);
  return { video, account, file };
}

async function schedule(s: Scope, plans: Plan[], id?: string, revision?: string) {
  if (!Array.isArray(plans) || !plans.length || (id && plans.length !== 1)) throw new Invalid("Choose a destination.");
  const jobs = await together(plans, async (p) => ({ p, ...(await target(s, p)) }));
  const ids = writeBatch(() =>
    jobs.map(({ p, video, account }) => {
      if (!Number.isSafeInteger(p.at) || p.at <= Date.now() || !Number.isFinite(new Date(p.at).getTime())) throw new Invalid("Choose a future time.");
      if (p.lateMinutes != null && (!Number.isSafeInteger(p.lateMinutes) || p.lateMinutes <= 0))
        throw new Invalid("Choose how long to allow late posting.");
      const problem = retryProblem(video.versionId, account.key, p.retry);
      if (problem) throw new Invalid(problem);
      const key = id || randomUUID();
      if (
        db()
          .prepare("SELECT 1 FROM social_schedule WHERE account=? AND version=? AND at=? AND started IS NULL AND cancelled IS NULL AND id<>?")
          .get(account.key, video.versionId, p.at, key)
      )
        throw new Invalid("This version is already scheduled there at that time.");
      if (id) {
        const result = db()
          .prepare(
            `UPDATE social_schedule SET at=?,caption=?,trial=?,late_minutes=?,retry=?,revision=?
        WHERE id=? AND owner=? AND workspace=? AND account=? AND item=? AND version=? AND revision=? AND started IS NULL AND cancelled IS NULL`,
          )
          .run(
            p.at,
            p.caption.trim(),
            p.trial ?? null,
            p.lateMinutes ?? null,
            p.retry ?? null,
            randomUUID(),
            id,
            s.owner,
            s.workspace,
            account.key,
            video.itemId,
            video.versionId,
            revision ?? "",
          );
        if (!result.changes) throw new Invalid("This schedule changed. Refresh the calendar.");
      } else {
        db()
          .prepare(
            `INSERT INTO social_schedule(id,owner,workspace,account,handle,platform,item,version,caption,trial,title,label,at,late_minutes,retry,revision)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            key,
            s.owner,
            s.workspace,
            account.key,
            account.handle,
            account.platform,
            video.itemId,
            video.versionId,
            p.caption.trim(),
            p.trial ?? null,
            video.title,
            video.label,
            p.at,
            p.lateMinutes ?? null,
            p.retry ?? null,
            randomUUID(),
          );
      }
      return key;
    }),
  );
  for (const lib of new Set(jobs.map((j) => j.video.libraryId))) libraryChanged(lib);
  return ids;
}

// Bound independent lookups without making every post wait for the slowest file.
async function together<T, R>(items: T[], work: (item: T) => Promise<R>) {
  let next = 0;
  const result: R[] = [];
  await Promise.all(
    Array.from({ length: Math.min(4, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        result[index] = await work(items[index]!);
      }
    }),
  );
  return result;
}

function scheduleChanged(id: string) {
  const piece = db()
    .prepare(
      `SELECT p.library_id FROM social_schedule q JOIN piece_items i ON i.id=q.item
    JOIN pieces p ON p.id=i.piece_id WHERE q.id=?`,
    )
    .get(id);
  if (piece) libraryChanged(String(piece.library_id));
}

export async function dispatchDue(now = Date.now()) {
  const due = db()
    .prepare(
      `SELECT *,item itemId,version versionId,late_minutes lateMinutes FROM social_schedule
    WHERE started IS NULL AND cancelled IS NULL AND at<=? ORDER BY at`,
    )
    .all(now) as unknown as Scheduled[];
  await together(due, (q) =>
    workspaceScope.run({ id: q.workspace }, async () => {
      const condition = " WHERE id=? AND revision=? AND started IS NULL AND cancelled IS NULL";
      try {
        if (!(await permitted(q))) throw new Invalid("Access to this workspace changed.");
        const { video, account, file } = await target(q, { ...q, trial: q.trial ?? undefined });
        if (q.handle !== account.handle) throw new Invalid("The account changed. Check the handle before scheduling again.");
        if (q.lateMinutes && Math.max(Date.now(), now) - q.at > q.lateMinutes * 60000)
          throw new Invalid("The posting window passed. Choose a new time to publish.");
        const conflict = startPosts(
          {
            ...video,
            title: q.title,
            label: q.label,
            retry: q.retry,
            user: q.owner,
            key: String(file.source_key),
            type: String(file.mime ?? "video/mp4"),
            caption: q.caption,
            trial: q.trial ?? undefined,
          },
          [{ id: q.id, account }],
          () =>
            !!db()
              .prepare("UPDATE social_schedule SET started=?" + condition)
              .run(Math.max(now, Date.now()), q.id, q.revision).changes,
        );
        if (conflict) throw new Invalid(conflict);
      } catch (e) {
        const failed = db()
          .prepare("UPDATE social_schedule SET started=?,error=?" + condition)
          .run(Math.max(now, Date.now()), e instanceof Invalid ? e.message : "Could not start this post.", q.id, q.revision);
        if (failed.changes) scheduleChanged(q.id);
      }
    }),
  );
}

async function saveRule(s: Scope, input: RuleInput, id?: string, revision?: string) {
  if (
    !input ||
    typeof input.keywords !== "string" ||
    !matchesComment(input.keywords, input.keywords) ||
    typeof input.message !== "string" ||
    !input.message.trim() ||
    typeof input.enabled !== "boolean" ||
    typeof input.post !== "string"
  )
    throw new Invalid("Enter a keyword and a private reply.");
  const previous = id && rules(s).find((r) => r.id === id);
  if (id && (!previous || previous.revision !== revision)) throw new Invalid("This rule changed. Refresh the list.");
  if (!previous || input.enabled || input.account !== previous.account || input.post !== previous.post) {
    const a = accountFor(s, input.account);
    if (
      input.post &&
      (!previous || previous.account !== a.key || input.post !== previous.post) &&
      !(await recent(a)).some((p) => p.id === input.post)
    )
      throw new Invalid("Choose one of this account’s recent posts.");
  }
  const since = input.enabled ? Date.now() : null;
  const key = id || randomUUID();
  const fields = [input.account, input.post, input.keywords.trim(), input.message.trim(), since, randomUUID(), key, s.owner, s.workspace];
  if (id) {
    if (
      !db()
        .prepare(
          `UPDATE social_rules SET account=?,post=?,keywords=?,message=?,since=?,revision=?,checked=NULL,error=NULL
      WHERE id=? AND owner=? AND workspace=? AND revision=?`,
        )
        .run(...fields, revision ?? "").changes
    )
      throw new Invalid("This rule changed.");
  } else {
    db()
      .prepare("INSERT INTO social_rules(account,post,keywords,message,since,revision,id,owner,workspace) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(...fields);
  }
  return key;
}

type Active = Scope & Pick<ReplyRule, "id" | "account" | "revision" | "keywords" | "message" | "post"> & { since: number; checked: number | null };
async function checkGroup(group: Active[]) {
  const s = group[0]!;
  const now = Date.now();
  let error: string | null = null;
  try {
    if (!(await permitted(s))) throw new Invalid("Access to this workspace changed.");
    const a = accountFor(s, s.account);
    const since = Math.max(now - 7 * 86400000, Math.min(...group.map((r) => Math.max(r.since, (r.checked ?? 0) - 120000))));
    const feed = await comments(a, group.map((r) => r.post).filter(Boolean), since);
    let send: Awaited<ReturnType<typeof replySender>> | undefined;
    for (const c of feed) {
      const r = group.find((rule) => c.at >= rule.since && (!rule.post || rule.post === c.post) && matchesComment(rule.keywords, c.text));
      if (!r || db().prepare("SELECT 1 FROM social_replies WHERE account=? AND comment=?").get(a.key, c.id)) continue;
      send ??= await replySender(a);
      if (!(await permitted(s)) || accountFor(s, s.account).token !== a.token) throw new Invalid("The account or workspace changed.");
      // Reserve before sending. Even a lost response must never trigger a second message.
      const claim = db()
        .prepare(
          `INSERT OR IGNORE INTO social_replies(account,comment,rule,attempted)
        SELECT account,?,id,? FROM social_rules WHERE id=? AND revision=? AND since IS NOT NULL`,
        )
        .run(c.id, Date.now(), r.id, r.revision);
      if (!claim.changes) continue;
      let failed: string | null = null;
      try {
        await send(c.id, r.message);
      } catch (e) {
        failed = problem(e);
      }
      db()
        .prepare("UPDATE social_replies SET sent=?,error=? WHERE account=? AND comment=? AND sent IS NULL")
        .run(failed ? null : Date.now(), failed, a.key, c.id);
    }
  } catch (e) {
    error = problem(e);
  }
  for (const r of group)
    db()
      .prepare("UPDATE social_rules SET checked=?,error=? WHERE id=? AND revision=?")
      .run(error ? r.checked : now, error, r.id, r.revision);
}

export async function checkReplies() {
  const groups = new Map<string, Active[]>();
  for (const rule of db().prepare("SELECT * FROM social_rules WHERE since IS NOT NULL ORDER BY post<>'' DESC, rowid").all() as unknown as Active[]) {
    const key = JSON.stringify([rule.owner, rule.workspace, rule.account]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(rule);
  }
  await Promise.all([...groups.values()].map((g) => workspaceScope.run({ id: g[0]!.workspace }, () => checkGroup(g))));
}

export function startSocial() {
  const repeat = (work: () => Promise<void>, ms: number) => {
    const tick = async () => {
      const start = Date.now();
      try {
        await work();
      } catch {
        console.warn("Could not check social posts.");
      }
      setTimeout(tick, Math.max(0, start + ms - Date.now())).unref();
    };
    void tick();
  };
  repeat(dispatchDue, 15000);
  repeat(checkReplies, 60000);
}

export const socialApp = new Hono<{ Variables: AuthVars }>();
socialApp.onError((e, c) =>
  e instanceof Invalid
    ? c.json({ error: e.message, code: "invalid" }, 400)
    : c.json({ error: "Could not load the social calendar.", code: "internal" }, 500),
);
socialApp.get("/", async (c) =>
  c.json(await home(await scope(c.get("user")), c.req.query("tab"), Number(c.req.query("from")), Number(c.req.query("until")))),
);
socialApp.post("/schedule", async (c) => {
  const b = await c.req.json<{ plans: Plan[]; id?: string; revision?: string }>();
  return c.json({ ids: await schedule(await scope(c.get("user")), b.plans, b.id, b.revision) });
});
socialApp.post("/cancel", async (c) => {
  const s = await scope(c.get("user"));
  const b = await c.req.json<{ id: string; revision: string }>();
  const ok = db()
    .prepare(
      `UPDATE social_schedule SET cancelled=? WHERE id=? AND owner=? AND workspace=?
    AND revision=? AND started IS NULL AND cancelled IS NULL`,
    )
    .run(Date.now(), b.id, s.owner, s.workspace, b.revision);
  if (!ok.changes) throw new Invalid("The post already started or the schedule changed. Refresh the calendar.");
  scheduleChanged(b.id);
  return c.json({ ok: true });
});
socialApp.post("/rules", async (c) => {
  const b = await c.req.json<{ rule: RuleInput; id?: string; revision?: string }>();
  return c.json({ id: await saveRule(await scope(c.get("user")), b.rule, b.id, b.revision) });
});
socialApp.get("/:report", async (c) => {
  const s = await scope(c.get("user"));
  const a = accountFor(s, c.req.query("account"));
  try {
    switch (c.req.param("report")) {
      case "posts":
        return c.json(await recent(a));
      case "audience":
        return c.json(await audience(a));
      case "ads":
        return c.json(await adReport(a));
      case "trials": {
        const items = await videos(s);
        const pieces = new Set(c.req.queries("piece"));
        const visible = new Set(items.filter((v) => pieces.has(v.pieceId)).map((v) => v.versionId));
        const posts = calendar(s, items).filter(
          (p) => p.account === a.key && p.trial && p.state === "done" && p.mediaId && (!pieces.size || visible.has(p.versionId)),
        );
        const ids = [...new Set(posts.reverse().map((p) => p.mediaId!))];
        return c.json(await together(ids, (id) => trialStats(a, id, c.req.query("refresh") === "1")));
      }
      default:
        return c.json({ error: "Report not found." }, 404);
    }
  } catch (e) {
    return c.json({ error: problem(e), code: "meta" }, 502);
  }
});
