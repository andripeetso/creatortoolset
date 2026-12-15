import { str, type ToolModule } from "./types";

const draft = { name: str, when: str, body: str, reason: str };
const revision = { type: "integer", description: "revision from skill_read for an existing personal skill" };
const requested = [...Object.keys(draft), "quote"];

// All three writing tools stop at an editable card. Only the person can save it.
export const skillsTools: ToolModule = {
  defs: [
    {
      name: "skill_read",
      description: "One of the user's skills in full, by its name as your instructions list it. It is their reference material: use it where it fits what they asked.",
      inputSchema: { type: "object", properties: { name: str }, required: ["name"] },
      dockOnly: true,
    },
    {
      name: "skill_create",
      description: "When asked to save a reusable method, draft a personal Assistant skill for this workspace. Give the user's exact request as quote, when to use it, the full body and a short reason. A card asks them to save.",
      inputSchema: { type: "object", properties: { ...draft, quote: str }, required: requested },
      dockOnly: true,
    },
    {
      name: "skill_update",
      description: "When asked to change a personal skill, read it first. Draft the complete revised text under the same name, merging related guidance. Quote the user's request. The user reviews and saves.",
      inputSchema: { type: "object", properties: { ...draft, quote: str, revision }, required: [...requested, "revision"] },
      dockOnly: true,
    },
    {
      name: "skill_propose",
      description: "For opted-in video work, call with no arguments to see feedback on approved edits. Only for a recurring lesson, offer a concise principle for review with two exact quotes from different edits and a reason. Prefer revising a matching skill after reading it.",
      inputSchema: { type: "object", properties: { ...draft, revision, quotes: { type: "array", items: str } } },
      dockOnly: true,
    },
  ],
  handlers: {
    skill_create: (a, ctx) => ctx.json("/api/skills/drafts/create", "POST", a),
    skill_update: (a, ctx) => ctx.json("/api/skills/drafts/update", "POST", a),
    skill_propose: (a, ctx) => ctx.json("/api/skills/drafts/propose", "POST", a),
    skill_read: async (a, ctx) => ctx.json(`/api/skills/read?name=${encodeURIComponent(String(a.name ?? ""))}`),
  },
  steps: { skill_read: "Reading one of your skills", skill_create: "Drafting a personal skill", skill_update: "Drafting a skill update", skill_propose: "Checking feedback for a skill suggestion" },
};
