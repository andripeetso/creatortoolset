import type { ContextItem } from "./creative-context";
export function skillName(skill: Pick<ContextItem, "id" | "title">): string;
export function skillMarkdown(skill: ContextItem): { frontmatter: { name: string; description: string }; text: string };
