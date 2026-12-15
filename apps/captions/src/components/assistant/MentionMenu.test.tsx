// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_REFS } from "@contracts/assistant";
import { useAuth } from "@/lib/auth";
import { Composer } from "./Composer";
import { EMPTY_DRAFT, type Draft } from "./draft";
import { clearMentionCache, parseTrigger, stripTrigger } from "./mention-data";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("parseTrigger and stripTrigger", () => {
  it("detects @ and / at word boundaries and ignores emails, URLs, leading spaces, and newlines", () => {
    expect(parseTrigger("@", 1)).toEqual({ mode: "ref", start: 0, end: 1, query: "" });
    expect(parseTrigger("Make a reel with @winter", 24)).toEqual({ mode: "ref", start: 17, end: 24, query: "winter" });
    expect(parseTrigger("Use @ad copy", 12)).toEqual({ mode: "ref", start: 4, end: 12, query: "ad copy" });
    expect(parseTrigger("/", 1)).toEqual({ mode: "skill", start: 0, end: 1, query: "" });
    expect(parseTrigger("Please /hook", 12)).toEqual({ mode: "skill", start: 7, end: 12, query: "hook" });

    // Non-triggers
    expect(parseTrigger("hello@tinyacrobatics.com", 24)).toBeNull();
    expect(parseTrigger("https://tinyacrobatics.com/reel", 31)).toBeNull();
    expect(parseTrigger("Use @ ", 6)).toBeNull();
    expect(parseTrigger("/ ", 2)).toBeNull();
    expect(parseTrigger("a/b", 3)).toBeNull();
    expect(parseTrigger("@line1\nline2", 12)).toBeNull();
    expect(parseTrigger("@one two three four", 19)).toBeNull();
  });

  it("strips the trigger cleanly without leaving double spaces", () => {
    expect(stripTrigger("@win", { mode: "ref", start: 0, end: 4, query: "win" })).toEqual({ text: "", caret: 0 });
    expect(stripTrigger("Use @win now", { mode: "ref", start: 4, end: 8, query: "win" })).toEqual({ text: "Use now", caret: 4 });
    expect(stripTrigger("Use @win", { mode: "ref", start: 4, end: 8, query: "win" })).toEqual({ text: "Use ", caret: 4 });
    expect(stripTrigger("/hook tighten this", { mode: "skill", start: 0, end: 5, query: "hook" })).toEqual({ text: "tighten this", caret: 0 });
  });
});

describe("Composer @ and / MentionMenu", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;
  const origFetch = globalThis.fetch;

  const mockJson = (data: unknown) =>
    new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });

  beforeEach(() => {
    clearMentionCache();
    useAuth.setState({
      required: false,
      me: { username: "ada", role: "admin", cloud: false, off: [] },
      kind: "mac",
      viewedBy: null,
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("/api/skills")) {
        return mockJson({
          video: { slideshow: { on: false } },
          skills: [
            { id: "sk_1", name: "hook-doctor", place: "assistant", when: "Tighten opening hooks", body: "Improve hook.", on: true, createdAt: 1, updatedAt: 1 },
            { id: "sk_2", name: "caption-polish", place: "assistant", when: "Clean up spoken captions", body: "Polish.", on: true, createdAt: 1, updatedAt: 1 },
            { id: "sk_3", name: "disabled-skill", place: "assistant", when: "Off", body: "Off.", on: false, createdAt: 1, updatedAt: 1 },
            { id: "sk_4", name: "workshop-only", place: "workshop.write", when: "Workshop", body: "WS.", on: true, createdAt: 1, updatedAt: 1 },
          ],
        });
      }
      if (url === "/api/library") {
        return mockJson({ libraries: [{ id: "lib_1", name: "Library", storageKind: "local", settings: {} }] });
      }
      if (url === "/api/library/lib_1/collections") {
        return mockJson({
          collections: [
            { id: "col_aroll", name: "A-roll", parentId: null, kind: "smart", count: 42, createdBy: "ada" },
            { id: "col_broll", name: "B-roll", parentId: null, kind: "manual", count: 18, createdBy: "ada" },
            { id: "col_winter", name: "WinterPromo", parentId: "col_aroll", kind: "manual", count: 12, createdBy: "ada" },
            { id: "col_spring", name: "SpringPromo", parentId: "col_aroll", kind: "manual", count: 7, createdBy: "ada" },
          ],
        });
      }
      if (url.startsWith("/api/library/lib_1/assets")) {
        return mockJson({
          items: [
            { id: "ast_1", libraryId: "lib_1", kind: "video", title: "Tiny Acrobatics Intro", versionId: "v_1", versionN: 1, tags: [], aiTags: [], state: "ready", roll: "a" },
          ],
        });
      }
      if (url.startsWith("/api/library/lib_1/search")) {
        return mockJson([
          { asset: { id: "ast_2", libraryId: "lib_1", kind: "video", title: "Winter Cartwheel Take", versionId: "v_2", versionN: 1, tags: [], aiTags: [], state: "ready", roll: "b" } },
        ]);
      }
      if (url.startsWith("/api/workshop/sessions/ses_1/docs")) {
        return mockJson([
          { id: "doc_notes", sessionId: "ses_1", kind: "notes", title: "Notes", versions: [] },
          { id: "doc_ad", sessionId: "ses_1", kind: "ad", title: "Ad copy", versions: [] },
        ]);
      }
      if (url.startsWith("/api/workshop/sessions")) {
        return mockJson([
          { id: "ses_1", owner: "ada", title: "WinterPromoLaunch", query: "", sourceIds: [], sourceCount: 0, draftCount: 1, generating: false, createdAt: 1, updatedAt: 10 },
        ]);
      }
      if (url === "/api/workshop/context-files") {
        return mockJson([{ id: "ctx_1", title: "Tiny Acrobatics Brand Guide", name: "brand.md" }]);
      }
      if (url === "/api/editor/styles") {
        return mockJson({ styles: [{ id: "st_1", name: "Snappy Reels" }] });
      }
      if (url === "/api/editor/animation-styles") {
        return mockJson({ styles: [{ id: "an_1", name: "Bold Cards" }] });
      }
      if (url === "/api/designs/styles") {
        return mockJson({ styles: [{ id: "cs_1", name: "Minimal Slides" }] });
      }
      if (url.startsWith("/api/editor")) {
        return mockJson([{ id: "ed_1", name: "Launch Cut", createdAt: 1, updatedAt: 20 }]);
      }
      if (url === "/api/review") {
        return mockJson([{ id: "rev_1", name: "Final Review Cut", createdAt: 15, versions: [] }]);
      }
      return mockJson([]);
    }) as typeof fetch;
  });

  afterEach(() => {
    if (root) act(() => root!.unmount());
    host?.remove();
    globalThis.fetch = origFetch;
  });

  async function flush() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  function typeIn(textarea: HTMLDivElement, value: string) {
    act(() => {
      textarea.textContent = value;
      window.getSelection()?.collapse(textarea, textarea.childNodes.length);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  function mountBox(opts?: {
    onSend?: (draft: Draft) => void;
    onPickRef?: (ref: { kind: string; id: string; subId?: string; title: string; detail?: string }) => void;
    onAttachmentError?: (message: string) => void;
    initialDraft?: Draft;
  }) {
    const onSend = opts?.onSend ?? vi.fn<(draft: Draft) => void>();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const noop = () => {};
    let latestDraft: Draft = opts?.initialDraft ?? EMPTY_DRAFT;
    function Box() {
      const [draft, setDraft] = useState<Draft>(opts?.initialDraft ?? EMPTY_DRAFT);
      latestDraft = draft;
      return (
        <Composer
          draft={draft}
          setDraft={setDraft}
          onSend={onSend}
          onStop={noop}
          onFiles={noop}
          onPaste={() => false}
          onPickRef={opts?.onPickRef}
          onAttachmentError={opts?.onAttachmentError}
          quote={null}
          onDropQuote={noop}
          waiting={false}
          workspaceId="ws_tiny"
        />
      );
    }
    act(() => root!.render(<Box />));
    const textarea = host.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!;
    return { textarea, getDraft: () => latestDraft, onSend };
  }

  it("opens flat / skills list, filters live, and Enter selects a skill chip instead of sending", async () => {
    const { textarea, getDraft, onSend } = mountBox();
    typeIn(textarea, "Make this punchier /");
    await flush();

    const listbox = host!.querySelector('[role="listbox"]');
    expect(listbox).not.toBeNull();
    expect(listbox!.textContent).toContain("/hook-doctor");
    expect(listbox!.textContent).toContain("/caption-polish");
    expect(listbox!.textContent).not.toContain("/disabled-skill");
    expect(listbox!.textContent).not.toContain("/Photo slideshow");
    expect(listbox!.textContent).toContain("/Online documentary");
    expect(listbox!.textContent).not.toContain("/workshop-only");

    typeIn(textarea, "Make this punchier /cap");
    await flush();
    expect(listbox!.textContent).toContain("/caption-polish");
    expect(listbox!.textContent).not.toContain("/hook-doctor");

    act(() => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(getDraft().text).toBe("Make this punchier ");
    expect(getDraft().refs).toEqual([{ kind: "skill", id: "sk_2", title: "caption-polish", detail: "Skill" }]);
    expect(host!.querySelector('[role="listbox"]')).toBeNull();
    expect(host!.textContent).toContain("/caption-polish");

    // Removing the skill chip via its X button
    act(() => host!.querySelector<HTMLButtonElement>('button[aria-label="Remove caption-polish"]')!.click());
    expect(getDraft().refs).toEqual([]);
  });

  it("finds the built-in documentary by subject and inserts the stable format reference", async () => {
    const { textarea, getDraft } = mountBox();
    typeIn(textarea, "Use /faceless");
    await flush();
    const option = host!.querySelector<HTMLElement>('[role="option"]')!;
    expect(option.textContent).toContain("/Online documentary");
    act(() => option.click());
    expect(getDraft().refs).toEqual([{ kind: "skill", id: "video:documentary", title: "Online documentary", detail: "Built-in video skill" }]);
  });

  it("opens two-column @ browser, switches categories lazily, drills into projects and nested folders, and searches flat across everything", async () => {
    const { textarea, getDraft } = mountBox();
    const fetchMock = vi.mocked(globalThis.fetch);
    const calledUrls = () =>
      fetchMock.mock.calls.map(([input]) => (typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url));

    typeIn(textarea, "@");
    await flush();

    // Only the active category (Media Library) should be fetched on open — not Edits/Review/Projects yet
    expect(calledUrls()).toContain("/api/library");
    expect(calledUrls()).toContain("/api/library/lib_1/collections");
    expect(calledUrls().some((u) => u.startsWith("/api/review"))).toBe(false);
    expect(calledUrls().some((u) => u.startsWith("/api/editor"))).toBe(false);
    expect(calledUrls().some((u) => u.startsWith("/api/workshop/sessions"))).toBe(false);

    const listbox = host!.querySelector('[role="listbox"]')!;
    expect(listbox).not.toBeNull();
    expect(listbox.textContent).toContain("Media Library");
    expect(listbox.textContent).toContain("Projects");
    expect(listbox.textContent).toContain("Editing styles");
    expect(listbox.textContent).toContain("Visual styles");
    expect(listbox.textContent).toContain("Edits & Review");
    expect(listbox.textContent).toContain("Knowledge");
    expect(listbox.textContent).toContain("A-roll");

    // Drill into A-roll folder, then deeper into WinterPromo subfolder
    act(() => host!.querySelector<HTMLButtonElement>('button[aria-label="Open A-roll"]')!.click());
    await flush();
    expect(listbox.textContent).toContain("Use all of A-roll");
    expect(listbox.textContent).toContain("WinterPromo");
    expect(listbox.textContent).toContain("Tiny Acrobatics Intro");

    act(() => host!.querySelector<HTMLButtonElement>('button[aria-label="Open WinterPromo"]')!.click());
    await flush();
    const leftRail = listbox.querySelector(".border-r")!;
    // At depth 2, left rail shows true sibling subfolders of A-roll (WinterPromo & SpringPromo), not top-level B-roll
    expect(leftRail.textContent).toContain("A-roll"); // back button label
    expect(leftRail.textContent).toContain("WinterPromo");
    expect(leftRail.textContent).toContain("SpringPromo");
    expect(leftRail.textContent).not.toContain("B-roll");

    // Two Escapes step back to A-roll then back to top-level Types instead of closing
    act(() => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    act(() => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(host!.querySelector('[role="listbox"]')).not.toBeNull();
    expect(listbox.textContent).toContain("Projects");

    // Switch to Projects (lazy-loads /api/workshop/sessions) and drill into WinterPromoLaunch
    const projectsBtn = Array.from(listbox.querySelectorAll("button")).find((b) => b.textContent?.includes("Projects"))!;
    act(() => projectsBtn.click());
    await flush();
    expect(calledUrls().some((u) => u.startsWith("/api/workshop/sessions"))).toBe(true);
    expect(listbox.textContent).toContain("WinterPromoLaunch");

    act(() => host!.querySelector<HTMLButtonElement>('button[aria-label="Open WinterPromoLaunch"]')!.click());
    await flush();
    expect(listbox.textContent).toContain("Use all of WinterPromoLaunch");
    expect(listbox.textContent).toContain("Ad copy");

    // Pick the Ad copy piece
    const adCopyOpt = Array.from(listbox.querySelectorAll('[role="option"]')).find((el) => el.textContent?.includes("Ad copy"))!;
    act(() => (adCopyOpt as HTMLElement).click());
    expect(getDraft().refs).toEqual([
      { kind: "workshopPiece", id: "ses_1", subId: "doc_ad", title: "Ad copy", detail: "WinterPromoLaunch" },
    ]);

    // Typing @winter collapses into a flat cross-category search list and loads remaining categories
    typeIn(textarea, "@winter");
    await flush();
    const searchBox = host!.querySelector('[role="listbox"]')!;
    expect(searchBox.textContent).toContain("WinterPromo");
    expect(searchBox.textContent).toContain("WinterPromoLaunch");
    expect(searchBox.textContent).toContain("Library");
    expect(searchBox.textContent).toContain("Project");
    expect(calledUrls().some((u) => u.startsWith("/api/review"))).toBe(true);
  });

  it("closes the open @ or / menu when clicking outside the composer", async () => {
    const { textarea } = mountBox();
    typeIn(textarea, "@");
    await flush();
    expect(host!.querySelector('[role="listbox"]')).not.toBeNull();

    // Pointer down outside the composer closes the menu
    act(() => {
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(host!.querySelector('[role="listbox"]')).toBeNull();
  });

  it("supports Alt+1..6 (and left-rail 1..6) category jumps, keeps Enter from sending while empty/loading, and leaves digit search and other modifiers untouched", async () => {
    const { textarea, getDraft, onSend } = mountBox();
    typeIn(textarea, "@");
    await flush();

    const listbox = host!.querySelector('[role="listbox"]')!;
    const leftRail = listbox.querySelector(".border-r")!;
    const keys = Array.from(leftRail.querySelectorAll("button[aria-keyshortcuts]")).map((el) => el.getAttribute("aria-keyshortcuts"));
    expect(keys).toEqual(["Alt+1", "Alt+2", "Alt+3", "Alt+4", "Alt+5", "Alt+6"]);
    expect(leftRail.querySelectorAll("kbd").length).toBe(6);
    expect(listbox.className).toContain("inset-x-6");
    expect(listbox.className).toContain("border-b-0");

    // Plain digits right after @ pass through so searching names like @2026 works
    const plain2 = new KeyboardEvent("keydown", { key: "2", code: "Digit2", bubbles: true, cancelable: true });
    act(() => {
      textarea.dispatchEvent(plain2);
    });
    expect(plain2.defaultPrevented).toBe(false);

    // Cmd+2 and out-of-range Alt+7 are ignored
    const cmd2 = new KeyboardEvent("keydown", { key: "2", code: "Digit2", metaKey: true, bubbles: true, cancelable: true });
    const alt7 = new KeyboardEvent("keydown", { key: "7", code: "Digit7", altKey: true, bubbles: true, cancelable: true });
    act(() => {
      textarea.dispatchEvent(cmd2);
      textarea.dispatchEvent(alt7);
    });
    expect(cmd2.defaultPrevented).toBe(false);
    expect(alt7.defaultPrevented).toBe(false);

    // Alt+4 (simulating macOS Option+4 where e.key is "¢" and e.code is "Digit4") jumps to Visual styles
    const alt4 = new KeyboardEvent("keydown", { key: "¢", code: "Digit4", altKey: true, bubbles: true, cancelable: true });
    act(() => {
      textarea.dispatchEvent(alt4);
    });
    expect(alt4.defaultPrevented).toBe(true);
    expect(textarea.textContent).toBe("@");

    // Pressing Enter while Visual styles is still loading does NOT send the raw "@" message
    const earlyEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => {
      textarea.dispatchEvent(earlyEnter);
    });
    expect(earlyEnter.defaultPrevented).toBe(true);
    expect(onSend).not.toHaveBeenCalled();

    await flush();
    expect(listbox.textContent).toContain("Bold Cards");

    // Moving to the left rail with ArrowLeft lets plain "2" jump to Projects, and Enter picks its first item
    act(() => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    });
    const rail2 = new KeyboardEvent("keydown", { key: "2", code: "Digit2", bubbles: true, cancelable: true });
    act(() => {
      textarea.dispatchEvent(rail2);
    });
    expect(rail2.defaultPrevented).toBe(true);
    await flush();
    expect(listbox.textContent).toContain("WinterPromoLaunch");

    act(() => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(getDraft().refs).toEqual([{ kind: "workshop", id: "ses_1", title: "WinterPromoLaunch", detail: "Project" }]);

    // Reopen @, drill into A-roll, and verify Alt+2 is not hijacked while drilled in
    typeIn(textarea, "@");
    await flush();
    act(() => host!.querySelector<HTMLButtonElement>('button[aria-label="Open A-roll"]')!.click());
    await flush();
    const drillAlt2 = new KeyboardEvent("keydown", { key: "™", code: "Digit2", altKey: true, bubbles: true, cancelable: true });
    act(() => {
      textarea.dispatchEvent(drillAlt2);
    });
    expect(drillAlt2.defaultPrevented).toBe(false);
  });

  it("keeps picked @ refs, / skills, and library clips inline at the cursor position and syncs removal", async () => {
    const { textarea, getDraft } = mountBox();

    // Tag mid-sentence: place caret right after "@win" in "Edit @win now"
    act(() => {
      textarea.textContent = "Edit @win now";
      window.getSelection()?.collapse(textarea.firstChild!, 9);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();

    const folderOpt = Array.from(host!.querySelectorAll('[role="option"]')).find((el) => el.textContent?.includes("WinterPromo"))!;
    act(() => (folderOpt as HTMLElement).click());

    expect(getDraft().text).toBe("Edit  now");
    expect(getDraft().refs).toEqual([{ kind: "libraryFolder", id: "col_winter", subId: "lib_1", title: "WinterPromo", detail: "Media Library" }]);
    expect(getDraft().inline).toMatchObject([{ kind: "refs", index: 0, at: 5 }]);
    expect(textarea.querySelector('[data-kind="refs"]')?.textContent).toBe("@WinterPromo");

    // Removing the top chip also removes the inline chip
    act(() => host!.querySelector<HTMLButtonElement>('button[aria-label="Remove WinterPromo"]')!.click());
    expect(getDraft().refs).toEqual([]);
    expect(getDraft().inline).toEqual([]);
    expect(textarea.querySelector('[data-kind="refs"]')).toBeNull();

    // Picking a library clip keeps it inline too
    typeIn(textarea, "Cut @");
    await flush();
    act(() => host!.querySelector<HTMLButtonElement>('button[aria-label="Open A-roll"]')!.click());
    await flush();
    const clipOpt = Array.from(host!.querySelectorAll('[role="option"]')).find((el) => el.textContent?.includes("Tiny Acrobatics Intro"))!;
    act(() => (clipOpt as HTMLElement).click());
    expect(getDraft().text).toBe("Cut ");
    expect(getDraft().clips).toMatchObject([{ versionId: "v_1", title: "Tiny Acrobatics Intro" }]);
    expect(getDraft().inline).toMatchObject([{ kind: "clips", index: 0, at: 4 }]);
    expect(textarea.querySelector('[data-kind="clips"]')?.textContent).toBe("Tiny Acrobatics Intro");
  });

  it("blocks duplicate refs when browser undo restores a deleted chip after re-tagging", async () => {
    const onAttachmentError = vi.fn();
    const { textarea, getDraft } = mountBox({ onAttachmentError });

    typeIn(textarea, "@win");
    await flush();
    const pickWinter = () => {
      const opt = Array.from(host!.querySelectorAll('[role="option"]')).find((el) => el.textContent?.includes("WinterPromo"))!;
      act(() => (opt as HTMLElement).click());
    };
    pickWinter();
    const originalChip = textarea.querySelector<HTMLElement>('[data-kind="refs"]')!;
    const oldKey = originalChip.dataset.attachment!;
    expect(getDraft().refs).toHaveLength(1);

    // Delete the inline chip in the editor (browser Backspace), then re-tag the same item
    act(() => {
      originalChip.remove();
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(getDraft().refs).toEqual([]);

    typeIn(textarea, "@win");
    await flush();
    pickWinter();
    expect(getDraft().refs).toHaveLength(1);

    // Simulate Cmd+Z restoring the old removed chip node with its original key
    const restored = document.createElement("span");
    restored.dataset.attachment = oldKey;
    act(() => {
      textarea.append(restored);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(getDraft().refs).toHaveLength(1);
    expect(getDraft().inline).toHaveLength(1);
    expect(textarea.querySelectorAll("[data-attachment]")).toHaveLength(1);
    expect(onAttachmentError).toHaveBeenCalledWith("That item is already tagged");
  });

  it("blocks picking another ref at MAX_REFS and skips onPickRef", async () => {
    const onPickRef = vi.fn();
    const onAttachmentError = vi.fn();
    const fullRefs = Array.from({ length: MAX_REFS }, (_, i) => ({
      kind: "skill" as const,
      id: `sk_existing_${i}`,
      title: `skill-${i}`,
    }));
    const { textarea, getDraft } = mountBox({
      onPickRef,
      onAttachmentError,
      initialDraft: { ...EMPTY_DRAFT, refs: fullRefs },
    });

    typeIn(textarea, "Try @win");
    await flush();
    const opt = Array.from(host!.querySelectorAll('[role="option"]')).find((el) => el.textContent?.includes("WinterPromo"))!;
    act(() => (opt as HTMLElement).click());

    expect(getDraft().refs).toHaveLength(MAX_REFS);
    expect(onPickRef).not.toHaveBeenCalled();
    expect(onAttachmentError).toHaveBeenCalledWith(`Tag up to ${MAX_REFS} items at a time`);
  });
});
