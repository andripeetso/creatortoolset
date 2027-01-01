/**
 * The in-app assistant's dock (api/assistant.ts, src/components/assistant): one open chat per account, plus earlier ones.
 * GET /api/assistant → AssistantView. POST /api/assistant/turn { text } → 202 with the same view (the reply is
 * "thinking" until its status changes; the dock polls while one is). A pending key request is a secure box in the
 * dock; its value never comes back through this API, only the saved key's last four digits in a note.
 *
 * Many chats (a view with `chats: true`): every chat by its id, none of them made the open one.
 *   GET  /api/assistant/chats            → { chats: AssistantChat[] }, newest first, the open chat among them
 *   POST /api/assistant/chats            → 201 { id }: a new empty chat (the open chat stays open)
 *   GET  /api/assistant/chats/:id        → AssistantView of that chat (`past` is empty there: the list is GET /chats)
 *   POST /api/assistant/chats/:id/turn   → AssistantTurnInput, 202 with that chat's view (404: the chat is gone)
 *   POST /api/assistant/chats/:id/settle { settled: boolean } → { chats }: done with it, kept (`settled` in the lists)
 *   GET  /api/assistant/chats/search?q=  → { matches: [{ id, title, at, in, snippet }] }: titles, then what was said
 *   POST /api/assistant/chats/:id/pin    { pinned: boolean, at?: ms } → { chats }: at the top of the list
 *   POST /api/assistant/chats/:id/snooze { until: ms | null } → { chats }: out of the list until then (null: back now)
 *   POST /api/assistant/chats/:id/title  { title } → { chats }: its name
 *   POST /api/assistant/chats/:id/unread → { chats }: its newest finished reply counts as not looked at
 *   POST /api/assistant/chats/:id/branch { from: message id } → { id, chats }: a new chat holding this one up to that message
 *   POST /api/assistant/chats/:id/limit  { resume: boolean } → { chats }: its reply a usage limit stopped carries on
 *                                        when the limit resets, or doesn't (404: no such reply is its newest)
 *   GET  /api/assistant/chats/:id/cleanup → ChatCleanupView: live edits created in this chat, with disk sizes and safety flags
 * Replies in different chats are written at the same time, up to 3 per account (MAX_RUNNING, api/assistant.ts); in one
 * chat one at a time, in order. Stop ({ reply }), approvals and confirms are found by their own ids in any chat.
 */

import type { Selection } from "./providers";
import type { ActionNeeded } from "./library";
import type { CleanupEdit } from "./editor";
import type { SymbolicMeta } from "./closed-manifest";

/** "none" = no AI connected yet (the dock can't talk), "claude" = Claude Code on a paired Mac (the only one for now), "other" = any other provider. */
export type AssistantProvider = "none" | "claude" | "other";

/** The AI provider and model that answered a reply, recorded so model swaps show inline in the chat. */
export interface AssistantMessageAi {
  instance: string;
  driver: string;
  model: string;
  name?: string;
}

/** Stored privately with the reply. A lost acknowledgement may be retried after restart. */
export type AssistantReceipt = { id: string; device: string; outcome: "done" | "fail" };

/** A file between words. The offset counts UTF-16 units in plain text. The index
 * is into this message's attachment list, never a filename or a global id.
 * Consecutive attachments at one offset keep their order in the array. */
export type InlineAttachment = {
  at: number;
  kind: "images" | "pasted" | "files" | "localFiles" | "folders" | "refs" | "clips";
  index: number;
};

/** Trim only outside the first and last attachment. Spaces between a file and the words belong to the message. */
export function trimMessage<T extends { at: number }>(text: string, inline?: T[]) {
  if (!inline?.length) return { text: text.trim() };
  const start = Math.min(inline[0]!.at, text.length - text.trimStart().length);
  const end = Math.max(inline[inline.length - 1]!.at, text.trimEnd().length);
  return { text: text.slice(start, end), inline: inline.map((m) => ({ ...m, at: m.at - start })) };
}

export function inlineParts<T extends { at: number }>(text: string, inline: readonly T[] = []): (string | T)[] {
  const parts: (string | T)[] = [];
  let start = 0;
  for (const item of inline) {
    if (item.at > start) parts.push(text.slice(start, item.at));
    parts.push(item);
    start = item.at;
  }
  if (start < text.length) parts.push(text.slice(start));
  return parts;
}

export interface AssistantMessage {
  id: string;
  /** "note" = something the app recorded, such as a key saved. */
  role: "user" | "assistant" | "note";
  text: string;
  inline?: InlineAttachment[];
  at: number;
  /** Last Designer revision included with this question. A retry keeps the original message time. */
  designRead?: { id: string; through: number };
  /** Input delivered to an existing reply, kept in history under its own user message. */
  steerOf?: string;
  canSteer?: boolean;
  /** An assistant reply: thinking until it's done or fails. */
  status?: "thinking" | "done" | "error";
  /** A reply that failed after streaming partial text (status "error"): the failure line shown below `text` (when absent, `text` itself is the error). */
  error?: string;
  /** The AI that answered this reply (set when the turn starts and updated on automatic fallback). */
  ai?: AssistantMessageAi;
  /** A reply: when it began working (one queued or waiting for its videos starts later than `at`). The dock's "Working for" counts from it. */
  started?: number;
  /** A reply a usage limit stopped (status "error"): `until` is when the limit resets (absent: it didn't say), `resume`
   *  that the chat carries on by itself then ("Continue where you left off.", POST /chats/:id/limit). */
  limit?: { until?: number; resume?: true };
  /** A typed message that held new Review comments back (the box's tick off, and there were some): its reply is not told them. */
  noComments?: true;
  /** A typed message: the open Review comments (ids) it took to the AI, empty when none (every typed message has this or
   *  `noComments`; one the app sent has neither). A comment goes once: later messages take only the ones written or edited
   *  since, unless sent again on purpose (AssistantTurnInput.comments "all"), or the reply to this one failed. */
  notes?: string[];
  /** A user message the app sent for them: work the chat started failed, and the chat answers that by itself (api/assistant.ts wake). */
  woke?: true;
  /** A server-initiated prompt turn (e.g. revisePrompt, directorPass): not typed by the human, so the UI can render it cleanly. */
  internal?: true;
  /** A reply that ended: how long it worked (ms), shown as "Worked for 1m 12s". */
  took?: number;
  /** What the reply did on the way, one line per tool it used ("Looking through Review"), shown as it works. */
  steps?: string[];
  /** The computer disappeared mid-turn, as distinct from Stop or a provider refusal. */
  interrupted?: true;
  /** Where to check the files if a turn loses its connection. */
  runner?: { computer: string; url: string; receipts?: AssistantReceipt[] };
  /** The latest verified milestone of this reply, saved before the next long operation. */
  checkpoint?: { completed: string; evidence: string; next: string; status?: "working" | "waiting" | "complete"; handoff?: true; unfinished?: true };
  /** The current step and the last change the app saw. Connection checks never advance these times. */
  progress?: { started: number; changed: number; count: number; result?: string; completed?: string };
  /** A Resume message names the interrupted reply. A later attempt has its own reply id. */
  resumeOf?: string;
  /** What the reply started or opened that the user can look at (a Workshop session, an edit, a link): a card each. */
  work?: AssistantWork[];
  /** Things the reply asked to do on the user's Mac (a command, a file change, a read outside its folder): Allow / Deny each. */
  approvals?: AssistantApproval[];
  /** Videos the reply shows in the chat (show_video): a small player each. */
  media?: AssistantMedia[];
  /** The chosen opening stays with the answer even when the offer leaves the context window. */
  openingChoice?: AssistantMedia;
  /** Answers the reply offers as buttons (offer_choices): a press sends that one as the user's message. */
  choices?: string[];
  /** A proposed edit awaiting feedback. Only the sample is offered for approval. */
  editPlan?: true;
  /** Start a new production here, or leave the previous film behind for a simple edit. */
  production?: boolean;
  /** The reply asks for a folder on the user's computer (ask_folder): in the Mac app a Choose a folder button under it; the chosen folder goes with their next message. */
  folderAsk?: { why: string };
  /** A tool needs the person first (contracts/library.ts ActionNeeded): the chat card under the reply. */
  action?: ActionNeeded;
  /** Questions the reply put before deleting, publishing or sending something: a Yes / No card each. */
  confirms?: AssistantConfirm[];
  /**
   * Pictures by name (served by GET /api/assistant/images/:id): a user message's attachments, shown small; a reply's own
   * finished pictures (show_picture), shown at the chat's width with a Download each. `pasted`: a user message's pastes by name.
   */
  images?: Array<{ id: string; name: string }>;
  pasted?: string[];
  /** Videos and recordings sent with a user message (api/assistant-files.ts), by name; `uploading` until the file is in. */
  files?: Array<{ id: string; name: string; uploading?: true }>;
  /** Videos dropped in the Mac app with a user message: their paths on the user's computer (nothing uploaded). */
  localFiles?: string[];
  /** Media Library clips dragged into a user message: already in the library, nothing uploaded; the tools take versionId. */
  clips?: AssistantClip[];
  /** Workspace items tagged in a user message (`@` references, `/` skills, or a Media Library folder dragged in). */
  refs?: AssistantRef[];
  /** Files the iPhone app sent with a user message as Media Library adds (the turn's `uploads`): its reply waits until each is ready. */
  adds?: AssistantAdd[];
  /**
   * A reply that carries on once a file on the user's computer is on the server (a tool needs it there): the dock that
   * still has that file uploads it, then names the upload (`id`). `to` is the tool's name ("Review").
   */
  send?: { path: string; name: string; to: string; id?: string };
  /**
   * A reply that hasn't started (status "thinking"): it waits for the message's videos to finish uploading ("videos",
   * with how many), for the reply before it to end ("reply"), or for the message's Media Library adds to be ready
   * ("files"). `text` is the line to show: "Waiting for 2 videos". `failed`: one of those files stopped (its copy to the
   * main computer, or its blur) and waits for its retry: POST /api/library/:libraryId/assets/:assetId/intake/retry for a
   * copy, the Face Blur plug-in's own retry with `versionId` for a blur. The reply goes on by itself after it.
   */
  wait?: { for: "videos" | "reply" | "files" | "computer"; videos?: number; text: string; failed?: { part: "copy" | "blur"; libraryId: string; assetId: string; versionId: string } };
  /** Folders dropped in the Mac app with a user message: their paths on the user's computer (nothing uploaded). */
  folders?: string[];
  /** The highlighted text a user message asked about. */
  quote?: string;
  /** A scheduled task's run: its prompt, posted as the user's message (api/automations.ts). */
  task?: { id: string; name: string };
}

/** An unqualified status question is answered from this chat without starting a new run. */
export const statusQuestion = (m: AssistantMessage) =>
  m.role === "user" && !m.internal && !m.woke && !m.resumeOf &&
  /^(?:status(?: update)?|progress(?: update)?|any updates?)\s*[?.!]*$/i.test(m.text.trim()) &&
  !m.files?.length && !m.images?.length && !m.pasted?.length && !m.localFiles?.length &&
  !m.clips?.length && !m.folders?.length && !m.adds?.length && !m.refs?.length && !m.quote;

/** Locally answered status checks leave the active turn and its reset controls in place. */
export function lastWorkMessage(messages: AssistantMessage[]): AssistantMessage | undefined {
  let end = messages.length;
  while (end >= 2 && messages[end - 1]?.role === "assistant" && messages[end - 1]?.status === "done" && statusQuestion(messages[end - 2]!)) end -= 2;
  return messages[end - 1];
}

/**
 * One thing a reply started or opened, as a card in the chat (one per thing: the same id updates it). href is an app
 * path ("/workshop/sessions/<id>") or, for kind "link", a full URL. A running card may stay running after the reply
 * ends: the Workshop's writer and an editor job carry on by themselves.
 */
export interface AssistantWork {
  id: string;
  /** background: work the chat's AI left running on the user's computer when its reply ended (no page of its own: `href` is ""). */
  kind: "workshop" | "edit" | "review" | "automation" | "link" | "notes" | "captions" | "background";
  title: string;
  href: string;
  /** stopped: it ended before it finished (a Stop, a cancel, a delete, a server restart), so nothing runs any more. */
  status: "running" | "done" | "failed" | "stopped";
  detail?: string;
  /** When a background task began and last reported a change. */
  started?: number;
  changed?: number;
  /** What the chat does once this work ends done (workEnded): the tool's text. Kept on the saved card; the page never gets it. */
  resume?: string;
}

/**
 * Live state of a ready cut card in the chat, filled in by GET /api/assistant (never written to disk):
 * - "replaced": a newer version exists in Review (`latest` is its version number)
 * - "updating": a newer version is currently being made (`rejected` may also be true when this cut was rejected first)
 * - "rejected": marked Rejected in Review (by the person or the assistant)
 * - "changes": Changes requested in Review
 * - "approved": Approved in Review
 * - "removed": the Review video is in the trash
 */
export type CutState = "replaced" | "updating" | "rejected" | "changes" | "approved" | "removed";

/**
 * A video shown in the chat: src plays it (a same-origin route the signed-in browser can stream, with byte ranges),
 * poster is its still, href the app page that opens it (/review/<id>?v=<n>). duration in seconds.
 */
export interface AssistantMedia {
  /** An answer preview. Times are relative to the playable file. */
  opening?: { start: number; end: number; libraryId?: string; versionId?: string;
    timeline?: { edit: string; version: string; artifact: string; revision: number; in_s: number; out_s: number;
      requested: { in_s: number; out_s: number; handles_s?: number } } };
  id: string;
  kind: "video";
  title: string;
  src: string;
  poster?: string;
  href: string;
  duration?: number;
  /**
   * A cut waiting in Review (an editor's ready line, workEnded `media`): under the player the app's own buttons, never words
   * sent to the AI: Open in Review (`href`), Open in Editor (`editor`, that version's timeline; no button without it), Reject
   * (marks Rejected in Review) and, when `next` is set ("B-roll", "cards"), an "Add <next>" button that POSTs
   * /api/review/assets/<asset>/approval to queue that pass. Without `next`, final approval stays in Review.
   * `state`, `latest`, `rejected`, `comments` and `openComments` are computed live when the chat is read (absent = current version, awaiting review, no comments).
   * `shown`: a reply showed it because it was asked to (show_video). Its comments are this chat's to do only when the chat has a ready line of that video too.
   */
  cut?: { asset: string; n: number; next?: string; editor?: string; shown?: true; state?: CutState; latest?: number; rejected?: true; comments?: number; openComments?: number; symbolic?: SymbolicMeta };
}

/**
 * One thing the assistant asked to do on the user's Mac. summary says it in plain words, detail is the exact command
 * or path. POST /api/assistant/approvals/:id { allow } answers it; unanswered after 10 minutes it is "expired" (a no).
 */
export interface AssistantApproval {
  id: string;
  tool: string;
  summary: string;
  detail: string;
  at: number;
  status: "waiting" | "allowed" | "denied" | "expired";
}

/**
 * A question the assistant put before a tool deleted, published or sent something. POST /api/assistant/confirms/:id
 * { yes } answers it: Yes runs the tool as the person and the card says how it went ("done", or "failed" with why in
 * `result`); No drops it ("no").
 */
export interface AssistantConfirm {
  skill?: import("./skills").SkillProposal;
  id: string;
  question: string;
  at: number;
  status: "waiting" | "done" | "failed" | "no";
  result?: string;
  /** The buttons' words when Yes / No would read wrong. */
  yes?: string;
  no?: string;
  /** What the confirmed call started when its work continues in the background. */
  doneLabel?: string;
}

/** A key the assistant asked for (ask_secret): shown as a password box in the dock. */
export interface AssistantPending {
  env: string;
  name: string;
  why: string;
}

/** A picture sent with a message (dropped, pasted or a screenshot): PNG, JPEG, WebP or GIF, base64 without the data: prefix. */
export interface AssistantImage {
  name: string;
  type: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  data: string;
}

/** Long text pasted into the box, sent as a file beside the message instead of in it. */
export interface AssistantPaste {
  name: string;
  text: string;
}

/** What the user is looking at when they send (the dock fills it in): the page, and any text they highlighted. */
export interface AssistantContext {
  path: string;
  title: string;
  /** Text highlighted on the page and sent to the chat ("Ask about this"). */
  selection?: string;
  /** A few lines that say what's on screen: the page's headings and the open item's name. */
  visible?: string;
  /** The browser's IANA time zone, so a task the assistant schedules runs on the person's clock. */
  timezone?: string;
  /** Sent from the Mac app, whose own open panel can choose a folder (ask_folder). */
  mac?: boolean;
  /** The window's own id (lib/sync.ts clientId): the editor commands run on the timeline open in it (api/editor/nle-bridge.ts). */
  client?: string;
}

/** POST /api/assistant/turn's body. */
export interface AssistantTurnInput {
  text: string;
  inline?: InlineAttachment[];
  images?: AssistantImage[];
  pasted?: AssistantPaste[];
  /**
   * Ids of videos or recordings (POST /api/assistant/files). One may still be uploading: the message is saved at once and
   * its reply waits (`wait`) until the last part is in, then runs. More messages while a reply waits or runs queue behind it.
   */
  files?: string[];
  /**
   * The client keeps uploading this message's videos after its reply ends (`videosLater` on the view): the reply starts at
   * once, is told which videos are still on their way, and the tools that take them wait for them.
   */
  later?: true;
  /** Retry: the chat's last question is asked again in place, its failed reply dropped, instead of a new message. */
  again?: true;
  /** Resume this interrupted reply after checking its existing work. */
  resumeOf?: string;
  /** Which of the user's open Review comments this message takes to the AI (the view's `openNotes`): absent = the ones no
   *  message took yet, false = none (the box's tick off), "all" = those and the ones already sent, again. */
  comments?: false | "all";
  /**
   * Ids of the caller's own Media Library uploads (POST /api/library/here/uploads, the iPhone app's upload road) for the
   * files sent with the message: each is a Media Library add (AssistantAdd). The message is saved at once and its reply
   * waits (`wait`), for as long as it takes, until every one is in the library and ready (GET /api/library/:id/intake).
   */
  uploads?: string[];
  /** Videos dropped in the Mac app: their absolute paths on the user's computer, read where they are (nothing uploads). */
  localFiles?: string[];
  /** Folders dropped in the Mac app: their absolute paths on the user's computer, pointed at where they lie. */
  paths?: string[];
  /** Media Library clips dragged in, by version id: only the chat's workspace's library's (400 otherwise); nothing uploads. */
  clips?: string[];
  /** Workspace items tagged with `@` or `/` (or a Media Library folder dragged in): verified in the chat's workspace. */
  refs?: AssistantRefInput[];
  context?: AssistantContext;
  /** The workspace picked for a new chat; a chat that has one keeps it (AssistantChat.workspace). */
  workspace?: string;
  /** The AI this chat is sent to from now on, one of the person's own (400 when it isn't, or can't run); null = back to
   *  their default. Absent: the chat keeps what it has. */
  ai?: Selection | null;
}

/** A Media Library clip with a user message: the asset, the version the tools take (editor_create sources), its title. */
export interface AssistantClip {
  id: string;
  versionId: string;
  title: string;
}

/** Kinds of workspace items that can be tagged in a chat message (`@` references, `/` skills, or a dragged library folder). */
export const ASSISTANT_REF_KINDS = [
  "libraryFolder",
  "workshop",
  "workshopPiece",
  "editingStyle",
  "animationStyle",
  "carouselStyle",
  "edit",
  "review",
  "knowledge",
  "skill",
] as const;
export type AssistantRefKind = (typeof ASSISTANT_REF_KINDS)[number];

/** Maximum number of tagged workspace references one message may carry. */
export const MAX_REFS = 20;

/** What the client sends for a tagged item: its kind and ids; the server verifies ownership and fills in title/detail. */
export interface AssistantRefInput {
  kind: AssistantRefKind;
  id: string;
  /** For `workshopPiece`: the piece's doc id inside Workshop project `id`. For `libraryFolder`: its library id (optional). */
  subId?: string;
}

/** A verified workspace reference kept on a user message and shown as a chip in the composer/history. */
export interface AssistantRef extends AssistantRefInput {
  title: string;
  /** Short secondary label (e.g. parent project name for a piece, or kind hint like "Editing style"). */
  detail?: string;
}

/** Stable key for deduplicating tagged workspace references. */
export const refKey = (r: Pick<AssistantRefInput, "kind" | "id" | "subId">): string =>
  `${r.kind}:${r.id}:${r.subId ?? ""}`;

/**
 * A file sent with a user message as a Media Library add: `id` is its upload there. `assetId` once the upload is in the
 * library: the clip it became, or the one the library had already. How far that clip is (held for the main computer,
 * being blurred, done, failed) is read from GET /api/library/:libraryId/intake?assets=<assetId>, never kept here.
 */
export interface AssistantAdd {
  id: string;
  name: string;
  libraryId: string;
  assetId?: string;
}

/** A video or recording dropped in the chat, uploaded in parts while the message goes (api/assistant-files.ts; kept 7 days). */
export interface AssistantFile {
  id: string;
  name: string;
  mime: string;
  size: number;
}

/** Where the assistant's use_file can send a dropped file: Video Notes, Review, Caption Studio or the Media Library. */
export const FILE_USES = ["notes", "review", "captions", "library"] as const;
export type AssistantFileUse = (typeof FILE_USES)[number];

/** An earlier conversation, kept when a new one starts (Earlier chats in the dock). */
export interface AssistantPast {
  id: string;
  /** Its first message, shortened. */
  title: string;
  /** When its last message was written. */
  at: number;
  count: number;
  /** A reply is still being written, waiting for its videos, queued, or has a running work card (edit, export, etc.). */
  working?: true;
  /** Settled (POST /chats/:id/settle) and nothing new in it since. */
  settled?: true;
}

/** One chat in GET /api/assistant/chats. */
export interface AssistantChat {
  id: string;
  /** Its first message, shortened, or a scheduled task's name; "Conversation" while it is empty. */
  title: string;
  /** Its newest message's time (ms); an empty chat's, when it was made. */
  at: number;
  /** Its newest message with words, on one line, shortened. */
  last: string;
  count: number;
  /** The web dock's open chat (GET /api/assistant). */
  open?: true;
  /** A reply is being written, waits for its videos or its turn, or a work card it started is still running. */
  working?: true;
  /** No reply is being written; only a background work card (an edit, export, captions, etc.) is still running. */
  processing?: true;
  /** When the active reply or running work card's message started (ms), so WorkingFor stays accurate across follow-ups. */
  workingSince?: number;
  /** A reply in it waits for the person: an Allow / Deny, a Yes / No card, or a key's box. */
  asks?: true;
  /** Its newest reply ended after the person last sent a message in it or looked at it (POST /chats/:id/seen). */
  unread?: true;
  /** Settled (POST /chats/:id/settle) and nothing new in it since: folded away on every device. */
  settled?: true;
  /** Pinned (POST /chats/:id/pin), and when: at the top of the list on every device, the newest pin first. Pinning
   *  un-settles a chat and ends its snooze; settling un-pins it. */
  pinned?: number;
  /** Put away until this time (ms; POST /chats/:id/snooze): out of the list till then. It is back sooner when it
   *  asks something or a reply in it fails, and when the person sends a message in it. */
  snoozed?: number;
  /** Back from being put away and not looked at since. */
  woke?: true;
  /** Its newest reply was stopped by a usage limit (AssistantMessage.limit). */
  limited?: true;
  /** What it last made or opened: its newest card (an edit, a Workshop session, a Review video). */
  on?: Pick<AssistantWork, "kind" | "title">;
  /** The workspace it works in (a Workshop project's id): set by its first message. */
  workspace?: string;
  /** Its own AI (AssistantTurnInput.ai); absent = the person's default. */
  ai?: Selection;
}

export interface AssistantView {
  /** The open chat's id (a scheduled task posts in a chat by id; ?chat=<id> on any page opens one). */
  id: string;
  provider: AssistantProvider;
  /** The AI's name ("Codex", "Claude Code (work)"), "" when none is connected. */
  aiName: string;
  /** Whether that AI has Creator Toolset's tools (Claude Code, Codex, Gemini CLI and Grok; the others answer from the message). */
  tools: boolean;
  messages: AssistantMessage[];
  /** The interrupted reply that can be resumed in this chat. */
  resumable?: string;
  /** Earlier conversations, newest first. */
  past: AssistantPast[];
  pending: AssistantPending | null;
  /** This server takes a message whose videos are still uploading (POST /turn with their ids) and queues messages sent
   *  while a reply runs. Absent on older servers: there a client posts only after its uploads are done. */
  sendNow?: true;
  /** A turn sent with `later` starts at once, without waiting for its videos. Absent on older servers: the reply waits. */
  videosLater?: true;
  /** This server takes a message's files as Media Library uploads (the turn's `uploads`) and holds the reply until each
   *  is ready. Absent on older servers: there a client sends them as `files`. */
  adds?: true;
  /** The user's open Review comments on this chat's videos, by id (api/assistant.ts noteSplit): `fresh` no message took
   *  to the AI yet (the next one does), `told` already sent and still open. Absent: none. */
  openNotes?: { fresh: string[]; told: string[] };
  /** The chat is put away until this time (ms; POST /chats/:id/snooze), as AssistantChat.snoozed. */
  snoozed?: number;
  /** The workspace the chat works in, once its first message has set it (AssistantChat.workspace). */
  workspace?: string;
  /** The chat's own AI while it can run; absent = the default answers it (`aiName`, `provider` and `tools` are of the
   *  AI that answers, either way). */
  ai?: Selection;
  /** What answers a chat with no AI of its own (the person's default for the assistant). */
  defaultAi?: Selection;
  /** A page the assistant opened for the user (navigate); the dock moves there and acks it. One per account, from any chat. */
  navigate: string | null;
  /** This server has the many-chats routes (GET /chats, /chats/:id, its /turn) and writes replies in different chats at
   *  the same time. Absent on older servers: there only the open chat routes exist and replies run one at a time. */
  chats?: true;
}

/** One live Editor edit created in a chat, shown in the Delete chat dialog so the user can move it to Trash too. */
export interface ChatCleanupEdit extends CleanupEdit {
  /** At least one of its live Review drafts has an active share link. */
  shared?: true;
  /** Another chat (e.g. a branch) also references this edit. */
  inOtherChat?: true;
}

export interface ChatCleanupView {
  edits: ChatCleanupEdit[];
}
