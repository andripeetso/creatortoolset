import { ask, noul, yes } from "../jev";
import type { Document, Rule } from "./types";

/**
 * After a workshop turn edits the draft, Jev checks it against the rules
 * the document runs under, one yes/no each, in one request. Only clear
 * breaks come back as flags; nothing is blocked.
 */

export interface RuleFlag {
  /** Rule id. */
  id: string;
  name: string;
  /** Jev's probability that the draft breaks it, 0–1. */
  p: number;
}

/** A flag needs at least this probability: only clear breaks. */
export const FLAG_MIN = 0.85;
/** Rules checked per turn. */
const MAX_RULES = 24;

function draftText(doc: Document): string {
  const parts: string[] = [];
  if (doc.hooks?.length) parts.push(`Opening options:\n${doc.hooks.map((h) => `- ${h.text}`).join("\n")}`);
  parts.push(`Piece:\n${doc.blocks.map((b) => b.text).join("\n")}`);
  return parts.join("\n\n").slice(0, 8000);
}

export async function checkDraft(
  key: string,
  doc: Document,
  rules: Rule[],
  signal?: AbortSignal,
): Promise<RuleFlag[]> {
  const active = rules.filter((r) => r.text.trim()).slice(0, MAX_RULES);
  if (!active.length) return [];
  const questions: Record<string, ReturnType<typeof noul>> = {};
  active.forEach((r, i) => {
    // the rule is the requirement; taste and style choices are not breaks
    questions[`rule${i}`] = noul(
      `Does the draft clearly break this writing rule? Answer yes only for a clear break of what the rule requires, not for a matter of taste or a borderline case.\nRule: ${r.text.slice(0, 800)}`,
    );
  });
  const answers = await ask(key, { draft: draftText(doc) }, questions, signal, "Content Workshop: rules");
  const flags: RuleFlag[] = [];
  active.forEach((r, i) => {
    const p = yes(answers[`rule${i}`]);
    if (p >= FLAG_MIN) flags.push({ id: r.id, name: r.name, p });
  });
  return flags.sort((a, b) => b.p - a.p);
}
