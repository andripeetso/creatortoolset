// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { clearEditHistory, useStudio } from "@/lib/store";
import type { Cue } from "@/lib/types";
import { TranscriptPanel } from "./TranscriptPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { aiStatusMock, providersState } = vi.hoisted(() => ({
  aiStatusMock: vi.fn(() => Promise.resolve({ available: true, allowed: true })),
  providersState: { data: null as unknown },
}));

vi.mock("@/lib/refine", () => ({
  aiStatus: aiStatusMock,
}));

// Keep transcript renders independent of the switcher's API key fetch.
vi.mock("./settings/JobAiPicker", () => ({ JobAiSwitcher: () => null }));

vi.mock("@/lib/providers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/providers")>();
  return {
    ...actual,
    useProviders: () => ({ data: providersState.data, error: "", refresh: vi.fn() }),
  };
});

const providerView = (instance: string, model = "") => ({
  using: "own",
  own: {
    default: { instance, model, effort: "recommended" },
    jobs: {},
    instances: [],
  },
  devices: [],
  usage: [],
});

const cues: Cue[] = [
  {
    id: 1,
    start: 0,
    end: 2,
    words: [
      { id: 1, text: "First", start: 0, end: 1 },
      { id: 2, text: "line", start: 1, end: 2 },
    ],
  },
  {
    id: 2,
    start: 10,
    end: 12,
    words: [
      { id: 3, text: "all", start: 10, end: 11 },
      { id: 4, text: "naturly", start: 11, end: 12 },
    ],
  },
];

afterEach(() => {
  document.body.innerHTML = "";
  providersState.data = null;
  aiStatusMock.mockClear();
  vi.useRealTimers();
});

async function renderTranscript(rows: Cue[], currentTime: number) {
  useStudio.setState({
    cues: rows,
    words: rows.flatMap((c) => c.words),
    currentTime,
    playing: false,
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(<TranscriptPanel />));
  const editor = host.querySelector<HTMLElement>("[contenteditable='true']")!;
  const highlighted = (selector: string) =>
    Array.from(editor.querySelectorAll(selector), (el) => el.textContent?.trim());
  return { root, editor, highlighted };
}

it("tracks overlapping, unsorted lines across seeks and respects the word grace period", async () => {
  const overlap = {
    id: 3,
    start: 0.5,
    end: 3,
    words: [{ id: 5, text: "Also", start: 0.5, end: 3 }],
  };
  const { root, editor, highlighted } = await renderTranscript([cues[1], overlap, cues[0]], 11);
  const scroll = vi.spyOn(editor, "scrollTo");
  Object.defineProperty(editor.children[2], "offsetTop", { value: 120 });

  act(() => useStudio.setState({ currentTime: 1.05, playing: true }));
  expect(highlighted(".cue-line-active")).toEqual(["Also", "First line"]);
  expect(highlighted(".word-active")).toEqual(["Also", "First", "line"]);
  expect(scroll).toHaveBeenCalledWith({ top: 120, behavior: "smooth" });
  const inactive = vi.spyOn(editor.children[0] as HTMLElement, "dataset", "get");
  act(() => useStudio.setState({ currentTime: 1.06 }));
  expect(highlighted(".word-active")).toEqual(["Also", "line"]);
  act(() => useStudio.setState({ currentTime: 2 }));
  expect(highlighted(".cue-line-active")).toEqual(["Also"]);
  expect(highlighted(".word-active")).toEqual(["Also"]);
  act(() => useStudio.setState({ currentTime: 5, playing: false }));
  expect(highlighted(".cue-line-active, .word-active")).toEqual([]);
  expect(inactive).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

it("follows replacement lines during live edits and resets timings on rebuild", async () => {
  vi.useFakeTimers();
  const { root, editor, highlighted } = await renderTranscript(cues, 0.5);
  const replacement = editor.children[0].cloneNode(true) as HTMLElement;
  replacement.dataset.start = "1";
  editor.children[0].replaceWith(replacement);
  act(() => {
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => useStudio.setState({ currentTime: 0.75 }));
  expect(highlighted(".cue-line-active, .word-active")).toEqual([]);
  act(() => useStudio.setState({ currentTime: 1.5 }));
  expect(highlighted(".word-active")).toEqual(["line"]);

  act(() => useStudio.setState({ cues: [...cues].reverse(), currentTime: 0.5 }));
  expect(highlighted(".word-active")).toEqual(["First"]);
  act(() => useStudio.setState({ currentTime: 10 }));
  expect(highlighted(".word-active")).toEqual(["all"]);
  await act(async () => root.unmount());
});

it("sees same-tick replacements and later timing changes even without an input event", async () => {
  const { root, editor, highlighted } = await renderTranscript(cues, 0.5);
  const old = editor.children[0];
  const copy = old.cloneNode(true) as HTMLElement;
  old.replaceWith(copy);
  act(() => useStudio.setState({ currentTime: 1.5 }));
  expect(highlighted(".word-active")).toEqual(["line"]);
  expect(old.querySelector(".word-active")?.textContent).toBe("First");

  copy.dataset.end = "1";
  await Promise.resolve(); // allow the mutation observer to run before the next tick
  act(() => useStudio.setState({ currentTime: 1.6 }));
  expect(highlighted(".cue-line-active, .word-active")).toEqual([]);
  copy.dataset.end = "2";
  act(() => useStudio.setState({ currentTime: 1.7 }));
  expect(highlighted(".word-active")).toEqual(["line"]);
  await act(async () => root.unmount());
});

it("highlights the rebuilt lines after undoing and redoing a live edit", async () => {
  const { root, editor, highlighted } = await renderTranscript(cues, 0.5);
  editor.focus();
  const rebuild = vi.spyOn(editor, "replaceChildren");
  const historyKey = (shiftKey: boolean) => {
    act(() => {
      editor.dispatchEvent(new KeyboardEvent("keydown", {
        key: "z", ctrlKey: true, shiftKey, bubbles: true, cancelable: true,
      }));
    });
  };
  editor.querySelector(".word-active")!.textContent = "Edited";
  editor.dispatchEvent(new Event("input", { bubbles: true }));
  historyKey(false);
  expect(rebuild).toHaveBeenCalledTimes(1);
  expect(useStudio.getState().cues[0].words[0].text).toBe("First");
  expect(highlighted(".word-active")).toEqual(["First"]);
  historyKey(true);
  expect(highlighted(".word-active")).toEqual(["Edited"]);
  act(() => useStudio.setState({ currentTime: 10.5 }));
  expect(highlighted(".word-active")).toEqual(["all"]);
  clearEditHistory();
  await act(async () => root.unmount());
});

it("marks the transcript panel data-no-ask and preserves scroll + word highlight after correcting a word", async () => {
  vi.useFakeTimers();
  useStudio.setState({
    cues,
    words: cues.flatMap((c) => c.words),
    currentTime: 11.2,
    playing: false,
    status: { phase: "idle" },
    clips: [],
    activeClipId: null,
    script: "",
    scriptFixes: {},
    refineError: null,
    scriptCheckError: null,
  });

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(<TranscriptPanel />));

  expect(host.querySelector("[data-no-ask]")).not.toBeNull();

  const editor = host.querySelector<HTMLElement>("[contenteditable='true']")!;
  expect(editor).not.toBeNull();

  // Simulate WebKit resetting scrollTop to 0 when DOM children are replaced or focus() runs without preventScroll
  const origReplaceChildren = editor.replaceChildren.bind(editor);
  editor.replaceChildren = (...nodes: (string | Node)[]) => {
    origReplaceChildren(...nodes);
    editor.scrollTop = 0;
  };
  const focusSpy = vi.spyOn(editor, "focus").mockImplementation((opts?: FocusOptions) => {
    if (!opts?.preventScroll) editor.scrollTop = 0;
  });

  editor.scrollTop = 420;

  // Target the second word on line 1 ("naturly") and open the correction popover via double-click
  const wordSpan = editor.querySelector<HTMLElement>('span[data-li="1"][data-wi="1"]')!;
  const range = document.createRange();
  range.setStart(wordSpan.firstChild!, wordSpan.textContent!.length);
  range.collapse(true);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  act(() => {
    document.dispatchEvent(new Event("selectionchange"));
  });
  act(() => {
    editor.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  });

  const input = host.querySelector<HTMLInputElement>("input")!;
  expect(input).not.toBeNull();
  input.value = "naturally";

  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    vi.runAllTimers();
  });

  expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
  expect(editor.scrollTop).toBe(420);

  const corrected = editor.querySelector<HTMLElement>('span[data-li="1"][data-wi="1"]')!;
  expect(corrected.textContent).toBe("naturally");
  expect(corrected.classList.contains("word-selected")).toBe(true);
  expect(corrected.classList.contains("word-active")).toBe(true);
  expect(corrected.closest(".cue-line")?.classList.contains("cue-line-active")).toBe(true);

  await act(async () => root.unmount());
});

it("clears stale refineError when the active provider changes (including across Settings navigation) and allows dismissing it", async () => {
  providersState.data = providerView("claude-1", "claude-opus-5-5");
  useStudio.setState({
    cues,
    words: cues.flatMap((c) => c.words),
    currentTime: 0,
    playing: false,
    status: { phase: "idle" },
    clips: [],
    activeClipId: null,
    script: "",
    scriptFixes: {},
    refineError: "Claude: Your organization has disabled Claude subscription access",
    scriptCheckError: null,
  });

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(<TranscriptPanel />));

  // Stale error is visible and has a dismiss button
  const alert = host.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("organization has disabled");
  const hideBtn = alert?.querySelector<HTMLButtonElement>('button[title="Hide"]');
  expect(hideBtn).not.toBeNull();

  // Simulate navigating away to Settings → Providers, switching to Antigravity, and coming back
  await act(async () => root.unmount());
  providersState.data = providerView("antigravity-1", "gemini-4-neon");

  const root2 = createRoot(host);
  await act(async () => root2.render(<TranscriptPanel />));

  expect(useStudio.getState().refineError).toBeNull();
  expect(host.querySelector('[role="alert"]')).toBeNull();
  // Transcript cues stay untouched
  expect(useStudio.getState().cues).toHaveLength(2);
  expect(aiStatusMock.mock.calls.length).toBeGreaterThanOrEqual(2);

  // Manual dismiss also works
  await act(async () => {
    useStudio.setState({ refineError: "Temporary error" });
  });
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[role="alert"] button[title="Hide"]')?.click();
  });
  expect(useStudio.getState().refineError).toBeNull();

  await act(async () => root2.unmount());
});
