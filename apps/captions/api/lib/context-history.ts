import type { ContextItem } from "../../contracts/creative-context";
import { mediaDigest, mediaVersion, ReferenceError, savedReferences, type Scope } from "./creative-references";

type LinkedProject = { projectId?: string; name?: string; title?: string; feedback?: unknown[]; brief?: string; query?: string; status?: string };

/** Read only explicitly linked objects, as the caller. A production label is not an identity.
 * Review folders, Workshop projects, editor edits and local masters have separate clocks and IDs. */
export async function linkedHistory(target: ContextItem, scope: Scope, query: Record<string, string>,
  get: (path: string) => Promise<Response>, live: (kind: string) => Promise<ContextItem[]>) {
  const offset = Number(query.history_offset ?? 0), limit = Number(query.history_limit ?? 25);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit <= 0)
    throw new ReferenceError("Give a non-negative history offset and positive limit.");
  const ids = new Set(target.related);
  const revisions = new Map<string, Set<number>>();
  for (const link of target.relations ?? []) {
    if (link.revision == null) ids.add(link.id);
    else {
      const pins = revisions.get(link.id) ?? new Set();
      pins.add(link.revision);
      revisions.set(link.id, pins);
    }
  }
  // Resolve only the live collections named by the caller, under the same permissions as context_get.
  const requested = new Set([...ids, ...revisions.keys()]);
  const items = savedReferences(scope, undefined, revisions.size > 0);
  const kinds = new Set([...requested].filter(id => id.includes(":")).map(id => id.split(":")[0]));
  for (const kind of kinds) {
    if (!["skill", "rule", "workspace", "knowledge", "observation"].includes(kind)) continue;
    for (const item of await live(kind)) if (requested.has(item.id) && item.id.includes(":")) items.push(item);
  }

  // Historical reads are newest first per ID. Only named pins can surface an older revision.
  const seen = new Set<string>();
  const version = mediaVersion(target), digest = mediaDigest(target);
  const linked = items.flatMap(item => {
    const pins = revisions.get(item.id);
    const pinned = pins?.delete(item.revision);
    const current = !seen.has(item.id);
    seen.add(item.id);
    if ((!current && !pinned) || (item.id === target.id && !pinned)) return [];
    const incoming = item.relations?.filter(r => r.id === target.id && (r.revision == null || r.revision === target.revision)) ?? [];
    const direct = pinned || (current && (ids.has(item.id) || item.related?.includes(target.id) || incoming.length > 0));
    if (!direct && pins) return [];
    const shared: string[] = (["production_id", "workshop_id", "edit_id", "review_id"] as const)
      .filter(key => target[key] && target[key] === item[key]);
    if (version && version === mediaVersion(item)) shared.push("version_id");
    if (digest && digest === mediaDigest(item)) shared.push("sha256");
    if (!direct && !shared.length) return [];
    const { id, title, revision, kind, observed_at, updated, source, start_s, end_s } = item;
    return [{ id, title, revision, kind, observed_at, updated, source, start_s, end_s, direct: !!direct, shared, incoming }];
  }).sort((a,b) => Number(b.direct) - Number(a.direct) || (b.observed_at ?? b.updated) - (a.observed_at ?? a.updated) || a.id.localeCompare(b.id));
  const unavailable = [...requested].filter(id => !seen.has(id) || revisions.get(id)?.size);
  const page = <T>(rows: T[]) => ({ total: rows.length, items: rows.slice(offset, offset + limit),
    ...(offset + limit < rows.length && { next_offset: offset + limit }) });
  const related = page(linked);
  if (query.history === "related") return { related, unavailable };

  async function read<T>(id: string, route: string, workspaceCheck: (item: T) => boolean) {
    if (/^[a-z0-9_-]+$/i.test(id)) {
      const response = await get(route);
      if (response.ok) {
        const item = await response.json() as T;
        if (workspaceCheck(item)) return item;
      }
    }
    unavailable.push(id);
  }
  const here = (item: LinkedProject) => (item.projectId ?? "") === scope.workspace;
  const edit = target.edit_id && await read<LinkedProject>(target.edit_id, "/api/editor/" + target.edit_id, here);
  const project = target.workshop_id && await read<LinkedProject>(target.workshop_id, "/api/workshop/sessions/" + target.workshop_id, here);
  const review = target.review_id && await read<{ versions: unknown[]; approval?: unknown; notes: unknown[];
    notes_total: number; notes_next_offset?: number }>(target.review_id,
    "/api/review/assets/" + target.review_id + "/production?trace=true&notes_offset=" + offset + "&notes_limit=" + limit, () => true);
  return {
    related, unavailable,
    edit: edit ? { id: target.edit_id, name: edit.name, brief: edit.brief, feedback: page(edit.feedback ?? []) } : undefined,
    workshop: project ? { id: target.workshop_id, title: project.title, brief: project.query, status: project.status } : undefined,
    review: review ? { id: target.review_id, approval: review.approval, versions: review.versions, notes: { total: review.notes_total, items: review.notes, next_offset: review.notes_next_offset } } : undefined,
    basis: "Links are declared. Shared identifiers suggest material to inspect. Live feedback and approval describe their own versions today. Recorded responses do not verify a correction.",
  };
}
