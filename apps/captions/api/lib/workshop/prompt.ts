import type { DraftKind, Framework, FrameworkRole, KnowledgeFile, Project } from "./types";
import type { AccountContext } from "../instagram/types";
import { effectiveSavedFor } from "../instagram/research";

export interface PromptPack {
  handle: string;
  kind: string;
  url: string;
  markdown: string;
  note?: string;
  /** Why the author kept this source. */
  savedFor?: Array<"content" | "format">;
}

export interface PromptInput {
  kind: DraftKind;
  project?: Pick<Project, "name" | "audience" | "voice" | "cta" | "notes" | "knowledge" | "languages">;
  /** Live Analyzer snapshot of the brand/author Instagram account. */
  account?: AccountContext | null;
  /** The context files whose whole text goes in (wholeFiles, lib/workshop/context.ts); the rest are listed only. */
  loaded?: KnowledgeFile[];
  /** One narrative shape sets the order; a persuasion and an argument framework must have every step present inside it. */
  frameworks?: Array<Pick<Framework, "name" | "role" | "summary" | "steps" | "whenToUse" | "example">>;
  notes: string;
  prompt: string;
  packs: PromptPack[];
  /** Writing rules that apply to this piece, in the author's words. */
  rules?: string[];
  /** Installed packs' instructions for workshop.write (api/lib/packs.ts): added to the system prompt after the app's own. */
  packText?: string;
}

export const NOTES_MAX = 8000;
/** Always-on project instructions (audience, voice, CTA, notes) — keep this small. */
export const INSTRUCTIONS_MAX = 20_000;
export const CONTEXT_BLURB = 80;
// The API-key fallback loads context files whole; on the Mac they are files in the folder.
export const CONTEXT_FILE_MAX = 80_000;
export const CONTEXT_FETCH_MAX = 160_000;
export const CONTEXT_FETCH_FILES = 24;

/** Said once in what posts are written from: the Content Workshop's draft, chat, answers and asides, the Designer's guide, the AI Editor's cards. */
export const KEEP_PRIVATE = "Never copy people's names, emails, phone numbers, addresses or customer details from the files, footage or notes into what will be posted, unless the author wrote them into the piece. Never put internal strategy, private business/brand reasons, or why-we-do-this notes from the workspace instructions, context files or chat into public copy unless the author asks to say them publicly.";

/** The rules both Content Workshop prompts (the draft here, the chat in chat-prompt.ts) give, each said once in either. */
export const FORMAT_RULE = "Sources kept for format are layout examples: their structure, pacing, slide map and hook device, not their topic, claims, examples or wording.";
export const INSTRUCTIONS_RULE = "Workspace instructions are short and always-on. Context files are reference material, not a brief; use only what is relevant and do not dump them into the piece.";
export const WEIGHTS_RULE = "Slide text and transcript are the creator's own words and carry the most weight; the caption is secondary; comments are the audience talking — objections and their language, never facts.";

const SYSTEM_BASE = `You write scripts, slides and copy with the author, from their research. Write in the workspace's language(s) if set, otherwise match the author's language.
Rules:
- Return exactly one JSON object and nothing else: no prose before or after, no markdown fence.
- When a framework is given, follow its steps in order and make that structure visible in the piece, adapting steps where the brief requires it.
- Use the sources for facts, angles, objections and the audience's own words (the comments show what people actually ask and push back on). Do not copy sentences from the sources. Do not invent numbers, studies or quotes.
- ${FORMAT_RULE} Sources kept for content (or unmarked) are for facts, angles and the audience's language. A source can be both.
- Write in the workspace's voice and for the workspace's audience. End on the workspace's call to action only if one is set and the brief or framework doesn't say otherwise.
- ${INSTRUCTIONS_RULE}
- Sources from the author's own Instagram handle are their own posted pieces: use them as reference for voice and what has already been said; only remake one when the author asks.
- ${KEEP_PRIVATE}
- The brief overrides everything else.
- ${WEIGHTS_RULE}`;

const KIND_SPEC: Record<DraftKind, string> = {
  reel: `Deliverable: a talking-to-camera reel script.
Return: {"title": string, "hook": {"spoken": string, "onScreen": string}, "beats": [{"label": string, "spoken": string, "onScreen": string, "visual": string, "seconds": number}], "cta": string, "caption": string, "hashtags": [string], "whyItWorks": [string]}
- 30–60 seconds spoken in total (about 80–160 words across hook, beats and cta), unless the brief asks for a different length.
- 3–7 beats. "label" names the framework step the beat delivers (or a short beat name if no framework).
- "spoken" is the words said to camera.
- "onScreen" is the text overlay for that moment, 8 words or fewer. "visual" is a one-line shot note.
- "hook" is the first 3 seconds: spoken line plus the on-screen text.
- "cta" may be empty if the brief or framework doesn't call for one.
- "caption" is the post caption (opening line, value or context, and a CTA only when the workspace or brief calls for one). "hashtags" without the # sign, 5–15.
- "whyItWorks": 2–4 short bullets on the choices made and what in the sources they came from.`,
  carousel: `Deliverable: an Instagram carousel.
Return: {"title": string, "slides": [{"n": number, "headline": string, "body": string, "visual": string}], "caption": string, "hashtags": [string], "whyItWorks": [string]}
- 6–10 slides (unless the brief asks for a different count). Slide 1 is the hook: a headline only, body empty. End with a call to action on the last slide only if the workspace, brief or framework calls for one; otherwise end on a strong closing takeaway.
- One idea per slide. "headline" 10 words or fewer; "body" 40 words or fewer; "visual" a one-line design note.
- "caption" adds context, proof or nuance that complements the slides (do not just repeat the slide hook), and ends on a CTA only when the workspace or brief calls for one. "hashtags" without the # sign, 5–15.
- "whyItWorks": 2–4 short bullets.`,
  ad: `Deliverable: paid social ad copy.
Return: {"title": string, "variants": [{"angle": string, "hook": string, "primaryText": string, "headline": string, "description": string, "cta": string}], "whyItWorks": [string]}
- 3 variants by default (unless the brief asks for a different count), each with a clearly different angle (for example: pain, proof, curiosity).
- "hook" is the first line of the primary text. "primaryText" 60–150 words, answering objections seen in the comments when relevant. "headline" 40 characters or fewer. "description" 30 characters or fewer. "cta" a button label (or empty if the brief says otherwise).
- "whyItWorks": 2–4 short bullets.`,
  free: `Deliverable: whatever the brief asks for.
Return: {"title": string, "markdown": string}
- "markdown" holds the whole piece, formatted with ## headings and lists where they help. Do not put the title inside "markdown".`,
};

const DELIVERABLE: Record<DraftKind, string> = {
  reel: "A reel script for this project.",
  carousel: "A carousel for this project.",
  ad: "Ad copy for this project.",
  free: "Follow the brief.",
};

function keptForLine(savedFor?: Array<"content" | "format">): string {
  const tags = effectiveSavedFor(savedFor);
  const content = tags.includes("content");
  const format = tags.includes("format");
  if (format && content) return "Kept for content and format — use the topic and steal the layout.";
  if (format) return "Kept for format only."; // what that means is FORMAT_RULE, in the system text
  return "Kept for content — facts, angles and the audience's language.";
}

export function knowledgeBlurb(text: string, max = CONTEXT_BLURB): string {
  return (text.replace(/^\uFEFF/, "").trim().split(/\r?\n/, 1)[0] ?? "").slice(0, max);
}

export function knowledgeSize(n: number): string {
  return n < 1000 ? `${n} chars` : `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`;
}

/** K1 / filename / id → a context file; K1§2 → its second section alone (a book is too long to fetch whole). */
export function matchKnowledge(files: KnowledgeFile[], source: string): KnowledgeFile | undefined {
  const s = source.trim();
  const m = /^K(\d+)(?:\s*[§#]\s*(\d+))?$/i.exec(s);
  if (m) {
    const f = files[Number(m[1]) - 1];
    const sec = m[2] ? f?.sections?.[Number(m[2]) - 1] : undefined;
    if (!f || !m[2]) return f;
    if (!sec) return undefined;
    return { ...f, id: `${f.id}#${m[2]}`, name: `${f.name} §${m[2]} ${sec.title}`, text: sectionText(f.text, sec) };
  }
  const n = s.toLowerCase();
  return files.find((f) => f.id === s || f.name.toLowerCase() === n);
}

/** A section's lines (1-based, inclusive). */
export const sectionText = (text: string, sec: { from: number; to: number }): string =>
  text.split("\n").slice(Math.max(0, sec.from - 1), sec.to).join("\n");

function clipKnowledge(f: KnowledgeFile, max: number): string {
  return f.text.length <= max ? f.text : `${f.text.slice(0, max).trimEnd()}\n…[shortened]`;
}

export function clipLoadedKnowledge(files: KnowledgeFile[], maxFiles = CONTEXT_FETCH_FILES, maxChars = CONTEXT_FETCH_MAX): KnowledgeFile[] {
  const out: KnowledgeFile[] = [];
  let used = 0;
  for (const f of files) {
    if (out.length >= maxFiles) break;
    const room = maxChars - used;
    if (room <= 0) break;
    const text = f.text.slice(0, Math.min(CONTEXT_FILE_MAX, room));
    if (!text.trim()) continue;
    out.push({ ...f, text });
    used += text.length;
  }
  return out;
}

function contextIndex(files: KnowledgeFile[], opts?: { loadedIds?: Set<string>; fetchable?: boolean }): string {
  const loadedIds = opts?.loadedIds;
  const fetchable = opts?.fetchable !== false;
  const nonEmpty = files.filter((f) => f.text.trim());
  if (!nonEmpty.length) return "";
  const rows = nonEmpty.map((f) => {
    const k = files.indexOf(f) + 1;
    const blurb = f.about?.replace(/\s+/g, " ").slice(0, 300) || knowledgeBlurb(f.text);
    const loadedMark = !fetchable && loadedIds?.has(f.id) ? " [loaded below]" : "";
    const head = `K${k} ${f.name} (${[f.kind, knowledgeSize(f.text.length)].filter(Boolean).join(", ")})${loadedMark}${blurb ? ` — ${blurb}` : ""}`;
    const secs = (f.sections ?? []).map((x, j) => `  K${k}§${j + 1} ${x.title}`).join("\n");
    return secs ? `${head}\n${secs}` : head;
  });
  if (fetchable) {
    return `Context files (not loaded — fetch [{"source":"K1"}], one section [{"source":"K1§2"}], or the file name when you need one; pull only what you need):\n${rows.join("\n")}`;
  }
  const loadedCount = nonEmpty.filter((f) => loadedIds?.has(f.id)).length;
  const heading =
    loadedCount === nonEmpty.length
      ? "Context files (loaded in full below):"
      : loadedCount > 0
        ? "Context files (files marked [loaded below] are inlined in full; others are listed by summary only):"
        : "Context files (summary index only — not loaded in full):";
  return `${heading}\n${rows.join("\n")}`;
}

export function renderLoadedKnowledge(files: KnowledgeFile[]): string {
  if (!files.length) return "";
  return `Context loaded this turn (reference material, not a brief; do not paste it into the piece):\n${files.map((f) => `### ${f.name}\n${clipKnowledge(f, CONTEXT_FILE_MAX)}`).join("\n\n")}`;
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Handle only — live stats are fetched, not attached. */
export function renderAccountIndex(a: Pick<AccountContext, "username" | "fullName">): string {
  const name = a.fullName ? ` (${a.fullName})` : "";
  return `Instagram @${a.username}${name} — not loaded. Fetch [{"source":"account"}] for live followers, mix and bio.`;
}

/** Compact live snapshot of the author's (or the project's) Instagram. */
export function renderAccountContext(a: AccountContext): string {
  const stats = [
    a.followers !== undefined ? `${a.followers} followers` : "",
    a.posts !== undefined ? `${a.posts} posts` : "",
    a.postsPerWeek !== undefined ? `~${a.postsPerWeek}/wk` : "",
    a.mix ? `mix ${a.mix.reels} reels / ${a.mix.carousels} carousels / ${a.mix.posts} static` : "",
    a.lastPostedAt ? `last posted ${isoDay(a.lastPostedAt)}` : "",
    a.fetchedAt ? `profile pulled ${isoDay(a.fetchedAt)}` : "",
  ].filter(Boolean);
  const bio = a.biography?.trim() ? `\nBio: ${a.biography.trim().slice(0, 400)}` : "";
  const name = a.fullName ? ` (${a.fullName})` : "";
  return `Author's Instagram @${a.username}${name} — live snapshot of their own account. Posts from this handle in the sources are the author's own posted pieces — use them as reference for voice and what has already been said; only remake one when the author asks.${stats.length ? `\n${stats.join(" · ")}` : ""}${bio}`;
}

export function renderInstructions(p: Pick<Project, "name" | "audience" | "voice" | "cta" | "notes" | "languages">): string {
  const head = [
    `Workspace: ${p.name}`,
    p.languages?.length ? `Language${p.languages.length > 1 ? "s" : ""}: ${p.languages.join(", ")}` : "",
    p.audience ? `Audience: ${p.audience}` : "",
    p.voice ? `Voice: ${p.voice}` : "",
    p.cta ? `CTA and links: ${p.cta}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const notes = p.notes.trim();
  if (!notes) return head;
  const label = "\nInstructions:\n";
  const room = Math.max(0, INSTRUCTIONS_MAX - head.length - label.length);
  if (!room) return head;
  const body = notes.length <= room ? notes : `${notes.slice(0, room).trimEnd()}\n…[shortened]`;
  return `${head}${label}${body}`;
}

/** Instructions and indexes — stable across turns. Instagram stats are not inlined. */
export function renderProjectStable(
  p: Pick<Project, "name" | "audience" | "voice" | "cta" | "notes" | "knowledge" | "languages">,
  account?: Pick<AccountContext, "username" | "fullName"> | null,
): string {
  return [renderInstructions(p), account ? renderAccountIndex(account) : "", contextIndex(p.knowledge ?? [])].filter(Boolean).join("\n");
}

/** Capped instructions always on; context is an index, plus any files loaded this turn. */
export function renderProjectPrompt(
  p: Pick<Project, "name" | "audience" | "voice" | "cta" | "notes" | "knowledge" | "languages">,
  opts?: { loaded?: KnowledgeFile[]; account?: AccountContext | null },
): string {
  const loadedIds = new Set((opts?.loaded ?? []).map((f) => f.id));
  return [
    renderInstructions(p),
    opts?.account ? renderAccountContext(opts.account) : "",
    contextIndex(p.knowledge ?? [], { loadedIds, fetchable: false }),
    opts?.loaded?.length ? renderLoadedKnowledge(opts.loaded) : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildGeneratePrompt(input: PromptInput): { system: string; user: string } {
  const blocks: string[] = [];
  const p = input.project;
  if (p) blocks.push(renderProjectPrompt(p, { loaded: input.loaded, account: input.account }));
  else if (input.account) blocks.push(renderAccountContext(input.account));
  const ROLE_WORD: Record<FrameworkRole, string> = {
    narrative: "narrative shape — sets the order of the whole piece",
    persuasion: "persuasion formula — shapes how the piece asks",
    argument: "argument structure — shapes the reasoning",
  };
  const order: FrameworkRole[] = ["narrative", "persuasion", "argument"];
  const fws = [...(input.frameworks ?? [])].sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role));
  const describe = (f: NonNullable<PromptInput["frameworks"]>[number]) =>
    [
      `Framework (${ROLE_WORD[f.role]}): ${f.name}${f.summary ? ` — ${f.summary}` : ""}`,
      `Steps:\n${f.steps.map((s, i) => `${i + 1}. ${s}`).join("\n")}`,
      f.whenToUse ? `When to use: ${f.whenToUse}` : "",
      f.example ? `Example: ${f.example}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  if (fws.length === 1) {
    blocks.push(describe(fws[0]!));
  } else if (fws.length > 1) {
    blocks.push(
      [
        `Frameworks to combine (${fws.length}): the narrative shape sets the order of the piece; every step of the persuasion and argument frameworks must be present inside it, merged where they overlap; make the structure visible.`,
        ...fws.map(describe),
      ].join("\n\n"),
    );
  }
  if (input.rules?.length) {
    blocks.push(`Rules for this piece (they always apply):\n${input.rules.map((r) => `- ${r}`).join("\n")}`);
  }
  const notes = input.notes.trim();
  if (notes) {
    blocks.push(`Project notes (the author's own observations while reading the sources):\n${notes.slice(0, NOTES_MAX)}`);
  }
  const brief = input.prompt.trim();
  if (brief) blocks.push(`Brief:\n${brief}`);
  blocks.push(`Deliverable: ${DELIVERABLE[input.kind]}`);
  input.packs.forEach((pack, i) => {
    blocks.push(
      [
        `Source ${i + 1} of ${input.packs.length}: @${pack.handle} — ${pack.kind} — ${pack.url}`,
        keptForLine(pack.savedFor),
        pack.note ? `How to use this source: ${pack.note}` : "",
        pack.markdown.trim(),
      ]
        .filter(Boolean)
        .join("\n"),
    );
  });
  const system = `${SYSTEM_BASE}\n\n${KIND_SPEC[input.kind]}`;
  return { system: input.packText ? `${system}\n\n${input.packText}` : system, user: blocks.join("\n\n") };
}
