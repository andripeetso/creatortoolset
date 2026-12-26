import { createHash } from "node:crypto";
import { skillMarkdown } from "../../contracts/skill-markdown.mjs";
import type { ContextItem } from "../../contracts/creative-context";
import type { Args } from "./types";

export const skillExtension = "io.modelcontextprotocol/skills";
export const privateResult = { resultType: "complete", ttlMs: 0, cacheScope: "private" };

/** All reads resolve current enablement through the same account and workspace as context_get. */
export function nativeSkills(catalog: { account: string; workspace: string; server: string; revision: string; skills: ContextItem[] }, method: string, params: Args) {
  const { account, workspace, server, revision, skills } = catalog;
  const scope = createHash("sha256").update(JSON.stringify([server, account, workspace])).digest("hex");
  function entry(skill: ContextItem) {
    const { frontmatter, text } = skillMarkdown(skill);
    const uri = `skill://${scope}/${frontmatter.name}/SKILL.md`;
    const digest = "sha256:" + createHash("sha256").update(text).digest("hex");
    const resources = [{ uri, digest, size: Buffer.byteLength(text) }];
    return { metadata: { uri, frontmatter, resources }, text };
  }
  if (method === "skills/list") {
    const offset = params.cursor === undefined ? 0 : Number(String(params.cursor).slice(revision.length + 1));
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > skills.length ||
        (params.cursor !== undefined && params.cursor !== revision + ":" + offset)) return null;
    const page = skills.slice(offset, offset + 50);
    const next = offset + page.length;
    return { ...privateResult, skills: page.map(s => entry(s).metadata),
      ...(next < skills.length && { nextCursor: revision + ":" + next }) };
  }
  for (const s of skills) {
    const { metadata, text } = entry(s);
    if (metadata.uri !== params.uri) continue;
    return method === "skills/get" ? { ...privateResult, skill: metadata }
      : { ...privateResult, contents: [{ uri: metadata.uri, mimeType: "text/markdown", text }] };
  }
  return null;
}
