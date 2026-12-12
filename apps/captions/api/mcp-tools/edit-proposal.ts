import type { AssistantMessage } from "../../contracts/assistant";
import { ToolError, type Args, type ToolDef } from "./types";

/** The same text and answer buttons work in the dock and on the phone. */
export const editProposalTool: ToolDef = {
  name: "present_edit_plan",
  description: "Show a large video's plan and end this turn for feedback before production. Give two or three distinct looks, recommended first, or one if the user already picked. Approval covers the sample alone.",
  inputSchema: {
    type: "object",
    properties: {
      story: { type: "string", description: "Story, script order and estimated or measured runtime. Flag any mismatch." },
      reference: { type: "string", description: "What you saw at specific moments in the reference and what to borrow. If unavailable, say so and offer to analyze one." },
      coverage: { type: "string", description: "What the footage supports, missing scenes and how to source them." },
      sample: { type: "string", description: "Exact first sequence, duration and what the viewer will see and hear." },
      looks: {
        type: "array", minItems: 1, maxItems: 3,
        items: {
          type: "object",
          properties: {
            name: { type: "string", description: "Short button label." },
            treatment: { type: "string", description: "How the same shot would look, move and sound." },
          },
          required: ["name", "treatment"],
        },
      },
    },
    required: ["story", "reference", "coverage", "sample", "looks"],
  },
};

const REVISE = "Revise the plan";
const line = (value: unknown, field: string) => {
  if (typeof value !== "string" || !value.trim()) throw new ToolError(`Give the plan's ${field}.`);
  return value.trim().replace(/\s+/g, " ");
};

export function editProposal(args: Args) {
  if (!Array.isArray(args.looks) || !args.looks.length || args.looks.length > 3) throw new ToolError("Give one to three looks for the same sample.");
  const looks = args.looks.map((look) => ({
    name: line(look?.name, "look name"),
    treatment: line(look?.treatment, "visual treatment"),
  }));
  const choices = looks.map((look) => `Approve sample · ${look.name}`);
  if (new Set(choices.map((c) => c.toLowerCase())).size !== choices.length) throw new ToolError("Give each look a distinct name.");
  const text = [
    `**Edit plan**\n\n${line(args.story, "story")}`,
    `**Reference**\n\n${line(args.reference, "reference notes")}`,
    `**Footage**\n\n${line(args.coverage, "footage needs")}`,
    `**First sample**\n\n${line(args.sample, "sample")}`,
    ...looks.map(({ name, treatment }, i) => `**${name}${i === 0 && looks.length > 1 ? " (recommended)" : ""}** — ${treatment}`),
    "Choose a look here or in your own words to approve just the sample. You can also suggest changes to the plan. We’ll review the sample before making the full cut.",
  ].join("\n\n");
  return { text, choices: [...choices, REVISE], editPlan: true as const };
}

/** Only a direct human response to the current proposal selects a look. A
 * resumed provider session may have never seen the server-rendered plan. */
export function editProposalReply(messages: AssistantMessage[], newest?: AssistantMessage): string {
  if (!newest || newest.internal || newest.task || newest.woke || newest.resumeOf) return "";
  const index = messages.findIndex((m) => m.id === newest.id);
  const plan = messages[index - 1];
  if (!plan?.editPlan || plan.status !== "done") return "";
  const approved = newest.text !== REVISE && plan.choices?.includes(newest.text);
  const decision = approved
    ? "The creator chose the look in their last message. Make only the proposed sample and show it for review. Do not start the full cut."
    : newest.text === REVISE
      ? "The creator wants changes. Ask what to revise before making anything."
      : "A clear choice of a look in the creator's own words approves only the sample, including their refinements. Keep their source folders, desired intensity and exclusions. For comments or a new reference alone, re-present the revised plan before cutting. Answer questions or unrelated requests normally.";
  return `Previous edit plan shown in this chat:\n${plan.text}\n\n${decision}`;
}
