import type { PlanId } from "./plans";
import type { MyKeyEnv } from "./service-keys";
import type { CliId } from "./local-ai";

/**
 * The apps, in the home page's order. Every app is on unless the account's
 * `off` list (users.json) switches it off; admins always have all of them.
 */
export const TOOLS = [
  "instagram", "workshop",
  "enhance", "captions", "review", "media", "editor",
  "stories", "design", "animator",
  "notes", "guides",
] as const;
export type Tool = (typeof TOOLS)[number];
export const isTool = (t: unknown): t is Tool => TOOLS.includes(t as Tool);

/**
 * The tools that hold something to look at (posts, scripts, clips, edits, reviews): the ones a plain browser shows,
 * where an account only views (AGENTS.md "The browser is for viewing"). The rest are worked with in the apps, so a
 * plain browser has no tile or page for them. A Video Notes recording is watched there by its share link.
 */
export const VIEWED: readonly Tool[] = ["instagram", "workshop", "media", "editor", "review"];

/**
 * A plug-in's access gate, kept in the same `off` list as the apps (users.json). Plug-ins declare their ids
 * (api/lib/plugin.ts). Lowercase words and dashes; a built-in app id is never a gate.
 */
export type PluginGateId = string;
/**
 * App ids an earlier build of this app had (the studio's private build had `finals`) that a users.json `off` list may
 * still hold. No plug-in can declare one as a gate, and an account keeps its entry (users.ts load, setOff), so an app
 * switched off stays off until the app comes back under that id.
 */
export const RETIRED_APP_IDS = ["finals"] as const;
export const isRetiredAppId = (g: unknown): boolean => RETIRED_APP_IDS.includes(g as (typeof RETIRED_APP_IDS)[number]);
export const isPluginGateId = (g: unknown): g is PluginGateId =>
  typeof g === "string" && /^[a-z][a-z0-9-]*$/.test(g) && !isTool(g) && !isRetiredAppId(g);

export const TOOL_NAMES: Record<Tool, string> = {
  instagram: "Content Analyzer",
  workshop: "Content Workshop",
  enhance: "Audio Enhancer",
  captions: "Caption Studio",
  review: "Review",
  media: "Media Library",
  editor: "Editor",
  stories: "Story Splitter",
  design: "Designer",
  animator: "Animator",
  notes: "Video Notes",
  guides: "Guide Builder",
};

/** One line per tool, for setup's "Which tools do you use?". */
export const TOOL_LINES: Record<Tool, string> = {
  instagram: "Collect posts you like, rank them, find what works.",
  workshop: "Research, notes and drafts for reels, carousels and ads.",
  enhance: "Studio sound for any recording.",
  captions: "Transcribe, caption and export.",
  review: "Share a cut with one link; comments on the frame.",
  media: "Your footage in one place, searchable.",
  editor: "Raw takes in, draft timelines out.",
  stories: "One video in, stories of about 20 s out.",
  design: "Carousels, covers and thumbnails, designed in layers you can edit.",
  animator: "Layered motion graphics and transparent overlays, editable by hand and AI.",
  notes: "A recording in: transcript, summary, chapters.",
  guides: "Turn recordings into guides and SOPs.",
};

/** The home page's sections, in its order (the page renders from this, so the two cannot drift). */
export const TOOL_GROUPS: ReadonlyArray<{ id: "plan" | "make" | "distribute" | "tools"; label: string; tools: Tool[] }> = [
  { id: "plan", label: "Plan", tools: ["instagram", "workshop"] },
  { id: "make", label: "Make", tools: ["media", "editor", "review"] },
  // Finals is a view of the library, not a Tool: Home draws it in this box (ToolsetHome)
  { id: "distribute", label: "Distribute", tools: [] },
  { id: "tools", label: "Extras", tools: ["enhance", "captions", "design", "animator", "stories", "notes", "guides"] },
];

/** A tile Home can show or hide: every tool, and the Screen Recorder (the Mac app's recorder: a tile, not a tool of its own). */
export type HomeTile = Tool | "record";
/** Home's tiles in its order: Plan, Make, the Extras, then the Screen Recorder (Settings → Tools lists them the same way). */
export const HOME_TILES: readonly HomeTile[] = [...TOOL_GROUPS.flatMap((g) => g.tools), "record"];
export const isHomeTile = (t: unknown): t is HomeTile => HOME_TILES.includes(t as HomeTile);
export const HOME_TILE_NAMES: Record<HomeTile, string> = { ...TOOL_NAMES, record: "Screen Recorder" };
export const HOME_TILE_LINES: Record<HomeTile, string> = { ...TOOL_LINES, record: "Record your screen, a window or an area, with your camera and voice." };

/** Whether Home shows a tile: every one except those the person switched off (SetupView.hidden). Nothing hidden = all shown. */
export const onHome = (hidden: readonly HomeTile[] | null | undefined, t: HomeTile): boolean => !hidden?.includes(t);

/** One plain sentence per need: what it is for and who bills (section 11.2 of the onboarding spec). */
export const NEED_SENTENCE: Record<Have, string> = {
  project: "A workspace keeps this tool's work together. Making one takes a moment.",
  ai: "ChatGPT, Claude or another AI plan you already have.",
  editorAi: "The AI provider selected for Editor.",
  captionsAi: "The AI provider selected for Caption Studio.",
  analyzerAi: "The AI provider selected for Content Analyzer.",
  libraryAi: "The AI provider selected for descriptions.",
  ownAi: "ChatGPT, Claude or another AI plan you already have.",
  library: "Where your videos are kept.",
  instagram: "Lets this tool read your own Instagram posts. You sign in yourself.",
  apify: "Apify reads public posts for you. Apify bills you for each read, to your own account.",
  mcp: "Lets your own Claude Code or Codex use Creator Toolset. Set it up in Settings → Headless access.",
  deviceTranscripts: "This computer turns speech into text by itself, for free. A Deepgram or OpenAI key makes it faster.",
  computerTranscripts: "A speech model on one of your computers turns speech into text, for free. No key is used for it.",
  editorDeviceTranscripts: "A computer with Parakeet turns speech into text by itself, for free. A Deepgram or OpenAI key makes it faster.",
  deviceSearch: "This server searches by meaning with its own model, for free. No key is used for it.",
  DEEPGRAM_API_KEY: "Deepgram turns speech into text, so captions and notes can be made. Deepgram bills you, to your own account.",
  ELEVENLABS_API_KEY: "Cleans up voice audio. ElevenLabs or NVIDIA bills you, to your own account.",
  NVIDIA_API_KEY: "Cleans up voice audio. ElevenLabs or NVIDIA bills you, to your own account.",
  ANTHROPIC_API_KEY: "Anthropic bills you for what you use, to your own account.",
  OPENAI_API_KEY: "OpenAI turns speech into text, and searches the Media Library by meaning on Creator Toolset Cloud. OpenAI bills you, to your own account.",
  PERPLEXITY_API_KEY: "Lets research look things up on the web. Perplexity bills you, to your own account.",
  YOUTUBE_API_KEY: "Reads public YouTube channels through YouTube's own API. Free within Google's daily quota.",
  TYPESAFE_API_KEY: "Sharper picks for Content Analyzer. TypeSafe Jev bills you, to your own account.",
  GEMINI_API_KEY: "Gemini watches each Media Library video with its sound, and makes the pictures in Designer. Google bills you, to your own account.",
};

/**
 * What a person has set up, as the server sees it (api/setup.ts): a Workshop project, AI (any route: their own
 * Claude/Codex, or an API key), their own AI (a provider: the Workshop has no API-key path), a Media Library,
 * an Instagram login, their Apify key, their own AI connected through the MCP (their Full key used since it was made),
 * transcripts made on this computer without a key (the server is on its owner's computer: api/lib/device-transcribe.ts),
 * editor transcripts made on a non-Mac computer with Parakeet (api/lib/speech.ts),
 * and each key keyFor (api/my-keys.ts) finds for them.
 */
export type Have = "project" | "ai" | "editorAi" | "captionsAi" | "analyzerAi" | "libraryAi" | "ownAi" | "library" | "instagram" | "apify" | "mcp" | "deviceTranscripts" | "computerTranscripts" | "editorDeviceTranscripts" | "deviceSearch" | MyKeyEnv | NeedWay["have"];

/**
 * A plug-in's other way to meet a tool's required row (ServerPlugin.needs, api/lib/plugin.ts): the row reads "An audio cleanup key
 * or <what>", and is met when `have` holds this way's id.
 */
export interface NeedWay {
  tool: Tool;
  what: string;
  have: `plugin:${string}`;
  /** the plug-in's Settings section that sets it up: the row's Set up shows it under the row's own form */
  settings?: string;
}

/** The screen that sets a row up: API keys (its keys only), Apify, the Media Library, Providers, a project. */
export type NeedForm = "keys" | "apify" | "library" | "ai" | "project";

/**
 * One row of a tool's checklist: met when any of `anyOf` is set up. `optional` rows unlock more; the tool works without.
 * `alsoMetBy`: what meets the row without being something to add (transcripts made on the person's own computer),
 * so `anyOf` stays the list of things a screen or the assistant can ask for.
 */
export interface Need {
  what: string;
  anyOf: readonly Have[];
  alsoMetBy?: readonly Have[];
  form: NeedForm;
  optional?: true;
}

/**
 * Each tool's needs, from the code: the keyFor callers (api/transcribe.ts, enhance.ts, workshop.ts, instagram.ts,
 * library/transcribe.ts, library/embed.ts, ai-complete.ts), the Media Library's storage and the AI Editor's steps.
 * Review and Story Splitter need nothing. A transcripts row is also met by "deviceTranscripts" (a speech model on the
 * person's own computer; the AI Editor's too, whose takes the library's engine hears): no key is needed.
 */
// One way of saying every row (owner, 2026-11-11: "no standard… each has its own personality"): `what` is the thing to
// add, as Settings names it ("An Apify key", "An AI provider"); where more than one key does, the row says what the
// keys are for, never each brand and never just "An API key" (owner, 2026-11-26: "what do you mean an API key?");
// an optional row adds what it gives after a colon. Home,
// Settings → Tools and the tool's checklist all say a missing row the same way: needsLine, "Needs an Apify key". A
// list's row is the thing to do: needAction, "Add an Apify key".
export const TOOL_NEEDS: Record<Tool, readonly Need[]> = {
  instagram: [
    { what: "A workspace", anyOf: ["project"], form: "project" },
    { what: "An Instagram sign-in or an Apify key", anyOf: ["apify", "instagram"], form: "apify" },
    { what: "An AI provider: reads posts and slides", anyOf: ["analyzerAi"], form: "ai", optional: true },
    // a post's sound is never written by the server's own small model (api/instagram.ts: wavBlock): a model the person
    // downloaded to a computer, or a key
    { what: "A transcription key: what is said in a post", anyOf: ["DEEPGRAM_API_KEY", "OPENAI_API_KEY"], alsoMetBy: ["computerTranscripts"], form: "keys", optional: true },
    { what: "A TypeSafe Jev key: sharper picks", anyOf: ["TYPESAFE_API_KEY"], form: "keys", optional: true },
  ],
  workshop: [
    { what: "A workspace: shared voice and context for your writing", anyOf: ["project"], form: "project", optional: true },
    { what: "An AI provider: chat and writing suggestions", anyOf: ["ownAi"], form: "ai", optional: true },
    { what: "A Perplexity key: accuracy checks and deep research", anyOf: ["PERPLEXITY_API_KEY"], form: "keys", optional: true },
  ],
  enhance: [{ what: "An audio cleanup key", anyOf: ["ELEVENLABS_API_KEY", "NVIDIA_API_KEY"], form: "keys" }],
  captions: [
    { what: "A transcription key: faster transcripts than this computer makes by itself", anyOf: ["DEEPGRAM_API_KEY", "OPENAI_API_KEY"], form: "keys", optional: true },
    { what: "An AI provider: Match cadence", anyOf: ["captionsAi"], form: "ai", optional: true },
  ],
  review: [],
  media: [
    { what: "A Media Library", anyOf: ["library"], form: "library" },
    { what: "A transcription key: a transcript of each clip", anyOf: ["DEEPGRAM_API_KEY", "OPENAI_API_KEY"], alsoMetBy: ["deviceTranscripts"], form: "keys", optional: true },
    { what: "An OpenAI key: search by meaning", anyOf: ["OPENAI_API_KEY"], alsoMetBy: ["deviceSearch"], form: "keys", optional: true },
    { what: "An AI provider: descriptions", anyOf: ["libraryAi"], form: "ai", optional: true },
    { what: "A Gemini key: video breakdowns that hear the clip", anyOf: ["GEMINI_API_KEY"], form: "keys", optional: true },
  ],
  editor: [
    { what: "An AI provider: automatic rough cuts", anyOf: ["editorAi"], form: "ai", optional: true },
    { what: "A Media Library: clips for your edits", anyOf: ["library"], form: "library", optional: true },
    // an edit's takes are heard by the library's own engine (api/library/transcribe.ts versionRoute): a speech model on
    // the person's computer writes them with no key
    { what: "A transcription key: transcripts for automatic edits", anyOf: ["DEEPGRAM_API_KEY", "OPENAI_API_KEY"], alsoMetBy: ["deviceTranscripts", "editorDeviceTranscripts"], form: "keys", optional: true },
  ],
  stories: [],
  // the app asks no AI anything here: the person's AI designs through the assistant's tools
  design: [{ what: "A Gemini key: pictures made from a description", anyOf: ["GEMINI_API_KEY"], form: "keys", optional: true }],
  // custom scripts run on the Mac app directly without an AI provider; AI generation uses an AI provider if connected
  animator: [],
  notes: [
    { what: "A transcription key", anyOf: ["DEEPGRAM_API_KEY", "OPENAI_API_KEY"], alsoMetBy: ["deviceTranscripts"], form: "keys" },
    { what: "An AI provider", anyOf: ["ai"], form: "ai" },
  ],
  guides: [
    { what: "A transcription key", anyOf: ["DEEPGRAM_API_KEY", "OPENAI_API_KEY"], alsoMetBy: ["deviceTranscripts"], form: "keys" },
    { what: "An AI provider", anyOf: ["ai"], form: "ai" },
  ],
};

/** The rows as the app ships them, before any plug-in's way. */
const SHIPPED_NEEDS: Record<Tool, readonly Need[]> = { ...TOOL_NEEDS };

/**
 * Puts the plug-ins' ways (NeedWay) into TOOL_NEEDS: a tool's first required row also names each way and is met by it.
 * Made again from the shipped rows each time, so a way that is gone is gone. The server calls it when it mounts its
 * plug-ins (mountPlugins), the page each time a setup view arrives (src/lib/setup.ts). No ways: the shipped rows.
 */
export function applyNeedWays(ways: readonly NeedWay[] = []): void {
  for (const t of TOOLS) {
    const mine = ways.filter((w) => w.tool === t);
    const first = SHIPPED_NEEDS[t].findIndex((n) => !n.optional);
    TOOL_NEEDS[t] = SHIPPED_NEEDS[t].map((n, i) =>
      i !== first || !mine.length
        ? n
        : { ...n, what: [n.what, ...mine.map((w) => w.what.charAt(0).toLowerCase() + w.what.slice(1))].join(" or "), alsoMetBy: [...(n.alsoMetBy ?? []), ...mine.map((w) => w.have)] },
    );
  }
}

/** Missing rows' names in a sentence: "a project and an Apify key". */
export function needNames(needs: readonly Need[]): string {
  const names = needs.map((n) => n.what.charAt(0).toLowerCase() + n.what.slice(1));
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * A row as something to do, in the words the setup screens and the assistant's next steps use ("Connect your AI", "Set
 * up the Media Library", "Add a Deepgram key"): every list shows a row this way (owner, 2026-11-26: "do this, do this,
 * actionable items"), and `what` stays the thing for the Needs line. `line`: the row's own sentence, where the one of
 * its first key (NEED_SENTENCE) is about something else.
 */
export function needAction(need: Pick<Need, "what" | "form">): { title: string; button: string; line?: string } {
  const thing = need.what.split(":")[0]!;
  switch (need.form) {
    case "ai":
      return { title: "Connect your AI", button: "Connect" };
    case "library":
      return { title: "Set up the Media Library", button: "Set up" };
    case "apify":
      // met by the person's own sign-in, or by an Apify key: the sign-in is the one to ask for
      return { title: "Connect Instagram", button: "Connect", line: "Sign in for your posts and numbers, or use an Apify key for public posts." };
    case "project":
      return { title: "Create a workspace", button: "Create" };
    case "keys":
      return { title: `Add ${thing.charAt(0).toLowerCase()}${thing.slice(1)}`, button: "Add key" };
  }
}

/** What an optional row adds, as its line: "Faster transcripts." (its Optional badge says it is not needed). */
export const optionalAdds = (need: Pick<Need, "what">): string | undefined => {
  const gives = need.what.split(": ")[1];
  return gives ? `${gives.charAt(0).toUpperCase()}${gives.slice(1)}.` : undefined;
};

/**
 * How a row stands: "done" when one of its own things is there, "free" when it is met another way with nothing to do
 * (this computer makes the transcripts itself: nothing to add, nothing added), else "open".
 */
export const rowState = (need: Pick<Need, "anyOf" | "alsoMetBy">, have: readonly Have[]): "done" | "free" | "open" =>
  need.anyOf.some((h) => have.includes(h)) ? "done" : need.alsoMetBy?.some((h) => have.includes(h)) ? "free" : "open";

/** Missing rows in one line, as every screen says them: "Needs a project and an Apify key". */
export const needsLine = (needs: readonly Need[]): string => `Needs ${needNames(needs)}`;

/** A tool's rows split by what is still missing: `ready` when no required row is. */
export function readiness(tool: Tool, have: Iterable<Have>): { ready: boolean; missing: Need[]; extra: Need[] } {
  const got = new Set(have);
  const open = TOOL_NEEDS[tool].filter((n) => ![...n.anyOf, ...(n.alsoMetBy ?? [])].some((h) => got.has(h)));
  const missing = open.filter((n) => !n.optional);
  return { ready: missing.length === 0, missing, extra: open.filter((n) => n.optional) };
}

/** The other direction: the tools a key or login turns on (or adds to), in TOOLS order. */
export const toolsUsing = (h: Have): Tool[] => TOOLS.filter((t) => TOOL_NEEDS[t].some((n) => n.anyOf.includes(h)));

/** The tools that call AI at all (required or optional): setup asks about AI only when one of these is ticked. */
export const usesAi = (t: Tool) => TOOL_NEEDS[t].some((n) => n.form === "ai");

/** GET /api/setup (api/setup.ts): the tools a person ticked, their plan, whether setup is done, what they have. */
export interface SetupView {
  first?: import("./first-task").FirstBookmark;
  /** null = never asked. Only what the tools, the needs-setup text and the setup window read; Home reads `hidden`. */
  tools: Tool[] | null;
  /** Home tiles switched off under Settings → Tools. Empty = Home shows every one. */
  hidden: HomeTile[];
  plan: PlanId | null;
  /** what a CLI on one of their Macs says it is signed in to (`claude auth status`), for the plan question's default */
  detected: PlanId | null;
  done: boolean;
  have: Have[];
  /** the AI CLIs that hold this account's Creator Toolset entry (stored in its setup file; they get the new key on each add) */
  mcpTo: CliId[];
  /** the plug-ins' other ways to meet a tool's row (applyNeedWays); absent when no plug-in has one */
  ways?: NeedWay[];
}
