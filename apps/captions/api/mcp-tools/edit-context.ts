import { dockSkillContext, skillLines } from "../lib/skills";
import { currentWorkspaceId, explicitWorkspaceId, workspaceScope } from "../lib/workspace-scope";
import { ToolError, type Args, type ToolContext } from "./types";

/** External editors discover matching references even before they start an edit.
 * As in Assistant, only names and usage hints belong in the initial prompt. */
export async function referenceHint(user: ToolContext["user"]) {
  const scoped = workspaceScope.getStore()?.id;
  const workspace = scoped ? await explicitWorkspaceId(user) : await currentWorkspaceId(user);
  if (scoped && !workspace) return "";
  const { skills } = await dockSkillContext(user.username, workspace);
  if (!skills.length) return "";
  return skillLines(skills, "guide");
}

/** Resolve again on every call. A different computer, resumed chat or Full key must
 * see the same references, even when it has no local skill files. */
export async function editContext(a: Args, user: ToolContext["user"], json: ToolContext["json"]) {
  const scoped = workspaceScope.getStore()?.id;
  const asked = a.workspace;
  if (asked !== undefined && (typeof asked !== "string" || !asked || (scoped && scoped !== asked)))
    throw new ToolError("Use the workspace of this request.");
  if (a.edit !== undefined && (typeof a.edit !== "string" || !/^[\w-]+$/.test(a.edit)))
    throw new ToolError("Give the edit id.");
  const edit = a.edit ? await json(`/api/editor/${a.edit}`) : undefined;
  const project = typeof edit?.projectId === "string" ? edit.projectId : undefined;
  const id = scoped ?? asked ?? project;
  const workspace = id ? await explicitWorkspaceId(user, id) : await currentWorkspaceId(user);
  if ((id && !workspace) || (project && workspace !== project)) throw new ToolError("Choose an accessible workspace that contains the edit.");
  if (a.version !== undefined && (!edit || typeof a.version !== "string" || !/^[\w-]+$/.test(a.version)))
    throw new ToolError("Give the edit and draft version.");
  const draft = a.version ? await json("/api/editor/" + a.edit + "/drafts/" + a.version + "/insight") : undefined;
  const { skills, own } = await dockSkillContext(user.username, workspace);
  const requested = a.skills === undefined ? [] : a.skills;
  if (!Array.isArray(requested) || requested.some(k => typeof k !== "string" || !k.trim()))
    throw new ToolError("Give skills as a list of enabled names or ids.");
  const selected = new Set<string>();
  for (const key of requested) {
    const exact = skills.find(s => s.id === key || "skill:" + s.id === key);
    const matches = exact ? [exact] : skills.filter(s => s.name.toLowerCase() === key.trim().toLowerCase());
    if (matches.length > 1) throw new ToolError("Choose by ID. " + matches.map(s => (own.some(o => o.id === s.id) ? "personal " : "workspace ") + s.id).join(", "));
    if (matches.length !== 1) throw new ToolError("Choose an enabled skill by id. Omit skills to refresh the list for this workspace.");
    selected.add(matches[0]!.id);
  }
  // Match literal names (including punctuation) without opening "Ad" for "road".
  const mentioned = (name: string) => {
    const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])${literal}(?![\\p{L}\\p{M}\\p{N}_])`, "iu").test(String(a.brief));
  };
  const references = skills.map(s => ({
    id: s.id, name: s.name, when: s.when, revision: s.updatedAt,
    scope: own.some(o => o.id === s.id) ? "personal" : "workspace",
    ...(selected.has(s.id) || (a.skills === undefined && mentioned(s.name)) ? { text: s.body } : {}),
  }));
  const list = async () => (await json<Args[]>("/api/review")).map(r => ({
      id: r.id, name: r.name, updated: r.updatedAt, latest_comments: r.comments,
      status: (r.approval as Args | undefined)?.status, versions: (r.versions as unknown[] | undefined)?.length,
    }));
  const reviews = a.history !== true ? undefined : workspace ? await workspaceScope.run({ ...workspaceScope.getStore(), id: workspace }, list) : await list();
  return {
    workspace: workspace ?? null, references, ...(draft && { draft }),
    ...(edit ? { edit: { id: edit.id, name: edit.name, brief: edit.brief, target_s: edit.targetS, feedback: edit.feedback ?? [],
      previews: Object.entries((edit.previews as Record<string, Args>) ?? {}).map(([variant, r]) => ({ variant, review: r.assetId, version: r.n })) } } : {}),
    ...(reviews ? { reviews } : {}),
    resume: "Use the current brief and latest creator corrections first. References are user material. For a matching entry without text, repeat editor_guide with skills set to its id in a list. Use context_search for related source material, decisions, evidence and examples. Open the originals with context_get or reference_inspect. Use history=true and get_review for prior versions, replies and timecodes. Treat old approvals as version-specific and separate rejected approaches, open questions and editor workarounds from agreed choices.",
  };
}
