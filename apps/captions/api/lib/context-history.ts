import type { ContextItem } from "../../contracts/creative-context";
import { ReferenceError, savedReferences, type Scope } from "./creative-references";

type LinkedProject = { projectId?: string; name?: string; title?: string; feedback?: unknown[]; brief?: string; query?: string; status?: string };

/** Read only explicitly linked objects, as the caller. A production label is not an identity.
 * Review folders, Workshop projects, editor edits and local masters have separate clocks and IDs. */
export async function linkedHistory(target: ContextItem, scope: Scope, query: Record<string, string>, get: (path: string) => Promise<Response>) {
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
  // Historical reads are newest first per ID. Only named pins can surface an older revision.
  const seen = new Set<string>();
  const linked = savedReferences(scope, undefined, revisions.size > 0).flatMap(item => {
    if (item.id === target.id) return [];
    const pinned = revisions.get(item.id)?.has(item.revision);
    const current = !seen.has(item.id);
    seen.add(item.id);
    if (!current && !pinned) return [];
    const incoming = item.relations?.filter(r => r.id === target.id && (r.revision == null || r.revision === target.revision)) ?? [];
    const direct = pinned || (current && (ids.has(item.id) || item.related?.includes(target.id) || incoming.length > 0));
    if (!direct && revisions.has(item.id)) return [];
    const shared = (["production_id", "workshop_id", "edit_id", "review_id", "version_id", "sha256"] as const)
      .filter(key => target[key] && target[key] === item[key]);
    if (!direct && !shared.length) return [];
    const { id, title, revision, kind, observed_at, updated, source, start_s, end_s } = item;
    return [{ id, title, revision, kind, observed_at, updated, source, start_s, end_s, direct: !!direct, shared, incoming }];
  }).sort((a,b) => Number(b.direct) - Number(a.direct) || (b.observed_at ?? b.updated) - (a.observed_at ?? a.updated) || a.id.localeCompare(b.id));
  const unavailable: string[] = [];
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
  const review = target.review_id && await read<{versions: unknown[]; approval?: unknown; notes: unknown[]}>(
    target.review_id, "/api/review/assets/" + target.review_id + "/production?trace=true", () => true);
  const page = <T>(rows: T[]) => ({ total: rows.length, items: rows.slice(offset, offset + limit),
    ...(offset + limit < rows.length && { next_offset: offset + limit }) });
  return {
    related: page(linked), unavailable,
    edit: edit ? { id: target.edit_id, name: edit.name, brief: edit.brief, feedback: page(edit.feedback ?? []) } : undefined,
    workshop: project ? { id: target.workshop_id, title: project.title, brief: project.query, status: project.status } : undefined,
    review: review ? { id: target.review_id, approval: review.approval, versions: review.versions, notes: page(review.notes) } : undefined,
    basis: "Links are declared. Shared identifiers suggest material to inspect. Live feedback and approval describe their own versions today. Recorded responses do not verify a correction.",
  };
}
