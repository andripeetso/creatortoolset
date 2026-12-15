// @vitest-environment happy-dom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { useAssistant } from "@/lib/assistant";
import { useAuth } from "@/lib/auth";
import { useChatMode } from "@/lib/chat-mode";
import { persistChatBubble } from "@/lib/settings";
const topicListeners = new Map<string, Set<() => void>>();
vi.mock("@/lib/sync", async (real) => ({
  ...(await real<typeof import("@/lib/sync")>()),
  onTopic: (topic: string, fn: () => void) => {
    let set = topicListeners.get(topic);
    if (!set) topicListeners.set(topic, (set = new Set()));
    set.add(fn);
    return () => void set.delete(fn);
  },
}));
// the workspace the window was opened for (?ws=), read once when lib/workspace.ts loads: set per test here
const opened = vi.hoisted(() => ({ ws: null as string | null }));
vi.mock("@/lib/workspace", async (real) => ({ ...(await real<typeof import("@/lib/workspace")>()), openedFor: () => opened.ws }));
import { useWorkspace } from "@/lib/workspace";
import { AssistantDock } from "./AssistantDock";
import { useChatDrafts } from "./chat-drafts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  useAuth.setState({ me: null });
  useChatMode.setState({ on: false, bare: false, page: true });
  useChatDrafts.setState({ drafts: [], activeDraftId: null, replyDrafts: {} });
  useWorkspace.getState().reset();
  opened.ws = null;
  persistChatBubble(true);
});

async function mountDock(last: object, extra: object[] = []) {
  const view = { id: "c", provider: "claude", aiName: "Claude Code", tools: true, messages: [{ id: "u", role: "user", text: "Hi", at: 1 }, last, ...extra], past: [], pending: null, navigate: null };
  vi.stubGlobal("fetch", async (url: string) => (String(url) === "/api/assistant" ? Response.json(view) : new Response(null, { status: 404 })));
  useAuth.setState({ me: { username: "admin" } as never });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<MemoryRouter><AssistantDock /></MemoryRouter>));
  await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
  return () => document.querySelector<HTMLButtonElement>("button[data-assistant-dock]");
}

function openMenuItem(bubble: HTMLButtonElement, label: string) {
  act(() => void bubble.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })));
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent === label)!;
}

it("sends a queued message to the active reply without hitting Stop", async () => {
  useChatMode.setState({ on: true });
  await mountDock({ id: "active", role: "assistant", text: "Working", at: 2, status: "thinking" }, [
    { id: "extra", role: "user", text: "Check the wording", at: 3 },
    { id: "queued", role: "assistant", text: "", at: 4, status: "thinking", wait: { for: "reply", text: "Waiting" } },
  ]);
  const posts: unknown[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") posts.push([url, JSON.parse(String(init.body))]);
    return url.endsWith("/steer") ? Response.json({ accepted: true }) : new Response(null, { status: 404 });
  });
  const button = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Steer");
  expect(button).toBeDefined();
  await act(async () => button!.click());
  expect(posts).toEqual([["/api/assistant/steer", { target: "active", queued: "queued" }]]);
});

it("Hide until restart takes the bubble away, and Chat Mode brings it back", async () => {
  const bubble = await mountDock({ id: "r", role: "assistant", text: "Hello", at: 2, status: "done" });
  const hide = openMenuItem(bubble()!, "Hide until restart");
  expect(hide.closest("[data-chat-overlay]")).toBeNull();
  await act(async () => hide.click());
  expect(bubble()).toBeNull();
  await act(async () => useChatMode.setState({ on: true }));
  await act(async () => useChatMode.setState({ on: false }));
  expect(bubble()).not.toBeNull();
});

it("Turn off persists off across Chat Mode until switched back on in Appearance", async () => {
  const bubble = await mountDock({ id: "r", role: "assistant", text: "Hello", at: 2, status: "done" });
  const off = openMenuItem(bubble()!, "Turn off");
  await act(async () => off.click());
  expect(bubble()).toBeNull();
  await act(async () => useChatMode.setState({ on: true }));
  await act(async () => useChatMode.setState({ on: false }));
  expect(bubble()).toBeNull();
  await act(async () => persistChatBubble(true));
  expect(bubble()).not.toBeNull();
});

it("a reply that waits for a yes or no disables Hide and keeps the bubble even when turned off", async () => {
  persistChatBubble(false);
  const asks = { id: "r", role: "assistant", text: "", at: 2, status: "thinking", approvals: [{ id: "a", status: "waiting", title: "Run a command", detail: "" }] };
  const bubble = await mountDock(asks);
  expect(bubble()).not.toBeNull();
  const hide = openMenuItem(bubble()!, "Hide until restart");
  expect(hide.getAttribute("aria-disabled")).toBe("true");
  await act(async () => hide.click());
  expect(bubble()).not.toBeNull();
});

it("Control-click on Mac does not grab the bubble to drag", async () => {
  const bubble = await mountDock({ id: "r", role: "assistant", text: "Hello", at: 2, status: "done" });
  const el = bubble()!;
  const capture = vi.fn();
  el.setPointerCapture = capture;
  act(() => void el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: true, pointerId: 1 })));
  expect(capture).not.toHaveBeenCalled();
});

it("attaches Markdown files as context chips and rejects binary archives", async () => {
  useChatMode.setState({ on: true });
  await mountDock({ id: "r", role: "assistant", text: "Hello", at: 2, status: "done" });
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  expect(input).not.toBeNull();
  const pick = async (files: File[]) => {
    Object.defineProperty(input, "files", { configurable: true, value: files });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
    });
  };
  await pick([new File(["# Script\nLine two"], "notes.md", { type: "text/markdown" })]);
  expect(document.body.textContent).toContain("notes.md");
  expect(document.body.textContent).toContain("2 lines");
  await pick([new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff])], "archive.zip", { type: "application/zip" })]);
  expect(document.body.textContent).toContain('"archive.zip" was not added');
});

it("attaches pasted files and enforces the 5-file and 200,000-character limits", async () => {
  useChatMode.setState({ on: true });
  await mountDock({ id: "r", role: "assistant", text: "Hello", at: 2, status: "done" });
  const box = document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!;
  expect(box).not.toBeNull();
  const paste = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(paste, "clipboardData", {
    value: { files: [new File(["hello"], "pasted.md", { type: "text/markdown" })], getData: () => "" },
  });
  await act(async () => {
    box.dispatchEvent(paste);
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(document.body.textContent).toContain("pasted.md");

  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  const pick = async (files: File[]) => {
    Object.defineProperty(input, "files", { configurable: true, value: files });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
    });
  };
  await pick([
    new File(["1"], "a.txt", { type: "text/plain" }),
    new File(["2"], "b.txt", { type: "text/plain" }),
    new File(["3"], "c.txt", { type: "text/plain" }),
    new File(["4"], "d.txt", { type: "text/plain" }),
    new File(["5"], "e.txt", { type: "text/plain" }),
  ]);
  expect(document.body.textContent).toContain("d.txt");
  expect(document.body.textContent).not.toContain("e.txt");
  expect(document.body.textContent).toContain("Send up to 5 text files at a time");
});

it("enforces the 200,000-character total cap even across back-to-back drops", async () => {
  useChatMode.setState({ on: true });
  await mountDock({ id: "r", role: "assistant", text: "Hello", at: 2, status: "done" });
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  const f1 = new File(["a".repeat(120_000)], "part1.md", { type: "text/markdown" });
  const f2 = new File(["b".repeat(120_000)], "part2.md", { type: "text/markdown" });
  // Fire both change events synchronously before either finishes reading
  await act(async () => {
    Object.defineProperty(input, "files", { configurable: true, value: [f1] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    Object.defineProperty(input, "files", { configurable: true, value: [f2] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 30));
  });
  expect(document.querySelector('button[aria-label="Remove part1.md"]')).not.toBeNull();
  expect(document.querySelector('button[aria-label="Remove part2.md"]')).toBeNull();
  expect(document.body.textContent).toContain('"part2.md" is too long: up to 200,000 characters in all');
});

it("shows Processing instead of a green ready dot while a work card is running, and skips marking the chat seen", async () => {
  useChatMode.setState({ on: true });
  const seenCalls: string[] = [];
  const runningView = {
    id: "c1",
    provider: "claude",
    aiName: "Claude Code",
    tools: true,
    chats: true,
    messages: [
      { id: "u", role: "user", text: "Cut it", at: 1 },
      { id: "r", role: "assistant", text: "Started.", at: 2, status: "done", work: [{ id: "edit:1", kind: "edit", title: "Clip", href: "/editor/1", status: "running" }] },
    ],
    past: [],
    pending: null,
    navigate: null,
  };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (String(url) === "/api/assistant") return Response.json(runningView);
    if (String(url) === "/api/assistant/chats") return Response.json({ chats: [] });
    if (String(url).endsWith("/seen") && init?.method === "POST") {
      seenCalls.push(String(url));
      return Response.json({ ok: true });
    }
    return new Response(null, { status: 404 });
  });
  useAuth.setState({ me: { username: "admin" } as never });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<MemoryRouter><AssistantDock /></MemoryRouter>));
  await act(async () => void (await new Promise((r) => setTimeout(r, 10))));

  expect(document.body.textContent).toContain("Processing");
  expect(document.querySelector('[aria-label="Processing"]')).not.toBeNull();
  expect(document.querySelector(".bg-emerald-500")).toBeNull();
  expect(seenCalls).toEqual([]);
});

it("collapsed bubble hides the green unread dot while a work card is still running", async () => {
  const seenView = {
    id: "c2",
    provider: "claude",
    aiName: "Claude Code",
    tools: true,
    messages: [{ id: "u1", role: "user", text: "Hi", at: 1 }, { id: "r1", role: "assistant", text: "Hello", at: 2, status: "done" }],
    past: [],
    pending: null,
    navigate: null,
  };
  const runningView = {
    ...seenView,
    messages: [
      ...seenView.messages,
      { id: "u2", role: "user", text: "Cut it", at: 3 },
      { id: "r2", role: "assistant", text: "Started.", at: 4, status: "done", work: [{ id: "edit:2", kind: "edit", title: "Clip", href: "/editor/2", status: "running" }] },
    ],
  };
  let current = seenView;
  vi.stubGlobal("fetch", async (url: string) => (String(url) === "/api/assistant" ? Response.json(current) : new Response(null, { status: 404 })));
  useAuth.setState({ me: { username: "admin" } as never });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<MemoryRouter><AssistantDock /></MemoryRouter>));
  await act(async () => void (await new Promise((r) => setTimeout(r, 10))));
  expect(document.querySelector("button[data-assistant-dock] .bg-emerald-400")).toBeNull();

  // simulate a new reply arriving while collapsed with a still-running work card
  current = runningView;
  await act(async () => {
    for (const fn of topicListeners.get("assistant") ?? []) fn();
    await new Promise((r) => setTimeout(r, 10));
  });
  expect(document.querySelector("button[data-assistant-dock] .bg-emerald-400")).toBeNull();

  // once the card finishes, the green unread dot appears
  current = {
    ...runningView,
    messages: runningView.messages.map((m) => (m.id === "r2" ? { ...m, work: [{ id: "edit:2", kind: "edit", title: "Clip", href: "/editor/2", status: "done" }] } : m)),
  };
  await act(async () => {
    for (const fn of topicListeners.get("assistant") ?? []) fn();
    await new Promise((r) => setTimeout(r, 10));
  });
  expect(document.querySelector("button[data-assistant-dock] .bg-emerald-400")).not.toBeNull();
});

it("shows inline Mac guidance and a Cancel button for a pending m.send outside the Mac app", async () => {
  useChatMode.setState({ on: true });
  const answers: Array<{ url: string; body: unknown }> = [];
  const pendingView = {
    id: "c3",
    provider: "claude",
    aiName: "Claude Code",
    tools: true,
    chats: true,
    messages: [
      { id: "u1", role: "user", text: "Send it", at: 1 },
      { id: "r1", role: "assistant", text: "", at: 2, status: "thinking", send: { path: "/Users/tiny/Movies/clip.mov", name: "clip.mov", to: "Review" }, wait: { for: "videos", videos: 1, text: 'Sending "clip.mov" to Review' } },
    ],
    past: [],
    pending: null,
    navigate: null,
  };
  const cancelledView = { ...pendingView, messages: [pendingView.messages[0], { id: "r1", role: "assistant", text: "*Stopped.*", at: 2, status: "done" }] };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (String(url) === "/api/assistant") return Response.json(pendingView);
    if (String(url) === "/api/assistant/chats") return Response.json({ chats: [] });
    if (String(url) === "/api/assistant/stop" && init?.method === "POST") {
      answers.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return Response.json(cancelledView);
    }
    return new Response(null, { status: 404 });
  });
  useAuth.setState({ me: { username: "admin" } as never });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<MemoryRouter><AssistantDock /></MemoryRouter>));
  await act(async () => void (await new Promise((r) => setTimeout(r, 15))));

  expect(document.body.textContent).toContain("Open Creator Toolset on your Mac to send clip.mov, or drop it here.");
  const cancelBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === "Cancel");
  expect(cancelBtn).toBeDefined();
  await act(async () => {
    cancelBtn!.click();
    await new Promise((r) => setTimeout(r, 15));
  });
  // a cancel stops the reply: a send error would hand the turn back to the AI to send it again
  expect(answers).toEqual([{ url: "/api/assistant/stop", body: { reply: "r1" } }]);
});

// 409: the drive is away, which only the user can fix. 403: the file is outside the folders this Mac reads, which the AI can.
it.each([
  [409, { error: 'The disk "LaCie" isn\'t connected. Connect it and try again.' }],
  [403, { error: "This Mac cannot read that file (grant access to its folder in Settings → Folders, or drop it into chat).", fixable: true }],
] as const)("probes ctlocal://media/ in the Mac app when droppedByPath misses and reports honest errors instead of faking { gone: true } (%i)", async (status, answer) => {
  useChatMode.setState({ on: true });
  (window as { webkit?: unknown }).webkit = { messageHandlers: { thisMac: { postMessage: vi.fn(async () => ({})) } } };
  const answers: Array<{ url: string; body: unknown }> = [];
  const probed: Array<{ url: string; range: string | null }> = [];
  const pendingView = {
    id: "c4",
    workspace: "ws_demo",
    provider: "claude",
    aiName: "Claude Code",
    tools: true,
    chats: true,
    messages: [
      { id: "u1", role: "user", text: "Send it", at: 1 },
      { id: "r2", role: "assistant", text: "", at: 2, status: "thinking", send: { path: "/Volumes/Drive/clip.mov", name: "clip.mov", to: "Review" }, wait: { for: "videos", videos: 1, text: 'Sending "clip.mov" to Review' } },
    ],
    past: [],
    pending: null,
    navigate: null,
  };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const s = String(url);
    if (s === "/api/assistant") return Response.json(pendingView);
    if (s === "/api/assistant/chats") return Response.json({ chats: [] });
    if (s.startsWith("ctlocal://media/")) {
      const headers = new Headers(init?.headers);
      probed.push({ url: s, range: headers.get("Range") });
      return new Response(JSON.stringify({ state: "disk_away", disk: "LaCie" }), { status, headers: { "content-type": "application/json" } });
    }
    if (s === "/api/assistant/sends/r2" && init?.method === "POST") {
      answers.push({ url: s, body: JSON.parse(String(init.body)) });
      return Response.json({ ...pendingView, messages: [pendingView.messages[0], { id: "r2", role: "assistant", text: "error", at: 2, status: "error" }] });
    }
    return new Response(null, { status: 404 });
  });
  useAuth.setState({ me: { username: "admin" } as never });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => root.render(<MemoryRouter><AssistantDock /></MemoryRouter>));
    await act(async () => void (await new Promise((r) => setTimeout(r, 25))));
  } finally {
    delete (window as { webkit?: unknown }).webkit;
  }

  expect(probed).toHaveLength(1);
  expect(probed[0]!.url).toContain("?ws=ws_demo");
  expect(probed[0]!.range).toBe("bytes=0-0");
  expect(answers).toHaveLength(1);
  expect(answers[0]!.body).toEqual(answer);
});

it("renders preserved partial text above approval cards and m.error below when a reply fails mid-stream", async () => {
  useChatMode.setState({ on: true });
  await mountDock({
    id: "r-partial-err",
    role: "assistant",
    text: "Step 1 done — waiting on draw now.",
    error: "Claude took over 60 minutes",
    at: 2,
    status: "error",
    approvals: [{ id: "a1", status: "allowed", summary: "Run a command: Download clip", detail: "yt-dlp ..." }],
  });
  const text = document.body.textContent ?? "";
  const partialIdx = text.indexOf("Step 1 done — waiting on draw now.");
  const approvalIdx = text.indexOf("Run a command: Download clip");
  const errorIdx = text.indexOf("Claude took over 60 minutes");
  expect(partialIdx).toBeGreaterThan(-1);
  expect(approvalIdx).toBeGreaterThan(partialIdx);
  expect(errorIdx).toBeGreaterThan(approvalIdx);
});

it("waits for an earlier thinking reply to finish before probing a pending Mac send, and preserves line breaks in merged errors", async () => {
  useChatMode.setState({ on: true });
  (window as { webkit?: unknown }).webkit = { messageHandlers: { thisMac: { postMessage: () => {} } } };
  const probed: string[] = [];
  const answers: Array<{ url: string; body: unknown }> = [];
  let replyDone = false;
  const viewNow = () => ({
    id: "c5",
    workspace: "ws_demo",
    provider: "claude",
    aiName: "Claude Code",
    tools: true,
    chats: true,
    messages: [
      { id: "u1", role: "user", text: "Add sfx", at: 1 },
      { id: "r1", role: "assistant", text: "Uploading sounds.", at: 2, status: replyDone ? "done" : "thinking" },
      { id: "r2", role: "assistant", text: "", at: 3, status: "thinking", send: { path: "/tmp/whoosh.wav", name: "whoosh.wav", to: "Review" }, wait: { for: "videos", videos: 1, text: 'Sending "whoosh.wav" to Review' } },
    ],
    past: [],
    pending: null,
    navigate: null,
  });
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const s = String(url);
    if (s === "/api/assistant") return Response.json(viewNow());
    if (s === "/api/assistant/chats") return Response.json({ chats: [] });
    if (s.startsWith("ctlocal://media/")) {
      probed.push(s);
      return new Response(null, { status: 403 });
    }
    if (s === "/api/assistant/sends/r2" && init?.method === "POST") {
      answers.push({ url: s, body: JSON.parse(String(init.body)) });
      return Response.json({
        ...viewNow(),
        messages: [
          { id: "u1", role: "user", text: "Add sfx", at: 1 },
          { id: "r1", role: "assistant", text: "Uploading sounds.", at: 2, status: "done" },
          { id: "r2", role: "assistant", text: `"whoosh.wav": denied\n"pop.wav": denied`, at: 4, status: "error" },
        ],
      });
    }
    return new Response(null, { status: 404 });
  });
  useAuth.setState({ me: { username: "admin" } as never });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => root.render(<MemoryRouter><AssistantDock /></MemoryRouter>));
    await act(async () => void (await new Promise((r) => setTimeout(r, 25))));
    // r1 is still thinking, so r2 must not probe yet
    expect(probed).toHaveLength(0);
    expect(answers).toHaveLength(0);

    // once r1 finishes, topic refresh triggers the probe and renders merged error with whitespace-pre-line
    replyDone = true;
    await act(async () => {
      for (const fn of topicListeners.get("assistant") ?? []) fn();
      await new Promise((r) => setTimeout(r, 40));
    });
  } finally {
    delete (window as { webkit?: unknown }).webkit;
  }

  expect(probed).toHaveLength(1);
  expect(answers).toHaveLength(1);
  const errP = [...document.querySelectorAll("p")].find((p) => p.textContent?.includes('"whoosh.wav": denied'));
  expect(errP?.className).toContain("whitespace-pre-line");
});

it("a window opened for one workspace keeps it in chat mode: another workspace's chat is left for a new one beside the page", async () => {
  opened.ws = "ws_here";
  useChatMode.setState({ on: true });
  useWorkspace.setState({ projects: [{ id: "ws_here", name: "Tiny Acrobatics" }, { id: "ws_other", name: "Tiny Homes" }] as never, currentProjectId: "ws_here", loaded: true });
  const view = { id: "c1", provider: "claude", aiName: "Claude Code", tools: true, chats: true, workspace: "ws_other", messages: [{ id: "u", role: "user", text: "Hi", at: 1 }], past: [], pending: null, navigate: null };
  vi.stubGlobal("fetch", async (url: string) => (String(url) === "/api/assistant" ? Response.json(view) : String(url) === "/api/assistant/chats" ? Response.json({ chats: [] }) : new Response(null, { status: 404 })));
  useAuth.setState({ me: { username: "admin", role: "admin" } as never }); // the new chat's screen asks what the account may use
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<MemoryRouter initialEntries={["/record/r1?ws=ws_here"]}><AssistantDock /></MemoryRouter>));
  await act(async () => void (await new Promise((r) => setTimeout(r, 10))));

  expect(useWorkspace.getState().currentProjectId).toBe("ws_here");
  const drafts = useChatDrafts.getState();
  expect(drafts.drafts.find((d) => d.id === drafts.activeDraftId)).toMatchObject({ workspaceId: "ws_here", pagePath: "/record/r1?ws=ws_here" });
});

it("never leaves it when a first effect runs twice (the dev server), with a new chat of another workspace open at load", async () => {
  opened.ws = "ws_here";
  useChatMode.setState({ on: true });
  useWorkspace.setState({ projects: [{ id: "ws_here", name: "Tiny Acrobatics" }, { id: "ws_other", name: "Tiny Homes" }] as never, currentProjectId: "ws_here", loaded: true });
  useChatDrafts.getState().startDraft({ workspaceId: "ws_other" });
  vi.stubGlobal("fetch", async (url: string) => (String(url) === "/api/assistant/chats" ? Response.json({ chats: [] }) : new Response(null, { status: 404 })));
  useAuth.setState({ me: { username: "admin", role: "admin" } as never });
  const shown: (string | null)[] = [];
  const stop = useWorkspace.subscribe((w) => void shown.push(w.currentProjectId));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<StrictMode><MemoryRouter initialEntries={["/record/r1?ws=ws_here"]}><AssistantDock /></MemoryRouter></StrictMode>));
  await act(async () => void (await new Promise((r) => setTimeout(r, 10))));

  stop();
  expect(useWorkspace.getState().currentProjectId).toBe("ws_here");
  expect(shown).not.toContain("ws_other"); // not for a moment: a page of one workspace leaves when the window does
});

it("renders boxed provider errors and inline model swap dividers between turns", async () => {
  useChatMode.setState({ on: true });
  const claude = { instance: "claude", driver: "claude", model: "claude-opus-5-5", name: "Claude Code" };
  const opencode = { instance: "opencode", driver: "opencode", model: "google-ai-plan/gemini-4-neon", name: "OpenCode" };
  const view = {
    id: "c-swap",
    provider: "claude",
    aiName: "OpenCode",
    tools: true,
    ai: { instance: "opencode", model: "google-ai-plan/gemini-4-neon", effort: "recommended" },
    defaultAi: { instance: "claude", model: "claude-opus-5-5", effort: "recommended" },
    messages: [
      { id: "u1", role: "user", text: "First turn", at: 1 },
      {
        id: "r1",
        role: "assistant",
        text: "Claude on the Mac: Claude: Claude Code can't use your Claude subscription · Pay at https://claude.ai/settings/billing",
        at: 2,
        status: "error",
        ai: claude,
      },
      { id: "u2", role: "user", text: "Continue on Gemini", at: 3 },
      { id: "r2", role: "assistant", text: "Picking up from here.", at: 4, status: "done", ai: opencode },
    ],
    past: [],
    pending: null,
    navigate: null,
  };
  vi.stubGlobal("fetch", async (url: string) => (String(url) === "/api/assistant" ? Response.json(view) : new Response(null, { status: 404 })));
  useAuth.setState({ me: { username: "admin" } as never });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<MemoryRouter><AssistantDock /></MemoryRouter>));
  await act(async () => void (await new Promise((r) => setTimeout(r, 15))));

  const alert = document.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("Provider error");
  expect(alert?.textContent).toContain("Claude Code can't use your Claude subscription");
  expect(alert?.textContent).not.toContain("Claude on the Mac:");

  const sep = document.querySelector('[role="separator"]');
  expect(sep?.textContent).toContain("Context handoff");
  expect(sep?.textContent).toContain("Opus 5.5");
  expect(sep?.textContent).toContain("Gemini 4 Neon");
  const full = document.body.textContent ?? "";
  expect(full.indexOf("Context handoff")).toBeGreaterThan(full.indexOf("Claude Code can't use your Claude subscription"));
  expect(full.indexOf("Continue on Gemini")).toBeGreaterThan(full.indexOf("Context handoff"));
});

it("shows the complete interim text, last real change and a separate Resume after a status check", async () => {
  useChatMode.setState({ on: true });
  const started = Date.now() - 80_000;
  const reply = { id: "work", role: "assistant", status: "thinking", text: "Making both thumbnails now.", started, at: started, steps: ["Designing"], progress: { count: 3, started, changed: started, result: "Waiting for a preview" } };
  const messages: object[] = [{ role: "user", id: "u", text: "Make two thumbnails", at: started }, reply];
  const view = { id: "tiny", chats: true, provider: "claude", aiName: "Claude", tools: true, messages, past: [], pending: null, navigate: null, resumable: undefined as string | undefined };
  const sent: object[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (String(url) === "/api/assistant") return Response.json(view);
    if (String(url) === "/api/assistant/chats/tiny/turn") {
      sent.push(JSON.parse(String(init?.body)));
      return Response.json(view);
    }
    return new Response(null, { status: 404 });
  });
  useAuth.setState({ me: { username: "admin" } as never });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<MemoryRouter><AssistantDock /></MemoryRouter>));
  const live = document.body.textContent!;
  expect(live).toContain(reply.text);
  const afterText = live.slice(live.indexOf(reply.text) + reply.text.length);
  expect(afterText).toContain("Working for");
  expect(afterText).toContain("Step 3");
  expect(afterText).toContain("Designing…");
  expect(afterText).toContain("Waiting for a preview");
  expect(afterText).toContain("Waiting for an update");
  expect(afterText).toContain("Last change");
  Object.assign(reply, { text: "Making both thumbnails now.\n\n*Stopped.*", status: "done", took: 80_000 });
  messages.push({ role: "user", id: "check", text: "status?", at: Date.now() }, { role: "assistant", id: "answer", status: "error", text: "Could not get status", at: Date.now() });
  view.resumable = "work";
  await act(async () => { for (const refresh of topicListeners.get("assistant") ?? []) refresh(); });
  const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === name);
  expect(button("Retry")).toBeDefined();
  expect(document.body.textContent).not.toContain("Working for");
  expect(document.body.textContent).toMatch(/Worked for .*Making both thumbnails now\./s);
  expect(document.body.textContent).toContain("Work started separately may still be running");
  await act(async () => button("Resume")!.click());
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ text: "Resume", resumeOf: "work" });
  expect(sent[0]).not.toHaveProperty("again");
});

it("forwards chat id and newly picked model when clicking Retry on a failed reply", async () => {
  useChatMode.setState({ on: true });
  const claude = { instance: "claude", driver: "claude", model: "claude-opus-5-5", name: "Claude Code" };
  const view = {
    id: "c-retry",
    provider: "claude",
    aiName: "Claude Code",
    tools: true,
    chats: true,
    defaultAi: { instance: "claude", model: "claude-opus-5-5", effort: "recommended" },
    messages: [
      { id: "u1", role: "user", text: "Fix audio", at: 1 },
      { id: "r1", role: "assistant", text: "Claude on the Mac: Claude: boom", at: 2, status: "error", ai: claude },
    ],
    past: [],
    pending: null,
    navigate: null,
  };
  const providers = {
    using: "own",
    own: {
      instances: [
        { id: "claude", driver: "claude", name: "Claude Code", enabled: true, device: "mac1" },
        { id: "codex", driver: "codex", name: "Codex", enabled: true, device: "mac1" },
      ],
      default: { instance: "claude", model: "claude-opus-5-5", effort: "recommended" },
      jobs: {},
    },
    devices: [{ id: "mac1", name: "My Mac", online: true }],
    checks: { "admin:codex": { ok: true, model: "gpt-6-luna", at: Date.now() } },
    models: { "own:claude": ["claude-opus-5-5"], "own:codex": ["gpt-6-luna"] },
    modelInfo: {},
    usage: [],
  };
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const s = String(url);
    if (s === "/api/assistant") return Response.json(view);
    if (s === "/api/assistant/chats") return Response.json({ chats: [] });
    if (s === "/api/providers") return Response.json(providers);
    if (s === "/api/assistant/chats/c-retry/turn" && init?.method === "POST") {
      sent.push({ url: s, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return Response.json(view, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  useAuth.setState({ me: { username: "admin" } as never });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<MemoryRouter><AssistantDock /></MemoryRouter>));
  await act(async () => void (await new Promise((r) => setTimeout(r, 25))));

  expect(useAssistant.getState().connected).toBe(false);
  // Open AiPicker, switch to Codex, pick gpt-6-luna
  const pickerBtn = document.querySelector<HTMLButtonElement>('button[aria-label^="AI for this chat:"]');
  expect(pickerBtn).not.toBeNull();
  await act(async () => pickerBtn!.click());
  const codexTab = document.querySelector<HTMLButtonElement>('button[role="tab"][aria-label="Codex"]');
  expect(codexTab).not.toBeNull();
  // The picker is mounted outside the neutral chat panel, beside workspace menus.
  expect(codexTab!.closest("[data-chat-panel]")).toBeNull();
  expect(codexTab!.closest("[data-chat-overlay]")).not.toBeNull();
  await act(async () => codexTab!.click());
  const modelItem = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.includes("GPT 6 Luna"));
  expect(modelItem).not.toBeUndefined();
  await act(async () => modelItem!.click());

  expect(useAssistant.getState().connected).toBe(true);
  expect(document.querySelector('[role="separator"]')?.textContent).toContain("Context handoff pending");

  const retryBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Retry"));
  expect(retryBtn).not.toBeUndefined();
  await act(async () => retryBtn!.click());
  await act(async () => void (await new Promise((r) => setTimeout(r, 15))));

  expect(sent).toHaveLength(1);
  expect(sent[0]!.body).toMatchObject({
    again: true,
    text: "Fix audio",
    ai: { instance: "codex", model: "gpt-6-luna", effort: "recommended" },
  });
});

it("leaves usage reset controls visible under a local status answer", async () => {
  useChatMode.setState({ on: true });
  await mountDock({ id: "work", role: "assistant", text: "Limit reached", status: "error", at: 2, limit: { until: Date.now() + 60_000, resume: true } }, [
    { role: "user", id: "ask", text: "status?", at: 3 },
    { role: "assistant", id: "state", status: "done", text: "Progress saved.", at: 4 },
  ]);
  expect(document.body.textContent).toContain("Cancel auto-resume");
});

it("inserts dropped Media Library folders and clips inline at the cursor position", async () => {
  useChatMode.setState({ on: true });
  await mountDock({ id: "r", role: "assistant", text: "Hello", at: 2, status: "done" });
  const box = document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!;
  expect(box).not.toBeNull();

  act(() => {
    box.textContent = "Edit ";
    window.getSelection()?.collapse(box.firstChild!, 5);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });

  const drop = (type: string, payload: unknown) => {
    const e = new Event("drop", { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(e, "dataTransfer", {
      value: {
        types: [type],
        files: [],
        getData: (t: string) => (t === type ? JSON.stringify(payload) : ""),
      },
    });
    act(() => void box.dispatchEvent(e));
  };

  drop("application/x-ct-library-refs", [
    { kind: "libraryFolder", id: "col_1", subId: "lib_1", title: "TeethAndSugar", detail: "Media Library" },
  ]);
  expect(box.querySelector('[data-kind="refs"]')?.textContent).toBe("@TeethAndSugar");

  drop("application/x-ct-clip-cards", [
    { id: "ast_1", versionId: "v_1", title: "Intro Take" },
  ]);
  expect(box.querySelector('[data-kind="clips"]')?.textContent).toBe("Intro Take");
});

