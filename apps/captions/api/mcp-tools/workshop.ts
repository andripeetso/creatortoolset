import { parseInstagramUrl } from "../lib/instagram/url";
import { parseYoutubeUrl } from "../lib/youtube/url";
import { PROJECT_COLORS } from "../lib/workshop/validate";
import { type Args, pick, str, ToolError, type ToolContext, type ToolModule } from "./types";

// The Content Workshop's tools that api/mcp.ts does not have yet: a session's sources, the current project, and a project's
// own settings.

type Source = { postId: string; addedAt: number; note?: string };
type Post = Args & { id: string; shortcode?: string; url?: string; input?: string };

const refs = (v: unknown): string[] => (Array.isArray(v) ? v : v == null ? [] : [v]).map((x) => String(x).trim()).filter(Boolean);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The code a post or reel link carries, as the Analyzer keeps it ("" when the text is no such link). */
function codeOf(link: string): string {
  try {
    const video = parseYoutubeUrl(link);
    if (video) return `yt-${video.videoId}`;
    const parsed = parseInstagramUrl(link);
    return parsed.kind === "post" ? parsed.shortcode : "";
  } catch {
    return "";
  }
}

/** The current workspace's context files (Workshop → Knowledge, or the workspace's own settings): the list, or one's text by lines. */
async function workspaceFiles(a: Args, ctx: ToolContext) {
  // the files as the workspace's AI is told of them: the owner's in a workspace given to this account, none it switched off
  const params = new URLSearchParams();
  const projectId =
    typeof a.project === "string" && a.project
      ? a.project
      : typeof a.projectId === "string" && a.projectId
        ? a.projectId
        : typeof a.workspaceId === "string" && a.workspaceId
          ? a.workspaceId
          : "";
  const sessionId =
    typeof a.session === "string" && a.session
      ? a.session
      : typeof a.sessionId === "string" && a.sessionId
        ? a.sessionId
        : "";
  if (projectId) params.set("projectId", projectId);
  else if (sessionId) params.set("sessionId", sessionId);
  const qs = params.size ? `?${params.toString()}` : "";
  const list = await ctx.json<Args[]>(`/api/workshop/context-files${qs}`);
  if (!a.file) return { files: list.map((s) => pick(s, ["id", "name", "title", "kind", "about", "uses", "sections", "status"])) };
  const s = list.find((x) => x.id === a.file || x.name === a.file);
  if (!s) throw new ToolError("No such file in this workspace: workspace_files with no file lists them.");
  const lines = (await (await ctx.api(`/api/workshop/context-files/${String(s.id)}/text${qs}`)).text()).split("\n");
  const from = Math.max(1, Math.floor(Number(a.from) || 1));
  // Note: 600 lines a call, a file's sections (in the list) say where to read next
  const to = Math.min(lines.length, Math.floor(Number(a.to) || from + 599), from + 599);
  return { id: s.id, title: s.title || s.name, lines: lines.length, from, to, text: lines.slice(from - 1, to).join("\n") };
}

const notSaved = (ref: string) => new ToolError(`${ref} is not in the Analyzer's library: instagram_save saves it there, then add it here.`);

async function sources(a: Args, ctx: ToolContext) {
  if (!a.session) throw new ToolError("Give the project's id.");
  const at = `/api/workshop/sessions/${String(a.session)}`;
  const read = () => ctx.json<{ sources: Source[]; posts: Post[] }>(at);
  let session = await read();
  const add = refs(a.add);
  const remove = refs(a.remove);
  if (add.length || remove.length) {
    const byLink = new Map<string, string | undefined>();
    const lookupByLink = async (ref: string): Promise<string | undefined> => {
      const key = codeOf(ref) || ref;
      if (!byLink.has(key)) {
        const [hit] = await ctx.json<Post[]>(`/api/instagram?shelf=all&link=${encodeURIComponent(ref)}`);
        byLink.set(key, hit?.id);
      }
      return byLink.get(key);
    };
    const out = new Set<string>();
    for (const ref of remove) {
      let id: string | undefined;
      if (UUID.test(ref)) {
        id = ref;
      } else {
        const code = codeOf(ref);
        id =
          session.posts.find((p) => (code && p.shortcode === code) || p.url === ref || p.input === ref)?.id ??
          (await lookupByLink(ref));
      }
      if (!id || !session.sources.some((s) => s.postId === id)) throw new ToolError(`${ref} is not one of this project's sources.`);
      out.add(id);
    }
    const kept = session.sources.filter((s) => !out.has(s.postId));
    for (const ref of add) {
      const id = UUID.test(ref)
        ? await ctx.api(`/api/instagram/${ref}`).then(() => ref, () => undefined)
        : await lookupByLink(ref);
      if (!id) throw notSaved(ref);
      // the order the page keeps: what is there stays where it is, with its note; a new one goes to the end
      if (!kept.some((s) => s.postId === id)) kept.push({ postId: id, addedAt: Date.now() });
    }
    await ctx.api(at, "PATCH", { sources: kept });
    session = await read();
  }
  const notes = new Map(session.sources.map((s) => [s.postId, s.note]));
  return {
    sources: session.posts.map((p) => {
      const handle = String((p.creator as Args | undefined)?.username ?? "");
      // description: the text under the post (the Analyzer stores it as the post's caption)
      return pick({ id: p.id, url: p.url, kind: p.kind, by: handle && `@${handle}`, description: String(p.caption ?? "").slice(0, 200), note: notes.get(p.id) }, ["id", "url", "kind", "by", "description", "note"]);
    }),
  };
}

/** A project's name, instructions, colour or language, as its form saves them; none named = the current project. */
async function projectUpdate(a: Args, ctx: ToolContext) {
  const id = a.project ? String(a.project) : (await ctx.json<{ currentProjectId: string | null }>("/api/workshop/workspace")).currentProjectId;
  if (!id) throw new ToolError("There is no workspace yet: give a workspace's id (workshop_projects lists them).");
  const body: Args = {};
  if (a.name !== undefined) body.name = a.name;
  // draft_from goes through the form's own Write it for me: the facts a writer needs and nothing on how to write, since
  // the writer takes the voice from the user's posts and rewrites. It reads what the form's press reads: the
  // instructions so far (kept), the workspace's saved context files and the lines kept in Memory
  const from = typeof a.draft_from === "string" ? a.draft_from.trim() : "";
  const was = from ? (await ctx.json<Args[]>("/api/workshop/projects")).find((p) => p.id === id) : undefined;
  const name = from && (a.name ?? was?.name);
  // a draft replaces the instructions whole: ones already written are asked about first (before the draft runs)
  if (from && String(was?.notes ?? "").trim()) await ctx.sure(`Replace "${String(was?.name ?? "the project")}"'s instructions with a new draft?`);
  // written by the caller itself: the form's own draft writes them instead (an account with no AI to draft keeps them)
  if (!from && typeof a.instructions === "string" && (await ctx.notTheirs([a.instructions], a.theirs))) {
    return { saved: false, answer: "These instructions aren't the user's own words: give what they said about the project as draft_from, and the project form's Write it for me writes the facts from it." };
  }
  const instructions = from ? (await ctx.json<{ notes: string }>("/api/workshop/projects/draft-notes", "POST", { name, text: String(was?.notes ?? ""), said: from, projectId: id })).notes : a.instructions;
  // the instructions are one text: the old audience, voice and CTA fields are folded into it, as the form does
  if (instructions !== undefined) Object.assign(body, { notes: instructions, audience: "", voice: "", cta: "" });
  if (a.color !== undefined) body.color = a.color;
  if (a.languages !== undefined) {
    body.languages = Array.isArray(a.languages) ? a.languages.map((l) => String(l).trim()).filter(Boolean) : [];
  } else if (a.language !== undefined) {
    body.languages = a.language ? [String(a.language).trim()] : [];
  }
  if (!Object.keys(body).length) throw new ToolError("Nothing to change: give name, instructions, draft_from, color, language, or languages.");
  const next = await ctx.json<Args>(`/api/workshop/projects/${encodeURIComponent(id)}`, "PATCH", body);
  return { project: pick({ ...next, instructions: next.notes }, ["id", "name", "instructions", "color", "languages"]) };
}

export const workshopTools: ToolModule = {
  defs: [
    {
      name: "workshop_sources",
      description: "A Workshop project's sources (the API calls them a session's): the posts from the Analyzer's library its writer reads. With only the session it lists them; add and remove take posts by library id or by their link.",
      inputSchema: { type: "object", properties: { session: str, add: { type: "array", items: str }, remove: { type: "array", items: str } }, required: ["session"] },
    },
    {
      name: "workspace_files",
      description: "A workspace's context files (brand docs, guides, research the user added for its AI): defaults to the current workspace, or pass project (workspace id) or session (piece's session id) to read another authorized workspace without switching. With no file, each one's id, title, what it is, what it answers and its parts by line; with file (id or name), its text, from/to lines (600 at most a call).",
      inputSchema: { type: "object", properties: { file: str, from: { type: "integer" }, to: { type: "integer" }, project: str, session: str } },
    },
    {
      name: "workshop_set_project",
      description: "Switch the Workshop's current workspace (its id from workshop_projects; the API calls workspaces projects): new Workshop projects start in it, and the app opens in it next time. A window that is open stays in its own workspace.",
      inputSchema: { type: "object", properties: { project: str }, required: ["project"] },
    },
    {
      name: "workshop_project_update",
      description:
        'Change a workspace (one brand; the API calls it a project): its name, its instructions (the text always in its prompt; this replaces it whole, so read it with workshop_projects first and keep what holds: the user\'s own words, or draft_from = what they gave about the workspace, written into facts as the form\'s Write it for me does), its colour, or the languages spoken in its videos (languages: list of two-letter codes, [] clears to the person\'s own; language: single code also accepted). Only what you give changes. No project (id) = the current workspace.',
      inputSchema: {
        type: "object",
        properties: { project: str, name: str, instructions: str, theirs: { type: "boolean", description: "instructions are the user's own words" }, draft_from: str, color: { type: "string", enum: [...PROJECT_COLORS] }, languages: { type: "array", items: str }, language: str },
      },
    },
  ],
  handlers: {
    workshop_sources: sources,
    workspace_files: workspaceFiles,
    workshop_project_update: projectUpdate,
    workshop_set_project: async (a, ctx) => {
      // the route reads an empty id as "no current project": never what switching means
      if (!a.project) throw new ToolError("Give the workspace's id: workshop_projects lists them.");
      const w = await ctx.json<{ currentProjectId: string | null; projects: Args[] }>("/api/workshop/workspace", "PATCH", { currentProjectId: a.project });
      return { current: pick(w.projects.find((p) => p.id === w.currentProjectId) ?? {}, ["id", "name"]) };
    },
  },
  steps: { workspace_files: "Reading the workspace's context", workshop_sources: "Going through the project's sources", workshop_set_project: "Switching the workspace", workshop_project_update: "Changing the workspace" },
};
