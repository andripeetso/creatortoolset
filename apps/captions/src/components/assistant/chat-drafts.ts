import { storedInline } from "./draft-inline";
import { create } from "zustand";
import type { Selection } from "@contracts/providers";
import { EMPTY_DRAFT, draftEmpty, folderName, type Draft, type DraftFile } from "./draft";

const STORAGE_KEY = "ct-chat-drafts";

/**
 * An unsent new chat kept locally until it is sent or discarded. It owns its own workspace, picked page, AI choice and
 * composer contents so opening another chat never clears or switches it.
 */
export type NewChatDraft = {
  id: string;
  workspaceId: string | null;
  /** The page beside this draft (e.g. a Workshop project or edit), or null for "Something new". */
  pagePath: string | null;
  ai?: Selection | null;
  draft: Draft;
  quote: string | null;
  updatedAt: number;
};

/** Whether a draft has anything worth pinning in the sidebar and keeping across chat switches. */
export const hasDraftContent = (d: Pick<NewChatDraft, "draft" | "quote">): boolean =>
  !draftEmpty(d.draft) || !!d.quote?.trim();

/** One-line label for a draft card in the sidebar: its words, quote, or attached items. */
export function draftPreview(d: Pick<NewChatDraft, "draft" | "quote">): string {
  const words = d.draft.text.replace(/\s+/g, " ").trim();
  if (words) return words;
  const quoted = d.quote?.replace(/\s+/g, " ").trim();
  if (quoted) return `«${quoted}»`;
  const parts = [
    ...d.draft.files.map((f) => f.name),
    ...d.draft.folders.map(folderName),
    ...d.draft.clips.map((c) => c.title),
    ...d.draft.refs.map((r) => r.title),
    ...d.draft.pasted.map((p) => p.name),
    d.draft.images.length ? `${d.draft.images.length} picture${d.draft.images.length === 1 ? "" : "s"}` : "",
  ].filter(Boolean);
  return parts.join(", ") || "New chat";
}

type Stored = {
  drafts: NewChatDraft[];
  activeDraftId: string | null;
  replyDrafts: Record<string, Draft>;
};

const stripFile = (f: DraftFile): DraftFile | null => {
  if (!f.path && !f.id) return null;
  const { file: _drop, ...rest } = f;
  return rest;
};

const serializeDraft = (d: Draft, keepImages: boolean): Draft => ({
  ...d,
  inline: storedInline(d, keepImages),
  images: keepImages ? d.images : [],
  files: d.files.map(stripFile).filter((f): f is DraftFile => f !== null),
});

function readStored(): Stored {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as Partial<Stored> | null;
    const drafts = Array.isArray(raw?.drafts)
      ? raw.drafts
          .filter((d): d is NewChatDraft => !!d && typeof d.id === "string" && !!d.draft)
          .map((d) => ({
            id: d.id,
            workspaceId: typeof d.workspaceId === "string" ? d.workspaceId : null,
            pagePath: typeof d.pagePath === "string" ? d.pagePath : null,
            ...(d.ai !== undefined ? { ai: d.ai } : {}),
            draft: { ...EMPTY_DRAFT, ...d.draft },
            quote: typeof d.quote === "string" ? d.quote : null,
            updatedAt: typeof d.updatedAt === "number" ? d.updatedAt : Date.now(),
          }))
          .filter(hasDraftContent)
      : [];
    const activeDraftId = typeof raw?.activeDraftId === "string" && drafts.some((d) => d.id === raw.activeDraftId) ? raw.activeDraftId : null;
    const replyDrafts: Record<string, Draft> = {};
    if (raw?.replyDrafts && typeof raw.replyDrafts === "object") {
      for (const [k, v] of Object.entries(raw.replyDrafts)) {
        if (!v || typeof v !== "object") continue;
        const next: Draft = { ...EMPTY_DRAFT, ...v };
        if (!draftEmpty(next)) replyDrafts[k] = next;
      }
    }
    return { drafts, activeDraftId, replyDrafts };
  } catch {
    return { drafts: [], activeDraftId: null, replyDrafts: {} };
  }
}

function writeStored(s: Stored): void {
  const build = (keepImages: boolean): Stored => {
    const drafts = s.drafts
      .map((d) => ({ ...d, draft: serializeDraft(d.draft, keepImages) }))
      .filter(hasDraftContent);
    const replyDrafts: Record<string, Draft> = {};
    for (const [k, v] of Object.entries(s.replyDrafts)) {
      const clean = serializeDraft(v, keepImages);
      if (!draftEmpty(clean)) replyDrafts[k] = clean;
    }
    const activeDraftId = s.activeDraftId && drafts.some((d) => d.id === s.activeDraftId) ? s.activeDraftId : null;
    return { drafts, activeDraftId, replyDrafts };
  };
  const save = (data: Stored) => {
    if (!data.drafts.length && !Object.keys(data.replyDrafts).length) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  };
  try {
    save(build(true));
  } catch {
    try {
      save(build(false));
    } catch {
      /* blocked or full: drafts stay in memory */
    }
  }
}

const makeId = () =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `draft-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

type DraftPatch = Partial<Pick<NewChatDraft, "workspaceId" | "pagePath" | "ai" | "quote">> & {
  draft?: Draft | ((cur: Draft) => Draft);
};

interface ChatDraftsState extends Stored {
  /** Start a new draft. A late dictation can be parked without changing the open chat. */
  startDraft: (opts: { workspaceId: string | null; pagePath?: string | null; draft?: Draft; quote?: string | null; ai?: Selection | null; background?: boolean }) => string;
  /** Focus an existing parked draft (pruning any other empty draft). */
  openDraft: (id: string) => NewChatDraft | null;
  /** Leave the active draft to view a real chat: non-empty drafts stay parked, empty ones are pruned. */
  leaveDraft: () => void;
  /** Update fields or composer contents on one draft. */
  updateDraft: (id: string, patch: DraftPatch) => void;
  /** Remove a draft (sent or discarded). */
  removeDraft: (id: string) => void;
  /** Move the next message into the accepted chat, or park it separately if the first one failed. */
  finishFirst: (id: string, chat?: string) => void;
  /** Update the unsent reply box for an already-started chat. */
  setReplyDraft: (chatId: string, updater: Draft | ((cur: Draft) => Draft)) => void;
  /** Clear the unsent reply box for an already-started chat. */
  clearReplyDraft: (chatId: string) => void;
  /** Reset in-memory store (for tests). */
  reset: () => void;
}

const SAVE_DELAY = 250;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let pendingSave: Stored | null = null;

/** Flush any debounced draft write to localStorage right away (called on pagehide and in tests). */
export function flushChatDrafts(): void {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!pendingSave) return;
  const data = pendingSave;
  pendingSave = null;
  writeStored(data);
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushChatDrafts);
}

const commit = (s: Stored): Stored => {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  pendingSave = null;
  writeStored(s);
  return s;
};

const commitLazy = (s: Stored): Stored => {
  pendingSave = s;
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = setTimeout(flushChatDrafts, SAVE_DELAY);
  return s;
};

export const useChatDrafts = create<ChatDraftsState>((set, get) => ({
  ...readStored(),
  startDraft: ({ workspaceId, pagePath = null, draft = EMPTY_DRAFT, quote = null, ai, background }) => {
    const id = makeId();
    const entry: NewChatDraft = {
      id,
      workspaceId,
      pagePath,
      ...(ai !== undefined ? { ai } : {}),
      draft,
      quote,
      updatedAt: Date.now(),
    };
    set((s) =>
      commit({
        drafts: [entry, ...(background ? s.drafts : s.drafts.filter(hasDraftContent))],
        activeDraftId: background ? s.activeDraftId : id,
        replyDrafts: s.replyDrafts,
      }),
    );
    return id;
  },
  openDraft: (id) => {
    const found = get().drafts.find((d) => d.id === id) ?? null;
    if (!found) return null;
    set((s) =>
      commit({
        drafts: s.drafts.filter((d) => d.id === id || hasDraftContent(d)),
        activeDraftId: id,
        replyDrafts: s.replyDrafts,
      }),
    );
    return found;
  },
  leaveDraft: () =>
    set((s) =>
      commit({
        drafts: s.drafts.filter(hasDraftContent),
        activeDraftId: null,
        replyDrafts: s.replyDrafts,
      }),
    ),
  updateDraft: (id, patch) =>
    set((s) => {
      let changed = false;
      const drafts = s.drafts.map((d) => {
        if (d.id !== id) return d;
        changed = true;
        const nextDraft = patch.draft === undefined ? d.draft : typeof patch.draft === "function" ? patch.draft(d.draft) : patch.draft;
        return {
          ...d,
          ...(patch.workspaceId !== undefined ? { workspaceId: patch.workspaceId } : {}),
          ...(patch.pagePath !== undefined ? { pagePath: patch.pagePath } : {}),
          ...("ai" in patch ? { ai: patch.ai } : {}),
          ...(patch.quote !== undefined ? { quote: patch.quote } : {}),
          draft: nextDraft,
          updatedAt: Date.now(),
        };
      });
      return changed ? commitLazy({ drafts, activeDraftId: s.activeDraftId, replyDrafts: s.replyDrafts }) : s;
    }),
  removeDraft: (id) =>
    set((s) =>
      commit({
        drafts: s.drafts.filter((d) => d.id !== id),
        activeDraftId: s.activeDraftId === id ? null : s.activeDraftId,
        replyDrafts: s.replyDrafts,
      }),
    ),
  finishFirst: (id, chat) =>
    set((s) => {
      const original = s.drafts.find((d) => d.id === id);
      if (!original) return s;
      const replyDrafts = { ...s.replyDrafts };
      const next = replyDrafts[id];
      delete replyDrafts[id];
      let drafts = s.drafts;
      if (chat) {
        drafts = drafts.filter((d) => d.id !== id);
        if (next) replyDrafts[chat] = next;
      } else if (next) {
        drafts = [{ ...original, id: makeId(), draft: next, quote: null, updatedAt: Date.now() }, ...drafts];
      }
      return commit({ drafts, activeDraftId: chat && s.activeDraftId === id ? null : s.activeDraftId, replyDrafts });
    }),
  setReplyDraft: (chatId, updater) =>
    set((s) => {
      const cur = s.replyDrafts[chatId] ?? EMPTY_DRAFT;
      const next = typeof updater === "function" ? updater(cur) : updater;
      const replyDrafts = { ...s.replyDrafts };
      if (draftEmpty(next)) delete replyDrafts[chatId];
      else replyDrafts[chatId] = next;
      return commitLazy({ drafts: s.drafts, activeDraftId: s.activeDraftId, replyDrafts });
    }),
  clearReplyDraft: (chatId) =>
    set((s) => {
      if (!(chatId in s.replyDrafts)) return s;
      const replyDrafts = { ...s.replyDrafts };
      delete replyDrafts[chatId];
      return commit({ drafts: s.drafts, activeDraftId: s.activeDraftId, replyDrafts });
    }),
  reset: () => {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    pendingSave = null;
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      /* ignore */
    }
    set({ drafts: [], activeDraftId: null, replyDrafts: {} });
  },
}));
