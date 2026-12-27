import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import type { CalendarPost, Plan, ReplyRule, RuleInput, SocialHome, SocialVideo } from "../../contracts/social";
import { matchesComment } from "../../contracts/social";
import { TRIALS, type PublishPlatform } from "../../contracts/publish";
import { sessionOf, type AuthVars } from "../auth";
import { adReport, audience, comments, problem, recent, replySender, trialStats } from "../lib/connectors/social";
import { publishingPermission, readConnectors } from "../lib/connectors/store";
import { publishingAccounts, readyToPublish } from "../lib/connectors/linked-page";
import { env } from "../lib/env";
import { currentWorkspaceId, explicitWorkspaceId, workspaceScope } from "../lib/workspace-scope";
import { workspacePermissionsOf } from "../lib/workspaces";
import { findUser, LOCAL_USER, mayChange, type SessionUser } from "../users";
import { librariesHere } from "./access";
import { POST_LIMIT, writablePiece } from "./collections";
import { libraryDb as db } from "./db";
import { originalAvailable, publishable, startPosts, writeBatch } from "./publish";
import { mayServe } from "./upload-gate";

interface Scope {
  owner: string;
  workspace: string;
}
interface Scheduled extends Scope, Plan {
  id: string;
  handle: string;
  revision: string;
}
class Invalid extends Error {}
const scope = async (user: SessionUser): Promise<Scope> => ({ owner: user.username, workspace: (await currentWorkspaceId(user)) ?? "" });
const accounts = (s: Scope, all = readConnectors(s.owner).accounts) => all.filter((a) => publishable(a) && (!a.projectId || a.projectId === s.workspace));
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

async function videos(s: Scope, item?: string) {
  const result: SocialVideo[] = [];
  for (const lib of await librariesHere(s.owner)) {
    const rows = db()
      .prepare(
        `SELECT p.library_id libraryId, p.label title, p.id pieceId,
      i.id itemId, COALESCE(NULLIF(i.label,''),a.title,'Video') label, i.version_id versionId,
      COALESCE(i.post_description,'') caption, i.winner
      FROM pieces p JOIN piece_items i ON i.piece_id=p.id JOIN delivery_versions v ON v.id=i.version_id
      JOIN delivery_items a ON a.id=v.asset_id AND a.library_id=p.library_id
      WHERE p.library_id=? AND p.trashed_at IS NULL AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL
        AND a.kind='video' AND (? IS NULL OR i.id=?) ORDER BY p.created_at DESC, i.position`,
      )
      .all(lib.id, item ?? null, item ?? null) as unknown as SocialVideo[];
    const checked = new Map<string, boolean>();
    for (const row of rows) {
      if (!checked.has(row.pieceId)) checked.set(row.pieceId, !!(await writablePiece(s.owner, lib.id, row.pieceId)));
      if (checked.get(row.pieceId)) result.push(row);
    }
  }
  return result;
}

function calendar(s: Scope, items: SocialVideo[]) {
  const queue = db()
    .prepare(
      `SELECT q.id, q.account, q.handle, q.platform, q.item itemId, q.version versionId, q.at,
    q.trial, q.caption, q.title, q.label, q.revision, p.url, p.media_id mediaId,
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
    p.created_at at, p.trial, p.state, p.error, p.url, p.media_id mediaId FROM publications p
    WHERE p.created_by=? AND NOT EXISTS (SELECT 1 FROM social_schedule s WHERE s.id=p.id)`,
    )
    .all(s.owner) as unknown as CalendarPost[];
  for (const p of immediate) {
    const v = map.get(p.itemId);
    if (v) queue.push({ ...p, title: v.title, label: v.label, caption: "" });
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

async function home(s: Scope): Promise<SocialHome> {
  const items = await videos(s);
  return {
    accounts: accounts(s, publishingAccounts(s.owner)).map((a) => ({
      key: a.key,
      platform: a.platform as PublishPlatform,
      handle: a.handle,
      here: a.projectId === s.workspace,
      publishingPermission: publishingPermission(a),
    })),
    posts: calendar(s, items),
    videos: items,
    rules: rules(s),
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
  return { video, account };
}

async function schedule(s: Scope, plans: Plan[], id?: string, revision?: string) {
  if (!Array.isArray(plans) || !plans.length || (id && plans.length !== 1)) throw new Invalid("Choose a destination.");
  const jobs = await Promise.all(plans.map(async (p) => ({ p, ...(await target(s, p)) })));
  return writeBatch(() =>
    jobs.map(({ p, video, account }) => {
      if (!Number.isSafeInteger(p.at) || p.at <= Date.now() || !Number.isFinite(new Date(p.at).getTime())) throw new Invalid("Choose a future time.");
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
            `UPDATE social_schedule SET at=?,caption=?,trial=?,revision=?
        WHERE id=? AND owner=? AND workspace=? AND account=? AND item=? AND version=? AND revision=? AND started IS NULL AND cancelled IS NULL`,
          )
          .run(
            p.at,
            p.caption.trim(),
            p.trial ?? null,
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
            `INSERT INTO social_schedule(id,owner,workspace,account,handle,platform,item,version,caption,trial,title,label,at,revision)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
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
            randomUUID(),
          );
      }
      return key;
    }),
  );
}

export async function dispatchDue(now = Date.now()) {
  const due = db()
    .prepare(
      `SELECT *,item itemId,version versionId FROM social_schedule
    WHERE started IS NULL AND cancelled IS NULL AND at<=? ORDER BY at`,
    )
    .all(now) as unknown as Scheduled[];
  for (const q of due)
    await workspaceScope.run({ id: q.workspace }, async () => {
      const condition = " WHERE id=? AND revision=? AND started IS NULL AND cancelled IS NULL";
      try {
        if (!(await permitted(q))) throw new Invalid("Access to this workspace changed.");
        const { video, account } = await target(q, { ...q, trial: q.trial ?? undefined });
        if (q.handle !== account.handle) throw new Invalid("The account changed. Check the handle before scheduling again.");
        const file = db().prepare("SELECT source_key, mime FROM delivery_versions WHERE id=?").get(q.versionId);
        if (!file?.source_key || !(await originalAvailable(String(file.source_key)))) throw new Invalid("The original video is unavailable.");
        const conflict = startPosts(
          {
            ...video,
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
              .run(now, q.id, q.revision).changes,
        );
        if (conflict) throw new Invalid(conflict);
      } catch (e) {
        db()
          .prepare("UPDATE social_schedule SET started=?,error=?" + condition)
          .run(now, e instanceof Invalid ? e.message : "Could not start this post.", q.id, q.revision);
      }
    });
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
    if (input.post && (!previous || previous.account !== a.key || input.post !== previous.post) && !(await recent(a)).some((p) => p.id === input.post))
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
      try {
        await work();
      } catch {
        console.warn("Could not check social posts.");
      }
      setTimeout(tick, ms).unref();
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
socialApp.get("/", async (c) => c.json(await home(await scope(c.get("user")))));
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
        const posts = calendar(s, await videos(s)).filter((p) => p.account === a.key && p.trial && p.state === "done" && p.mediaId);
        const report = [];
        for (const p of posts) report.push(await trialStats(a, p.mediaId!));
        return c.json(report);
      }
      default:
        return c.json({ error: "Report not found." }, 404);
    }
  } catch (e) {
    return c.json({ error: problem(e), code: "meta" }, 502);
  }
});
