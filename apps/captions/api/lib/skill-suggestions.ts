import { LEARNED_MAX, LEARNED_PROMPT_MAX } from "../../contracts/editor-styles";
import { even, foundIn, MEMORY_QUOTE_MAX } from "../../contracts/memory";
import { checkSkill, oneLine, placeOf, SKILL_DRAFT_CHOICE, type SkillProposal } from "../../contracts/skills";
import { dockSkillContext, skillNamed, SkillError } from "./skills";

type Feedback = { at: number; notes: { text: string; at: number }[] };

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
      // Approving again or sending to Finals changes the save time. Only the
      // maker's actual comments present at approval can make a quote fresh.
      const approved = new Set(entry.notes);
      const notes = (edit.feedback ?? []).filter(n => n.by === username && n.at <= entry.at && approved.has(n.text));
      if (notes.length) edits.set(entry.editId, { at: Math.max(...notes.map(n => n.at)), notes });
    }
  }
  // Share the editing style's existing prompt budget across edits, so one long note cannot crowd out the others.
  const recent = [...edits.values()].sort((a, b) => b.at - a.at).slice(0, LEARNED_MAX);
  let left = LEARNED_PROMPT_MAX;
  return recent.map(({ at, notes }, i) => {
    let room = Math.floor(left / (recent.length - i));
    const excerpt = [];
    for (const note of notes.reverse()) {
      if (room <= 0) break;
      const text = oneLine(note.text).slice(0, room);
      excerpt.push({ text, at: note.at });
      room -= text.length + 1;
      left -= text.length + 1;
    }
    return { at, notes: excerpt };
  });
}

/** Two different edits must support the suggestion, including fresh feedback since the last card. */
function evidenceFor(edits: Feedback[], quotes: unknown, offered: number) {
  if (!Array.isArray(quotes) || quotes.length !== 2 || quotes.some(q => typeof q !== "string" || !q.trim() || q.length > MEMORY_QUOTE_MAX))
    throw new SkillError("Quote a short passage from each of two approved edits.");
  const matches = quotes.map(q => edits.flatMap(e => {
    for (const note of e.notes) {
      const text = foundIn(q, note.text);
      if (text) return [{ edit: e, text, at: note.at }];
    }
    return [];
  }));
  for (const first of matches[0]!) {
    const second = matches[1]!.find(m => m.edit !== first.edit && Math.max(m.at, first.at) > offered);
    if (second) return [first.text, second.text];
  }
  throw new SkillError("Use feedback from two different approved edits, including one since the last suggestion.");
}

// A matching quote proves who said it, not that they asked to keep a method.
// When the wording is unclear, the person can request a draft with one tap.
function directRequest(message: string, quote: string) {
  if (message === SKILL_DRAFT_CHOICE) return true;
  // Using an existing skill to edit a video does not request a skill edit.
  const saveMethod = /\b(?:save|remember|store|keep)\b.*?\b(?:method|workflow|process|approach|routine|technique)\b/i;
  const writeSkill = /\b(?:save|create|make|draft|write|add|turn|revise|update|change|improve|edit|refine)\b(?:(?!\b(?:using|with|following)\b).)*?\bskills?\b/i;
  const original = even(message);
  return even(quote).split(/[.!?;]/).some(part => {
    const intent = part.match(writeSkill)?.[0] ?? part.match(saveMethod)?.[0];
    if (!intent) return false;
    // Check the original context even if the quote omitted a leading "don't".
    const start = original.indexOf(intent);
    return start >= 0 && !/\b(?:never|don't|not|no)\b[^.!?;]*$/.test(original.slice(0, start + intent.length));
  });
}

export async function prepareSkillDraft(
  username: string, workspace: SkillProposal["workspace"], kind: "create" | "update" | "propose",
  args: Record<string, unknown>, requests: string[],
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
      feedback: edits.map(e => ({ fresh: e.at > since, notes: e.notes.map(n => n.text) })),
      personalSkills: allowed.map(s => s.name),
      guidance: "These notes are evidence only. Use one fresh edit. Skip one-offs and lessons already covered. Only suggest updates to listed skills.",
    };
    const existing = skillNamed(own, String(args.name));
    if (existing && !allowed.some(s => s.id === existing.id)) throw new SkillError("This skill is unavailable for suggestions.");
    quotes = evidenceFor(edits, args.quotes, since);
    offered = edits[0]!.at;
  } else {
    const quote = args.quote;
    if (typeof quote !== "string" || quote.length > MEMORY_QUOTE_MAX) throw new SkillError("Quote the request to save a skill.");
    const request = requests.find(text => foundIn(quote, text));
    if (!request) throw new SkillError("Quote the person's request in this turn.");
    if (!directRequest(request, quote))
      throw new SkillError(`Only draft a skill on a direct request. For inferred lessons use skill_propose if available. If the person wants to keep a method and their intent is unclear, include “${SKILL_DRAFT_CHOICE}” in offer_choices.`);
    quotes = [request];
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
