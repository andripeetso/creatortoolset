import { referenceKinds, relationTypes } from "../../contracts/creative-context";
import { type Args, str, ToolError, type ToolModule } from "./types";

const strings = { type: "array", items: str };
const links = { production_id: str, version_id: str, edit_id: str, workshop_id: str, review_id: str, sha256: str };
const record = {
  ...links, actor: str, selection: str, aliases: strings,
  observed_at: { type: "integer", minimum: 0, description: "When originally observed, in Unix milliseconds." },
  event_id: str, part_id: str,
  relations: { type: "array", items: { type: "object", required: ["type", "id"], properties: {
    type: { type: "string", enum: relationTypes }, id: str, revision: { type: "integer", minimum: 1 }, actor: str,
  } } },
  title: str, kind: { type: "string", enum: referenceKinds },
  source: { type: "string", description: "Original URL, file locator, media:versionId, or Review link. Stored without fetching." },
  text: str, quote: { type: "string", description: "Exact words, distinct from interpretation." },
  reason: str, outcome: str, production: str, tags: strings, related: { ...strings, description: "Context ids of related material." },
  start_s: { type: "number", minimum: 0 }, end_s: { type: "number", minimum: 0 },
};
const workspace = { type: "string", description: "Workspace id. Defaults to the current workspace." };
const positive = { type: "integer", minimum: 1 };
const offset = { type: "integer", minimum: 0 };
const filters = { ...links, tag: str, all_revisions: { type: "boolean", description: "Search earlier saved revisions too. Read a specific hit with its id and revision." }, relation: { type: "string", enum: relationTypes },
  mode: { type: "string", enum: ["ranked", "literal", "lexical"] },
  order: { type: "string", enum: ["relevance", "oldest", "newest"] }, q: str, production: str, related: str, workspace, offset, limit: positive, source: str,
  from_s: { type: "number", minimum: 0, description: "Include overlapping ranges and point notes at or after this second." },
  to_s: { type: "number", exclusiveMinimum: 0, description: "Exclusive end of the requested interval." } };
const search = { ...filters, kind: str };
const read = { history: { type: "boolean", description: "Include related records, live linked Review versions, approval and notes, edit feedback and Workshop brief." },
  history_offset: offset, history_limit: positive, id: str, workspace, revision: positive, offset, length: positive };
const schema = (properties: Args, ...required: string[]) => ({ type: "object", properties, required });
const kinds = { reference_search: "reference", decision_search: "decision", skill_search: "skill", truth_get: "truth" };
function path(a: Args, item = false) {
  const params = new URLSearchParams();
  for (const k of item ? Object.keys(read).filter(k => k !== "id") : Object.keys(search))
    if (a[k] != null) params.set(k, String(a[k]));
  if (item && (typeof a.id !== "string" || !/^[\w:.-]+$/.test(a.id) || /^\.+$/.test(a.id))) throw new ToolError("Give an id from context_search.");
  return "/api/context" + (item ? "/" + encodeURIComponent(String(a.id)) : "") + "?" + params;
}

export const creativeContextTools: ToolModule = {
  defs: [
    { name: "context_search", description: "Find current workspace instructions, skills, knowledge, rules, saved references, decisions, results and evidence across chats. Omit q to browse. Use related for backlinks, production_id for an exact project, mode literal for exact phrases or order oldest for chronology.", inputSchema: schema(search) },
    { name: "context_get", description: "Read original material by context id, including skill text, source, exact quote, related ids and available revisions. offset and length count characters.", inputSchema: schema(read, "id") },
    { name: "reference_add", description: "Keep a source or decision in this workspace with why it matters, scope and evidence. Include source, text or quote. Use entries for a repeatable batch, dry_run to preview it, event_id for retryable observations. Link a Review by review_id or a prior record via relations. Update by supplying the full record, id and current revision.", inputSchema: schema({ ...record, dry_run: { type: "boolean" }, id: str, revision: positive, workspace, entries: { type: "array", items: schema(record, "title") } }) },
    { name: "reference_inspect", description: "Open a saved reference with original material, use and provenance. Use the returned locator for authorized media or source inspection.", inputSchema: schema(read, "id") },
    { name: "reference_compare", description: "Read two saved items or versions together, including their sources, times and decisions.", inputSchema: schema({ ...read, other: str, other_revision: positive }, "id", "other") },
    ...Object.entries(kinds).map(([name, kind]) => ({ name, description: "Search this workspace for " + kind + " records. Use context_get for originals.", inputSchema: schema(filters) })),
  ],
  handlers: {
    context_search: (a, c) => c.json(path(a)),
    context_get: (a, c) => c.json(path(a, true)),
    reference_inspect: async (a, c) => {
      const item = await c.json(path(a, true));
      if (!item.imageSource || item.imageSource !== item.source) return item;
      try {
        const route = path({ id: a.id, workspace: a.workspace }, true).replace("?", "/image?");
        const response = await c.api(route);
        return { ...item, _images: [{ text: item.title, mimeType: response.headers.get("content-type"),
          jpeg: Buffer.from(await response.arrayBuffer()).toString("base64") }] };
      } catch (e) {
        return { ...item, image_unavailable: e instanceof Error ? e.message : "Original unavailable." };
      }
    },
    reference_compare: async (a, c) => ({
      left: await c.json(path(a, true)),
      right: await c.json(path({ ...a, id: a.other, revision: a.other_revision }, true)),
    }),
    reference_add: (a, c) => {
      if (a.id && a.entries) throw new ToolError("Update a single reference or add a batch.");
      if (a.id && a.dry_run) throw new ToolError("Import preview applies to new records only.");
      let route = path({ id: a.id, workspace: a.workspace }, a.id !== undefined);
      if (a.dry_run === true) route += "&dry_run=true";
      if (a.entries && a.event_id) route += "&event_id=" + encodeURIComponent(String(a.event_id));
      return c.json(route, a.id ? "PUT" : "POST", a.entries ?? a);
    },
    ...Object.fromEntries(Object.entries(kinds).map(([name, kind]) => [name, (a: Args, c: Parameters<ToolModule["handlers"][string]>[1]) => c.json(path({ ...a, kind }))])),
  },
  steps: { context_search: "Finding context", context_get: "Reading context", reference_add: "Saving a reference",
    reference_inspect: "Reading the original", reference_compare: "Comparing references", reference_search: "Finding references",
    decision_search: "Finding decisions", skill_search: "Finding skills", truth_get: "Finding recorded facts" },
};
