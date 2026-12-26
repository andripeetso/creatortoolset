// The local projection and Skills over MCP use identical names and bytes.
import { createHash } from "node:crypto";

export function skillName(skill) {
  const slug = skill.title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").slice(0, 44).replace(/^-|-$/g, "");
  return "ct-" + (slug || "skill") + "-" + createHash("sha256").update(skill.id).digest("hex").slice(0, 12);
}

export function skillMarkdown(skill) {
  const name = skillName(skill);
  const description = skill.title + (skill.reason ? " — " + skill.reason : "");
  return {
    frontmatter: { name, description },
    text: `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${skill.text}\n`,
  };
}
