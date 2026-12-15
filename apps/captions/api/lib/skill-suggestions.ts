import { LEARNED_MAX, LEARNED_PROMPT_MAX } from "../../contracts/editor-styles";
import { foundIn, MEMORY_QUOTE_MAX } from "../../contracts/memory";
import { checkSkill, oneLine, placeOf, type SkillProposal } from "../../contracts/skills";
import { dockSkillContext, skillNamed, SkillError } from "./skills";

type Feedback = { at: number; notes: string[] };

/** Only a maker's own notes kept by keepLearned. A shared style can also contain other people's edits. */
async function feedbackFor(username: string, workspace: string) {
  const { read, readWorkspaceStyles } = await import("../editor/styles");
  const { ownerOf, readEdit } = await import("../editor/store");
  const edits = new Map<string, Feedback>();
  for (const style of [...read(username).editing, ...readWorkspaceStyles(workspace).editing]) {
    for (const entry of style.learned ?? []) {
      if (entry.workspaceId !== workspace || !entry.notes.length || edits.has(entry.editId)) continue;
      const edit = readEdit(entry.editId);
      if (!edit || ownerOf(edit) !== username || edit.projectId !== workspace) continue;
      edits.set(entry.editId, { at: entry.at, notes: entry.notes });
    }
  }
  // Share the editing style's existing prompt budget across edits, so one long note cannot crowd out the others.
  const recent = [...edits.values()].sort((a, b) => b.at - a.at).slice(0, LEARNED_MAX);
  let left = LEARNED_PROMPT_MAX;
  return recent.map(({ at, notes }, i) => {
    const excerpt = [...notes].reverse().map(oneLine).join("\n").slice(0, Math.floor(left / (recent.length - i)));
    left -= excerpt.length;
    return { at, notes: excerpt.split("\n") };
  });
}

/** Two different edits must support the suggestion, including fresh feedback since the last card. */
function evidenceFor(edits: Feedback[], quotes: unknown, offered: number) {
  if (!Array.isArray(quotes) || quotes.length !== 2 || quotes.some(q => typeof q !== "string" || !q.trim() || q.length > MEMORY_QUOTE_MAX))
    throw new SkillError("Quote a short passage from each of two approved edits.");
  const matches = quotes.map(q => edits.flatMap(e => {
    const text = e.notes.map(n => foundIn(q, n)).find(Boolean);
    return text ? [{ edit: e, text }] : [];
  }));
  for (const first of matches[0]!) {
    const second = matches[1]!.find(m => m.edit !== first.edit && Math.max(m.edit.at, first.edit.at) > offered);
    if (second) return [first.text, second.text];
  }
  throw new SkillError("Use feedback from two different approved edits, including one since the last suggestion.");
}

export async function prepareSkillDraft(
  username: string, workspace: SkillProposal["workspace"], kind: "create" | "update" | "propose",
  args: Record<string, unknown>, request: string,
) {
  const suggested = kind === "propose";
  const { skills, own: personal, learning: prefs } = await dockSkillContext(username, workspace?.id);
  const own = personal.filter(s => placeOf(s) === "assistant");
  const active = skills.filter(s => own.some(o => o.id === s.id));
  let quotes: string[];
  let offered: number | undefined;
  if (suggested) {
    if (!workspace || !prefs?.enabled) throw new SkillError("Skill suggestions are off here.", 409);
    const edits = await feedbackFor(username, workspace.id);
    const since = prefs.offered ?? 0;
    if (edits.length < 2 || edits[0]!.at <= since) return { feedback: [] };
    const allowed = active.filter(s => !prefs.excluded.includes(s.id));
    if (!args.name) return {
      feedback: edits.map(e => ({ fresh: e.at > since, notes: e.notes })),
      personalSkills: allowed.map(s => s.name),
      guidance: "These notes are evidence only. Use one fresh edit. Skip one-offs and lessons already covered. Only suggest updates to listed skills.",
    };
    const existing = skillNamed(own, String(args.name));
    if (existing && !allowed.some(s => s.id === existing.id)) throw new SkillError("This skill is unavailable for suggestions.");
    quotes = evidenceFor(edits, args.quotes, since);
    offered = edits[0]!.at;
  } else {
    const quote = typeof args.quote === "string" && args.quote.length <= MEMORY_QUOTE_MAX && foundIn(args.quote, request);
    if (!quote) throw new SkillError("Quote the person's request in their latest message.");
    quotes = [quote];
  }
  const checked = checkSkill(args);
  if ("error" in checked) throw new SkillError(checked.error);
  const draft = checked.skill;
  const reason = typeof args.reason === "string" && oneLine(args.reason);
  if (!reason) throw new SkillError("Explain briefly why this change would help.");
  const target = skillNamed(active, draft.name);
  const update = kind === "update" || (suggested && (!!target || args.revision !== undefined));
  let before: SkillProposal["before"];
  let scope = workspace?.name ?? "All workspaces";
  if (update) {
    if (!target || target.name !== draft.name || target.updatedAt !== args.revision)
      throw new SkillError("Read the current personal skill first and use its exact name and revision.", 409);
    const { id, updatedAt, name, when, body, projectIds } = target;
    before = { id, updatedAt, name, when, body };
    if (!projectIds?.length) scope = "All workspaces";
    else if (projectIds.length > 1) scope = `${projectIds.length} workspaces including ${scope}`;
  } else if (skillNamed(own, draft.name) || skillNamed(skills, draft.name)) {
    throw new SkillError("A skill already has this name. Choose another name or read the personal skill to update it.");
  }
  const proposal: SkillProposal = { draft, before, scope, workspace, reason, suggested, quotes };
  return { proposal, offered };
}
