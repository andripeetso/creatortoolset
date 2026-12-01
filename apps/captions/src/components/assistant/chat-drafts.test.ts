import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_DRAFT } from "./draft";
import { draftPreview, flushChatDrafts, hasDraftContent, useChatDrafts } from "./chat-drafts";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

describe("chat drafts", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", memoryStorage());
    useChatDrafts.getState().reset();
  });

  afterEach(() => {
    vi.useRealTimers();
    useChatDrafts.getState().reset();
    vi.unstubAllGlobals();
  });

  it("parks non-empty drafts when leaving and prunes empty ones", () => {
    const a = useChatDrafts.getState().startDraft({ workspaceId: "ws-a", pagePath: "/workshop/sessions/1" });
    expect(hasDraftContent(useChatDrafts.getState().drafts[0]!)).toBe(false);

    // leaving an empty draft drops it
    useChatDrafts.getState().leaveDraft();
    expect(useChatDrafts.getState().drafts).toHaveLength(0);
    expect(useChatDrafts.getState().activeDraftId).toBeNull();

    // typing into a draft parks it when switching away or starting a second draft
    const b = useChatDrafts.getState().startDraft({ workspaceId: "ws-a", pagePath: "/workshop/sessions/1" });
    useChatDrafts.getState().updateDraft(b, { draft: { ...EMPTY_DRAFT, text: "Edit my cafe footage" } });
    const c = useChatDrafts.getState().startDraft({ workspaceId: "ws-b" });
    expect(useChatDrafts.getState().activeDraftId).toBe(c);
    expect(useChatDrafts.getState().drafts.map((d) => d.id)).toEqual([c, b]);

    // opening the first draft prunes the empty second draft and restores workspace + page
    const opened = useChatDrafts.getState().openDraft(b);
    expect(opened?.workspaceId).toBe("ws-a");
    expect(opened?.pagePath).toBe("/workshop/sessions/1");
    expect(useChatDrafts.getState().drafts.map((d) => d.id)).toEqual([b]);
    expect(a).not.toBe(b);
  });

  it("debounces keystroke persistence to localStorage and flushes on demand", () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    const setSpy = vi.spyOn(storage, "setItem");
    vi.stubGlobal("localStorage", storage);
    useChatDrafts.getState().reset();

    const id = useChatDrafts.getState().startDraft({ workspaceId: "ws-a" });
    setSpy.mockClear();

    useChatDrafts.getState().updateDraft(id, { draft: { ...EMPTY_DRAFT, text: "H" } });
    useChatDrafts.getState().updateDraft(id, { draft: { ...EMPTY_DRAFT, text: "He" } });
    useChatDrafts.getState().updateDraft(id, { draft: { ...EMPTY_DRAFT, text: "Hello" } });
    expect(setSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(250);
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(storage.getItem("ct-chat-drafts")).toContain("Hello");

    setSpy.mockClear();
    useChatDrafts.getState().setReplyDraft("chat-1", { ...EMPTY_DRAFT, text: "Pending reply" });
    expect(setSpy).not.toHaveBeenCalled();
    flushChatDrafts();
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(storage.getItem("ct-chat-drafts")).toContain("Pending reply");
  });

  it("can restore a failed draft into the sidebar without stealing focus", () => {
    const a = useChatDrafts.getState().startDraft({ workspaceId: "ws-a", draft: { ...EMPTY_DRAFT, text: "Draft A" } });
    const snap = useChatDrafts.getState().drafts[0]!;
    useChatDrafts.getState().removeDraft(a);
    const b = useChatDrafts.getState().startDraft({ workspaceId: "ws-b", draft: { ...EMPTY_DRAFT, text: "Draft B" } });

    useChatDrafts.getState().restoreDraft(snap, false);
    expect(useChatDrafts.getState().activeDraftId).toBe(b);
    expect(useChatDrafts.getState().drafts.map((d) => d.id)).toEqual([a, b]);
  });

  it("persists non-empty drafts and reply drafts across reloads while keeping Mac file paths", async () => {
    const storage = memoryStorage();
    vi.stubGlobal("localStorage", storage);
    useChatDrafts.getState().reset();

    const id = useChatDrafts.getState().startDraft({ workspaceId: "ws-a", pagePath: "/workshop/sessions/cafe" });
    useChatDrafts.getState().updateDraft(id, {
      draft: {
        ...EMPTY_DRAFT,
        text: "Cut this reel",
        files: [
          { key: "mac", name: "cafe bday.wav", size: 100, pct: 100, done: true, path: "/tmp/cafe bday.wav" },
          { key: "mem", name: "unsaved.mov", size: 50, pct: 0, file: {} as File },
        ],
      },
    });
    useChatDrafts.getState().setReplyDraft("chat-1", { ...EMPTY_DRAFT, text: "Unsent reply" });
    flushChatDrafts();

    // in-memory state keeps the browser File handle during the session
    expect(useChatDrafts.getState().drafts[0]!.draft.files).toHaveLength(2);

    // after a reload, persisted state keeps the draft, Mac path, workspace, page, and reply draft
    vi.resetModules();
    const { useChatDrafts: reloaded } = await import("./chat-drafts");
    expect(reloaded.getState().activeDraftId).toBe(id);
    expect(reloaded.getState().drafts).toHaveLength(1);
    expect(reloaded.getState().drafts[0]!.workspaceId).toBe("ws-a");
    expect(reloaded.getState().drafts[0]!.pagePath).toBe("/workshop/sessions/cafe");
    expect(reloaded.getState().drafts[0]!.draft.files.map((f) => f.path)).toEqual(["/tmp/cafe bday.wav"]);
    expect(reloaded.getState().replyDrafts["chat-1"]?.text).toBe("Unsent reply");
  });

  it("summarizes draft text, quotes, or attachments for the sidebar card", () => {
    expect(draftPreview({ draft: { ...EMPTY_DRAFT, text: "  First line\nSecond line " }, quote: null })).toBe("First line Second line");
    expect(draftPreview({ draft: EMPTY_DRAFT, quote: "Hook idea" })).toBe("«Hook idea»");
    expect(
      draftPreview({
        draft: { ...EMPTY_DRAFT, files: [{ key: "1", name: "cafe bday.wav", size: 10, pct: 100, path: "/cafe bday.wav" }] },
        quote: null,
      }),
    ).toBe("cafe bday.wav");
  });
});
