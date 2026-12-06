// Neutral fallback tone guidance for workspaces with no prior published posts yet.
// Derives tone, register, and language from the workspace brief, knowledge files, and author's message
// rather than injecting hardcoded English niche examples.

export const PLAIN_VOICE =
  "No prior posts from this workspace are available yet. Derive the tone, register, pacing, and language directly from the workspace brief, its knowledge files, and the author's own words. Write naturally and concretely for the target reader without filler or generic marketing clichés.";

export function neutralVoiceGuidance(opts?: {
  workspaceName?: string;
  voice?: string;
  audience?: string;
  languages?: string[];
  kind?: string;
}): string {
  const details: string[] = [];
  if (opts?.workspaceName?.trim()) details.push(`Workspace: ${opts.workspaceName.trim()}.`);
  if (opts?.voice?.trim()) details.push(`Stated voice: ${opts.voice.trim()}.`);
  if (opts?.audience?.trim()) details.push(`Target audience: ${opts.audience.trim()}.`);
  if (opts?.languages?.length) details.push(`Workspace languages: ${opts.languages.join(", ")}.`);
  if (opts?.kind?.trim()) details.push(`Format: ${opts.kind.trim()}.`);
  return details.length ? `${PLAIN_VOICE}\n${details.join(" ")}` : PLAIN_VOICE;
}

