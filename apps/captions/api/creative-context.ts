import { creatorWorkflows } from "../contracts/creator-workflows";
import { createHash } from "node:crypto";
import { configuredVideoSkill, videoFields, VIDEO_FIELDS, videoSkills } from "../contracts/video-skills";
import { Hono } from "hono";
import { skillMarkdown } from "../contracts/skill-markdown.mjs";
import { placeOf } from "../contracts/skills";
import type { ContextItem } from "../contracts/creative-context";
import { type AuthVars, jobTurn } from "./auth";
import { inProjectOf } from "./lib/project-of";
import { importChatReferences, retainedObservations, unattended } from "./assistant";
import { keepReferences, mediaDigest, mediaVersion, parseReference, ReferenceError, removeReference, savedPicture, savedReferences, type Scope } from "./lib/creative-references";
import { listMemory } from "./lib/memory";
import { listSkills, listWorkspaceSkills, skillOn, videoSettings } from "./lib/skills";
import { getWorkspace } from "./lib/workshop/workspace";
import { workspaceKnowledge } from "./lib/workshop/context";
import { explicitWorkspaceId, currentWorkspaceId, workspaceScope } from "./lib/workspace-scope";
import { workspacePermissionsOf } from "./lib/workspaces";
import { mayUse, type SessionUser } from "./users";

import { computerKey } from "./connect/keys";
import { searchContext } from "./lib/context-search";
import { availableAttachment } from "./lib/reference-media";
import { linkedHistory } from "./lib/context-history";

export { searchContext };
type Vars = AuthVars & { contextScope: Scope };
export async function contextItems(user: SessionUser, scope: Scope, kind?: string, allRevisions = false): Promise<ContextItem[]> {
  const { workspace, username } = scope;
  const items: ContextItem[] = [];
  const wants = (k: string) => !kind || kind === k;
  const permissions = workspace ? workspacePermissionsOf(username, workspace) : null;
  if (wants("skill")) {
    if (mayUse(user, "editor", permissions)) {
      const settings = await videoSettings(username);
      for (const { id, format } of videoSkills) {
        const s = configuredVideoSkill(format, settings);
        if (!s) continue;
        const text = videoFields.flatMap(field => {
          const value = s[field];
          return value ? ["## " + VIDEO_FIELDS[field] + "\n\n" + (Array.isArray(value) ? value.join("\n\n") : value)] : [];
        }).join("\n\n");
        // Built-in skills are versioned by content. They have no user edit timestamp.
        const revision = createHash("sha256").update(JSON.stringify(s)).digest().readUIntBE(0, 6) + 1;
        items.push({ id: "skill:" + id, kind: "skill", title: s.name, reason: s.when, text, revision, updated: 0, origin: "video" });
      }
    }
    for (const flow of creatorWorkflows) {
      if (!mayUse(user, flow.area, permissions)) continue;
      const revision = createHash("sha256").update(JSON.stringify(flow)).digest().readUIntBE(0, 6) + 1;
      items.push({ id: "skill:workflow-" + flow.name, kind: "skill", title: flow.title, reason: flow.description,
        text: flow.body, revision, updated: 0, origin: "workflow" });
    }
    for (const s of await listSkills(username, workspace)) {
      if (!skillOn(s, workspace)) continue;
      items.push({ id: "skill:" + s.id, kind: "skill", title: s.name, reason: s.when, text: s.body,
        revision: s.updatedAt, updated: s.updatedAt, origin: placeOf(s) });
    }
  }
  if (wants("observation")) {
    const belongs = await inProjectOf(user, workspace);
    items.push(...await retainedObservations(scope, belongs ?? (id => (id ?? "") === workspace)));
  }
  if (wants("rule")) for (const r of await listMemory(user, "here")) {
    items.push({ id: "rule:" + r.id, kind: "rule", title: r.text, text: r.text, quote: r.said,
      revision: r.at, updated: r.at, origin: "memory" });
  }
  if (workspace && (wants("workspace") || wants("knowledge")) && mayUse(user, "workshop", permissions)) {
    const p = (await getWorkspace(user)).projects.find(x => x.id === workspace);
    if (p && wants("workspace")) items.push({ id: "workspace:" + p.id, kind: "workspace", title: p.name,
      origin: "workshop", revision: p.updatedAt, updated: p.updatedAt,
      text: [p.audience, p.voice, p.cta, p.notes].filter(Boolean).join("\n\n") });
    if (p && wants("knowledge")) for (const f of await workspaceKnowledge(p)) {
      items.push({ id: "knowledge:" + f.id, kind: "knowledge", title: f.title || f.name, source: f.name,
        text: f.text, reason: f.about, tags: f.uses, revision: f.addedAt, updated: f.addedAt, origin: "workshop" });
    }
  }
  if (!kind || !["skill", "workspace", "knowledge", "rule"].includes(kind))
    items.push(...savedReferences(scope, undefined, allRevisions).filter(x => wants(x.kind)));
  return items;
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export async function contextCatalog(user: SessionUser, scope: Scope) {
  const server = computerKey().id;
  const account = digest(JSON.stringify([server, scope.username]));
  const workspace = scope.workspace;
  const shared = new Set((workspace ? await listWorkspaceSkills(workspace) : []).map(s => "skill:" + s.id));
  const skills = (await contextItems(user, scope, "skill")).map(item => ({
    ...item, digest: digest(item.text ?? ""),
    owner: item.origin === "video" ? "video" as const : shared.has(item.id) ? "workspace" as const : "personal" as const,
  }));
  const revision = digest(JSON.stringify([account, workspace, skills]));
  return { account, workspace, server, revision, skills };
}

function number(value: string | undefined, fallback: number, min = 0) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min) throw new ReferenceError("Check the requested number or offset.");
  return n;
}

export function contextApp(call: (path: string, init: RequestInit) => Promise<Response>) {
  const contextApp = new Hono<{ Variables: Vars }>();

  contextApp.onError((e, c) => {
    if (e instanceof ReferenceError) return c.json({ error: e.message }, e.status);
    throw e;
  });

  contextApp.use("*", async (c, next) => {
    const user = c.get("user");
    const authorization = c.req.header("authorization");
    const turn = jobTurn(authorization);
    if (user.role === "visitor" || (authorization?.startsWith("Bearer ctj_") && (!turn || unattended(user.username, turn)))) return c.json({ error: "Personal context is unavailable." }, 403);
    const scoped = workspaceScope.getStore()?.id;
    const asked = c.req.query("workspace") || scoped;
    const workspace = asked ? await explicitWorkspaceId(user, asked) : await currentWorkspaceId(user);
    if ((scoped && scoped !== asked) || (asked && !workspace)) return c.json({ error: "Workspace not found." }, 404);
    c.set("contextScope", { username: user.username, workspace: workspace ?? "" });
    return workspace ? workspaceScope.run({ ...workspaceScope.getStore(), id: workspace }, next) : next();
  });

  contextApp.get("/catalog", async c => {
    const catalog = await contextCatalog(c.get("user"), c.get("contextScope"));
    const etag = '"' + catalog.revision + '"';
    c.header("ETag", etag);
    c.header("Cache-Control", "private, no-cache");
    if (c.req.header("if-none-match") === etag) return c.body(null, 304);
    return c.json(catalog);
  });

  contextApp.get("/", async c => {
    const query = c.req.query();
    const { q, kind, offset, limit, production, related, source, from_s, to_s, mode, order } = query;
    if ((mode && !["ranked", "lexical", "literal"].includes(mode)) || (order && !["relevance", "oldest", "newest"].includes(order)))
      throw new ReferenceError("Check the search mode or order.");
    const from = from_s == null ? 0 : Number(from_s);
    const to = to_s == null ? Infinity : Number(to_s);
    if (!Number.isFinite(from) || from < 0 || to <= from || (to_s != null && !Number.isFinite(to)))
      throw new ReferenceError("Give an increasing range in seconds.");
    const overlaps = (x: ContextItem) => {
      if (from_s == null && to_s == null) return true;
      const start = x.start_s ?? 0;
      return (x.start_s != null || x.end_s != null) && start < to && (x.end_s == null ? start >= from : x.end_s > from);
    };
    const scope = c.get("contextScope");
    const items = await contextItems(c.get("user"), scope, kind, query.all_revisions === "true");
    const keys = ["production_id", "edit_id", "review_id", "workshop_id"] as const;
    const results = items.filter(x => overlaps(x) && (!source || source === x.source) &&
      (!query.tag || x.tags?.includes(query.tag)) &&
      (!production || x.production === production || x.aliases?.includes(production)) &&
      keys.every(key => !query[key] || query[key] === x[key]) &&
      (!query.version_id || query.version_id === mediaVersion(x)) &&
      (!query.sha256 || query.sha256.toLowerCase() === mediaDigest(x)) &&
      ((!related && !query.relation) || (related && !query.relation && x.related?.includes(related)) ||
        x.relations?.some(link => (!related || link.id === related) && (!query.relation || link.type === query.relation))));
    return c.json(searchContext(results, q ?? "", number(offset, 0), number(limit, 25, 1), scope.workspace, mode, order, scope.username));
  });

  // One portable batch. A link outside the selection retains its original ID.
  // Revisions from a different store are provenance, not revisions of the new copy.
  contextApp.on(["GET", "POST"], "/export", async c => {
    const scope = c.get("contextScope");
    const input: unknown = c.req.method === "POST" ? await c.req.json().catch(() => null) : (c.req.queries("id") ?? []);
    if (!Array.isArray(input) || input.some(id => typeof id !== "string" || !id)) throw new ReferenceError("Give an array of reference IDs.");
    const ids = new Set<string>(input);
    const revision = number(c.req.query("revision"), 0, 1);
    if (revision && ids.size !== 1) throw new ReferenceError("Select one reference for a specific revision.");
    const production = c.req.query("production_id");
    if (!ids.size && !production) throw new ReferenceError("Select references or a production.");
    const items = revision ? savedReferences(scope, input[0]).filter(x => x.revision === revision) : savedReferences(scope);
    const selected = items.filter(x => (!ids.size || ids.has(x.id)) && (!production || production === x.production_id));
    if (ids.size && ids.size !== selected.length) return c.json({ error: "A selected reference is no longer available." }, 404);
    const parts = new Map(selected.map(item => [item.id, item.revision]));
    const link = (id: string) => parts.has(id) ? "@" + id : id;
    const records = [];
    for (const item of selected.sort((a,b) => a.id.localeCompare(b.id))) {
      const attachment = await availableAttachment(scope, item);
      // Import accepts identity, never a claim that the bytes are available in the destination.
      records.push({ ...item, event_id: undefined, part_id: item.id, attachment,
        version_id: mediaVersion(item) ?? attachment?.version_id,
        sha256: item.sha256 ?? item.attachment?.sha256 ?? attachment?.sha256,
        related: item.related?.map(link),
        relations: item.relations?.map(r => {
          if (!parts.has(r.id) || (r.revision != null && parts.get(r.id) !== r.revision)) return r;
          return { ...r, id: link(r.id), revision: r.revision == null ? undefined : 1, original_revision: r.revision };
        }),
      });
    }
    c.header("Cache-Control", "private, no-store");
    return c.json(records);
  });

  contextApp.get("/:id/image", c => {
    const image = savedPicture(c.get("contextScope"), c.req.param("id"));
    if (!image) return c.json({ error: "No saved picture." }, 404);
    return c.body(Buffer.from(image.bytes), 200, { "content-type": image.mime, "cache-control": "private, no-store", "x-content-type-options": "nosniff" });
  });

  contextApp.get("/:id", async c => {
    const scope = c.get("contextScope");
    const id = c.req.param("id");
    const { revision, offset, length } = c.req.query();
    const history = id.includes(":")
      ? (await contextItems(c.get("user"), scope, id.split(":")[0])).filter(s => s.id === id)
      : savedReferences(scope, id);
    const target = revision == null ? history[0] : history.find(x => x.revision === number(revision, 0));
    if (!target) return c.json({ error: "No such item in this workspace." }, 404);
    if (target.kind === "skill" && c.req.query("format") === "markdown") return c.json(skillMarkdown(target));
    const start = number(offset, 0), text = target.text ?? "";
    const end = start + number(length, text.length, 1);
    const query = c.req.query();
    const links = query.history === "true" || query.history === "related"
      ? await linkedHistory(target, scope, query, path => call(path, { headers: c.req.raw.headers }),
        kind => contextItems(c.get("user"), scope, kind)) : undefined;
    return c.json({ ...target, attachment: await availableAttachment(scope, target), history: links,
      text: text.slice(start, end), workspace: scope.workspace || null,
      revisions: history.map(i => i.revision), offset: start, ...(end < text.length && { next_offset: end }) });
  });

  contextApp.post("/from-chats", async c => {
    const scope = c.get("contextScope");
    const belongs = await inProjectOf(c.get("user"), scope.workspace);
    return c.json(importChatReferences(scope, belongs ?? (id => (id ?? "") === scope.workspace)));
  });

  contextApp.post("/", async c => {
    const input: unknown = await c.req.json().catch(() => null);
    const rows = (Array.isArray(input) ? input : [input]).map(parseReference);
    // Whole-file imports are repeatable. An intentional new observation uses a new event ID.
    let key = c.req.header("idempotency-key")?.trim() || c.req.query("event_id")?.trim() || undefined;
    if (!key && Array.isArray(input) && rows.some(row => !row.event_id)) {
      const batch = "import:" + digest(JSON.stringify(rows));
      if (rows.every(row => !row.event_id)) key = batch;
      else for (const row of rows) row.event_id ??= batch;
    }
    const capturedAt = c.req.header("x-ct-captured-at");
    const dryRun = c.req.query("dry_run") === "true";
    const saved = keepReferences(c.get("contextScope"), rows, undefined, undefined, undefined, key, dryRun,
      capturedAt == null ? undefined : number(capturedAt, 0));
    return c.json({ saved, dry_run: dryRun, event_id: key }, dryRun ? 200 : 201);
  });
  contextApp.put("/:id", async c => {
    const body = await c.req.json().catch(() => null);
    const [saved] = keepReferences(c.get("contextScope"), [parseReference(body)], { id: c.req.param("id"), revision: body.revision });
    return c.json(saved);
  });
  contextApp.delete("/:id", c => {
    const removed = removeReference(c.get("contextScope"), c.req.param("id"), number(c.req.query("revision"), 0, 1));
    return removed ? c.json({ removed }) : c.json({ error: "Reference changed or no longer available." }, 409);
  });
  return contextApp;
}
