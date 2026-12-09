import type { Document, Persona } from "./types";
import { jsonObject } from "./plans";

/**
 * "Read as a follower": a button, not a pass. A second
 * model (Claude Fable on the Mac) reads the piece the way one of the account's
 * followers would, with little context on purpose: the piece as posted, who
 * the followers are, and the account's posts people saved and sent most. Not
 * the session, the sources, the angle talk or any rules, so nothing anchors
 * it. Each of the workspace's personas reads it on its own; the reads land in
 * the chat as one message, where the writer sees them next turn.
 */

export const DEFAULT_REVIEW_MODEL = "claude-fable-5-2";

/** Model used for "Read as a follower": configurable via override or WORKSHOP_REVIEW_MODEL env var. */
export function reviewModel(override?: string): string {
  const configured = (override ?? process.env.WORKSHOP_REVIEW_MODEL ?? "").trim();
  return configured || DEFAULT_REVIEW_MODEL;
}

export const REVIEW_MODEL = reviewModel();

export interface ReviewPost {
  date: string;
  views: number;
  keptPer1k: number;
  text: string;
}

const KIND_WORD: Partial<Record<Document["kind"], string>> = {
  reel: "reel",
  carousel: "carousel",
  ad: "ad",
  youtube: "YouTube video",
  newsletter: "newsletter",
  thread: "thread",
  article: "article",
  free: "piece",
};

/** The piece the way it reaches the audience: slides, script, or sections, nothing else. */
export function pieceAsPosted(doc: Document): string {
  if (doc.kind === "carousel") return doc.blocks.map((b, i) => `Slide ${i + 1}\n${b.text.trim()}`).join("\n\n");
  if (doc.kind === "reel" || doc.kind === "youtube") {
    const hooks = (doc.hooks ?? []).map((h, i) => `Opening ${i + 1}: ${h.text.trim()}`).join("\n");
    return [hooks, doc.blocks.map((b) => b.text.trim()).join("\n\n")].filter(Boolean).join("\n\n");
  }
  return doc.blocks.map((b) => b.text.trim()).join("\n\n");
}

export const MAX_PERSONAS = 4;
const PERSONA_NAME = 60;
const PERSONA_ABOUT = 800;
const PERSONA_BASIS = 300;

/** The personas as saved or drafted: a name and a paragraph each (and what it rests on), empty ones dropped, at most MAX_PERSONAS. */
export function parsePersonas(raw: unknown): Persona[] {
  const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  return (Array.isArray(raw) ? raw : [])
    .map((p: { name?: unknown; about?: unknown; basis?: unknown } | null) => {
      const basis = str(p?.basis, PERSONA_BASIS);
      return { name: str(p?.name, PERSONA_NAME), about: str(p?.about, PERSONA_ABOUT), ...(basis ? { basis } : {}) };
    })
    .filter((p) => p.name && p.about)
    .slice(0, MAX_PERSONAS);
}

type Split = Array<{ label: string; value: number }>;

/** The account's audience numbers from its Meta sign-in, as shares: who actually watches. "" with none. */
export function renderAudienceNumbers(s: { ages?: Split; genders?: Split; countries?: Split; viewsByFollower?: Split } | undefined): string {
  const line = (name: string, rows: Split | undefined, n: number) => {
    const total = rows?.reduce((t, r) => t + r.value, 0) ?? 0;
    if (!rows?.length || !total) return "";
    return `${name}: ${[...rows].sort((a, b) => b.value - a.value).slice(0, n).map((r) => `${r.label} ${Math.round((r.value * 100) / total)}%`).join(", ")}`;
  };
  const lines = [line("Ages", s?.ages, 6), line("Genders", s?.genders, 3), line("Countries", s?.countries, 6), line("Views, last 30 days", s?.viewsByFollower, 2)].filter(Boolean);
  return lines.length ? `Who watches (the account's audience numbers):\n${lines.join("\n")}` : "";
}

/** What viewers wrote under the account's posts, the account's own replies left out, most-liked first: the audience in its own words. */
export function renderAudienceComments(byPost: Array<{ post: string; comments: Array<{ text: string; user: { username: string }; likeCount: number }> }>, handle: string, perPost = 20): { text: string; count: number } {
  let count = 0;
  const blocks = byPost
    .map(({ post, comments }) => {
      const theirs = comments
        .filter((c) => c.user.username.toLowerCase() !== handle.toLowerCase() && c.text.trim())
        .sort((a, b) => b.likeCount - a.likeCount)
        .slice(0, perPost);
      count += theirs.length;
      return theirs.length ? `Under "${post.replace(/\s+/g, " ").slice(0, 120)}":\n${theirs.map((c) => `- ${c.text.replace(/\s+/g, " ").slice(0, 240)}`).join("\n")}` : "";
    })
    .filter(Boolean);
  return { text: blocks.length ? `What viewers wrote under its most-viewed posts:\n\n${blocks.join("\n\n")}` : "", count };
}

export const PERSONAS_SYSTEM = `A creator wants each draft read, before publishing, by the people who actually follow or find their work. From the material on the workspace, write ${MAX_PERSONAS - 1} to ${MAX_PERSONAS} personas of those people.

Weigh the evidence in this order, and say which you used:
1. The audience numbers (ages, countries, followers against non-followers): who is really there, in what share.
2. The comments: the audience's own words. What they ask, struggle with, praise, share with others, and the words they use.
3. The posts: which got the most views, and which were saved and shared most, tell what each kind of viewer or reader comes for.
4. The account's bio, the workspace's instructions, its files and what the creator wrote: what it offers and who it means to reach. Where the creator says who follows, that corrects the data; where they only say who they want, keep the personas to who is there.

- Split by what people want and how much they already know and trust the creator, not by age alone. Bigger groups first.
- One persona is someone who doesn't follow the creator yet, encountering the piece cold; base them on the non-follower share where there is one.
- "name": a short label a person would say, like "First-time reader, came from search" (no first names).
- "about": one paragraph in the second person ("You…"): your situation, what you look for, what you already know, what makes you stay, save or share, what makes you leave, and whether you already follow the creator. Use words the comments use.
- "basis": one line on the evidence behind it ("Ages 25–34 are 41%; comments ask about beginner setups"). Where the material says little, say so and keep the persona plain rather than invent detail.

Answer with JSON only: {"personas":[{"name":"…","about":"…","basis":"…"}]}`;

/** The AI's answer: the {"personas": […]} object in it, fences and notes around it left out. */
export function parsePersonaDraft(text: string): Persona[] {
  let list: Persona[] = [];
  try {
    list = parsePersonas(jsonObject(text).personas);
  } catch {
    // a reply with no readable JSON: the same message as an empty one, never the parser's own words
  }
  if (!list.length) throw new Error("Could not read the drafted personas");
  return list;
}

/** The personas' reads as one chat message, in the personas' order: a read still coming is "…", a failed one says so. */
export function joinReads(personas: Persona[], reads: string[], failed: Array<string | null> = []): string {
  return personas.map((p, i) => `${p.name}\n${failed[i] ? `Could not read: ${failed[i]!.slice(0, 200)}` : reads[i]?.trim() || "…"}`).join("\n\n———\n\n");
}

function reviewContextFor(docKind: Document["kind"], kindLabel: string): {
  encounter: string;
  dropOff: string;
  extra?: string;
  action: string;
} {
  switch (docKind) {
    case "youtube":
      return {
        encounter: `You just clicked on a new ${kindLabel} from them on YouTube. Watch/read it the way a viewer would, and be honest about how it lands.`,
        dropOff: "Where you'd click away or stop watching, and the line that lost you. If you'd watch to the end, say so and why.",
        action: "Would you subscribe, save it to watch again, or send it to someone? Who, and why or why not.",
      };
    case "newsletter":
      return {
        encounter: `A new ${kindLabel} from them just landed in your inbox. Read it the way you skim and read email, and be honest about how it lands.`,
        dropOff: "Where you'd stop reading or archive the email, and the line that lost you. If you'd read to the end, say so and why.",
        action: "Would you reply, save it, or forward it to someone? Who, and why or why not.",
      };
    case "thread":
      return {
        encounter: `A new ${kindLabel} from them just came up in your timeline. Read it the way you scroll a thread, and be honest about how it lands.`,
        dropOff: "Where you'd stop scrolling, and the line that lost you. If you'd read to the end, say so and why.",
        action: "Would you bookmark it, repost it, or send it to someone? Who, and why or why not.",
      };
    case "article":
    case "free":
      return {
        encounter: `You just opened a new ${kindLabel} from them. Read it the way you normally read online, and be honest about how it lands.`,
        dropOff: "Where you'd stop reading, and the line that lost you. If you'd read to the end, say so and why.",
        action: "Would you bookmark it or send it to someone? Who, and why or why not.",
      };
    case "carousel":
      return {
        encounter: `A new ${kindLabel} from them just came up in your feed. Read it the way you would on your phone, one slide at a time, and be honest about how it lands.`,
        dropOff: "Where you'd stop swiping, and the line that lost you. If you'd get to the end, say so and why.",
        extra: "Instagram shows a carousel a second time opening on slide 2. Would slide 1 stop your thumb? Would slide 2, seen first?",
        action: "Would you save it, or send it to someone? Who, and why or why not.",
      };
    case "reel":
      return {
        encounter: `A new ${kindLabel} from them just came up in your feed. Read it the way you would on your phone, and be honest about how it lands.`,
        dropOff: "Where you'd stop watching, and the line that lost you. If you'd get to the end, say so and why.",
        action: "Would you save it, or send it to someone? Who, and why or why not.",
      };
    default:
      return {
        encounter: `A new ${kindLabel} from them just came up in your feed. Read it the way you would on your phone, and be honest about how it lands.`,
        dropOff: "Where you'd stop swiping, and the line that lost you. If you'd get to the end, say so and why.",
        action: "Would you save it, or send it to someone? Who, and why or why not.",
      };
  }
}

export function buildReviewPrompt(input: { doc: Document; handle?: string; persona: Persona; best: ReviewPost[]; packText?: string }): { system: string; user: string } {
  const kind = KIND_WORD[input.doc.kind] ?? "post";
  const ctx = reviewContextFor(input.doc.kind, kind);
  const base = `You're one of the people ${input.handle ? `@${input.handle}` : "this account"} posts for: ${input.persona.name}. ${input.persona.about} ${ctx.encounter}

Then tell the author, briefly and plainly:
- ${ctx.dropOff}${ctx.extra ? `\n- ${ctx.extra}` : ""}
- What you took away, in one sentence, in your own words. If you can't, say that.
- ${ctx.action}
- Lines that sounded like a brand or a machine instead of a person, quoted.
- What you expected and didn't get.

You're a reader, not an editor: don't rewrite the piece. Under 250 words, plain text, short labels at most.`;
  const best = input.best.length
    ? `How this account sounds when it works: the posts people saved and sent the most (saves + shares per 1,000 views), with what was said in them.\n\n${input.best
        .map((p) => `[${p.date} · ${p.views.toLocaleString("en-US")} views · ${p.keptPer1k.toFixed(1)} per 1,000]\n${p.text.trim().slice(0, 1500)}`)
        .join("\n\n")}`
    : "";
  const system = input.packText ? `${base}\n\n${input.packText}` : base;
  return { system, user: [`The new ${kind}:\n\n${pieceAsPosted(input.doc)}`, best].filter(Boolean).join("\n\n---\n\n") };
}
