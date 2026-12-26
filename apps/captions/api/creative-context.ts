import { createHash } from "node:crypto";
import { configuredVideoSkill, videoFields, VIDEO_FIELDS, videoSkills } from "../contracts/video-skills";
import { Hono } from "hono";
import { placeOf } from "../contracts/skills";
import type { ContextItem, ContextPage } from "../contracts/creative-context";
import { type AuthVars, jobTurn } from "./auth";
import { inProjectOf } from "./lib/project-of";
import { importChatReferences, unattended } from "./assistant";
import { keepReferences, parseReference, ReferenceError, removeReference, savedPicture, savedReferences, type Scope } from "./lib/creative-references";
import { listMemory } from "./lib/memory";
import { listSkills, skillOn, videoSettings } from "./lib/skills";
import { getWorkspace } from "./lib/workshop/workspace";
import { workspaceKnowledge } from "./lib/workshop/context";
import { explicitWorkspaceId, currentWorkspaceId, workspaceScope } from "./lib/workspace-scope";
import { workspacePermissionsOf } from "./lib/workspaces";
import { mayUse, type SessionUser } from "./users";

type Vars = AuthVars & { contextScope: Scope };
export const contextApp = new Hono<{ Variables: Vars }>();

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

async function contextItems(user: SessionUser, scope: Scope, kind?: string): Promise<ContextItem[]> {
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
    for (const s of await listSkills(username, workspace)) {
      if (!skillOn(s, workspace)) continue;
      items.push({ id: "skill:" + s.id, kind: "skill", title: s.name, reason: s.when, text: s.body,
        revision: s.updatedAt, updated: s.updatedAt, origin: placeOf(s) });
    }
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
    items.push(...savedReferences(scope).filter(x => wants(x.kind)));
  return items;
}

const fold = (s: string) => s.normalize("NFKC").toLowerCase();
export function searchContext(items: ContextItem[], q: string, offset: number, limit: number, workspace: string): ContextPage {
  const query = fold(q.trim());
  const terms = [...new Set(query.split(/\s+/).filter(Boolean))];
  const ranked = items.flatMap(item => {
    const { id, title, origin, revision, updated, kind, production, source, start_s, end_s } = item;
    const detail = [item.quote, item.reason, item.outcome, item.text, source, production, ...(item.tags ?? [])].filter(Boolean).join("\n");
    const heading = fold(title);
    const body = fold(detail);
    let score = 0;
    if (query) {
      if (heading === query) score = 100;
      else if (heading.startsWith(query)) score = 45;
      else if (heading.includes(query)) score = 30;
      else if (body.includes(query)) score = 15;
    }
    let first = body.indexOf(query);
    for (const term of terms) {
      if (heading.includes(term)) score += 5;
      const at = body.indexOf(term);
      if (at >= 0) { score++; if (first < 0) first = at; }
    }
    if (terms.length && !score) return [];
    const start = Math.max(0, first - 75);
    const snippet = (start ? "…" : "") + detail.slice(start, start + 270).replace(/\s+/g, " ");
    return [{ score, hit: { id, title, kind, revision, updated, origin, production, source, start_s, end_s, snippet } }];
  }).sort((a, b) => b.score - a.score || b.hit.updated - a.hit.updated || a.hit.title.localeCompare(b.hit.title) || a.hit.id.localeCompare(b.hit.id));
  const next = offset + limit;
  return { workspace: workspace || null, total: ranked.length, hits: ranked.slice(offset, next).map(x => x.hit),
    ...(next < ranked.length && { next_offset: next }) };
}

function number(value: string | undefined, fallback: number, min = 0) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min) throw new ReferenceError("Check the requested number or offset.");
  return n;
}

contextApp.get("/", async c => {
  const { q, kind, offset, limit, production, related, source, from_s, to_s } = c.req.query();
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
  const items = await contextItems(c.get("user"), scope, kind);
  return c.json(searchContext(items.filter(x => overlaps(x) && (!source || source === x.source) && (!production || x.production === production) &&
    (!related || x.related?.includes(related))), q ?? "", number(offset, 0), number(limit, 25, 1), scope.workspace));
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
  const start = number(offset, 0), text = target.text ?? "";
  const end = start + number(length, text.length, 1);
  return c.json({ ...target, text: text.slice(start, end), workspace: scope.workspace || null,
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
  return c.json({ saved: keepReferences(c.get("contextScope"), rows) }, 201);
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
