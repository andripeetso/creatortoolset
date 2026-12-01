// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAuth } from "@/lib/auth";
import { useChatMode } from "@/lib/chat-mode";
import { useWorkspace } from "@/lib/workspace";
import { AssistantDock } from "./AssistantDock";
import { useChatDrafts } from "./chat-drafts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  document.body.innerHTML = "";
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  useAuth.setState({ me: null });
  useChatMode.setState({ on: false, bare: false, page: true });
  useChatDrafts.getState().reset();
  useWorkspace.getState().reset();
});

function setTextarea(el: HTMLTextAreaElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  set.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 15))));

function setupApi(opts?: { sendFails?: boolean }) {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const chatA = {
    id: "chat-a",
    provider: "claude",
    aiName: "Claude Code",
    tools: true,
    chats: true,
    workspace: "ws-a",
    messages: [
      { id: "m1", role: "user", text: "Launch plan", at: 1 },
      { id: "m2", role: "assistant", text: "Ready to launch.", at: 2, status: "done" },
    ],
    past: [],
    pending: null,
    navigate: null,
  };
  let current = chatA;
  let clearedCount = 0;

  const chatsList = () => [
    {
      id: "chat-a",
      title: "Alpha launch",
      at: 2,
      count: 2,
      last: "Ready to launch.",
      open: current.id === "chat-a",
      workspace: "ws-a",
    },
  ];

  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });

    if (url === "/api/assistant" && method === "GET") return Response.json(current);
    if (url === "/api/assistant" && method === "DELETE") {
      clearedCount++;
      current = {
        ...chatA,
        id: `chat-new-${clearedCount}`,
        workspace: undefined as unknown as string,
        messages: [],
      };
      return Response.json(current);
    }
    if (url === "/api/assistant/chats" && method === "GET") return Response.json({ chats: chatsList() });
    if (url === "/api/assistant/past/chat-a/open" && method === "POST") {
      current = chatA;
      return Response.json(current);
    }
    if (/^\/api\/assistant\/chats\/[^/]+\/turn$/.test(url) && method === "POST") {
      if (opts?.sendFails) return Response.json({ error: "Server busy" }, { status: 500 });
      const id = url.split("/")[4]!;
      const payload = body as { text?: string; workspace?: string };
      current = {
        ...chatA,
        id,
        workspace: payload.workspace ?? "ws-a",
        messages: [{ id: "u-new", role: "user", text: payload.text ?? "", at: 10 }],
      };
      return Response.json(current);
    }
    if (/^\/api\/assistant\/chats\/[^/]+\/seen$/.test(url) && method === "POST") return Response.json({ ok: true });
    return new Response(null, { status: 404 });
  });

  return { calls };
}

async function mountChatMode(opts?: { sendFails?: boolean }) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1400 });
  const api = setupApi(opts);
  useWorkspace.setState({
    projects: [
      { id: "ws-a", name: "Studio Alpha", owner: "", audience: "", voice: "", cta: "", notes: "", createdAt: 1, updatedAt: 1 },
      { id: "ws-b", name: "Studio Beta", owner: "", audience: "", voice: "", cta: "", notes: "", createdAt: 2, updatedAt: 2 },
    ],
    currentProjectId: "ws-b",
    loaded: true,
  });
  useAuth.setState({ me: { username: "admin", role: "admin", cloud: false, off: [] } });
  useChatMode.setState({ on: true, bare: false, page: true });

  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root!.render(
      <MemoryRouter initialEntries={["/"]}>
        <AssistantDock />
      </MemoryRouter>,
    );
  });
  await flush();
  return api;
}

describe("chat drafts in AssistantDock", () => {
  it("parks a draft in the sidebar, isolates its workspace when switching away, and restores it on click", async () => {
    const { calls } = await mountChatMode();

    // Open chat belongs to ws-a, so the window follows ws-a without PATCHing the server default
    expect(useWorkspace.getState().currentProjectId).toBe("ws-a");
    expect(calls.some((c) => c.url === "/api/workshop/workspace")).toBe(false);

    // Click New chat -> creates an ephemeral local draft without calling DELETE /api/assistant
    const newBtn = document.querySelector<HTMLButtonElement>('button[aria-label="New chat"]')!;
    expect(newBtn).not.toBeNull();
    await act(async () => newBtn.click());
    await flush();
    expect(calls.some((c) => c.url === "/api/assistant" && c.method === "DELETE")).toBe(false);

    // Switch this draft's workspace to Studio Beta and type a prompt
    const activeId = useChatDrafts.getState().activeDraftId!;
    expect(activeId).toBeTruthy();
    await act(async () => {
      useChatDrafts.getState().updateDraft(activeId, { workspaceId: "ws-b" });
      useWorkspace.getState().view("ws-b");
    });
    const box = document.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => setTextarea(box, "Edit footage from the weekend shoot"));
    await flush();

    // Draft card appears in the sidebar with workspace name and preview
    const draftCard = document.querySelector<HTMLLIElement>(`li[data-chat-draft="${activeId}"]`)!;
    expect(draftCard).not.toBeNull();
    expect(draftCard.textContent).toContain("Studio Beta");
    expect(draftCard.textContent).toContain("Edit footage from the weekend shoot");

    // Click the existing Studio Alpha chat -> window switches locally to ws-a, draft stays parked in ws-b
    const existingRow = document.querySelector<HTMLButtonElement>('button[aria-label="Alpha launch"]')!;
    await act(async () => existingRow.click());
    await flush();
    expect(useWorkspace.getState().currentProjectId).toBe("ws-a");
    expect(useChatDrafts.getState().activeDraftId).toBeNull();
    expect(useChatDrafts.getState().drafts[0]?.workspaceId).toBe("ws-b");
    expect(calls.some((c) => c.url === "/api/workshop/workspace")).toBe(false);

    // Click the parked draft card -> restores ws-b and the typed message
    const parkedBtn = document.querySelector<HTMLButtonElement>(`li[data-chat-draft="${activeId}"] button[aria-label^="Draft: "]`)!;
    await act(async () => parkedBtn.click());
    await flush();
    expect(useWorkspace.getState().currentProjectId).toBe("ws-b");
    expect(document.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("Edit footage from the weekend shoot");
  });

  it("supports multiple parked drafts and discarding a draft removes it", async () => {
    await mountChatMode();

    const clickNew = async () => {
      const btn = document.querySelector<HTMLButtonElement>('button[aria-label="New chat"]')!;
      await act(async () => btn.click());
      await flush();
    };

    await clickNew();
    await act(async () => setTextarea(document.querySelector<HTMLTextAreaElement>("textarea")!, "First draft idea"));
    await flush();

    await clickNew();
    await act(async () => setTextarea(document.querySelector<HTMLTextAreaElement>("textarea")!, "Second draft idea"));
    await flush();

    expect(document.body.textContent).toContain("First draft idea");
    expect(document.body.textContent).toContain("Second draft idea");

    // Discard the first draft
    const discardBtns = [...document.querySelectorAll<HTMLButtonElement>('button[aria-label^="Discard draft"]')];
    expect(discardBtns.length).toBe(2);
    const discardFirst = discardBtns.find((b) => b.getAttribute("aria-label")?.includes("First draft idea"))!;
    await act(async () => discardFirst.click());
    await flush();

    expect(document.body.textContent).not.toContain("First draft idea");
    expect(document.body.textContent).toContain("Second draft idea");
  });

  it("promotes a draft to a new server chat with its workspace on send", async () => {
    const { calls } = await mountChatMode();

    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="New chat"]')!.click());
    await flush();
    const draftId = useChatDrafts.getState().activeDraftId!;
    await act(async () => {
      useChatDrafts.getState().updateDraft(draftId, { workspaceId: "ws-b" });
      setTextarea(document.querySelector<HTMLTextAreaElement>("textarea")!, "Cut the weekend reel");
    });
    await flush();

    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
    await flush();

    const turnCall = calls.find((c) => /^\/api\/assistant\/chats\/chat-new-\d+\/turn$/.test(c.url));
    expect(turnCall?.body).toMatchObject({ text: "Cut the weekend reel", workspace: "ws-b" });
    expect(useChatDrafts.getState().drafts).toHaveLength(0);
    expect(useChatDrafts.getState().activeDraftId).toBeNull();
    expect(document.body.textContent).toContain("Cut the weekend reel");
  });

  it("restores the draft on send failure and lets the user dismiss the error", async () => {
    const { calls } = await mountChatMode({ sendFails: true });

    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="New chat"]')!.click());
    await flush();
    const draftId = useChatDrafts.getState().activeDraftId!;
    await act(async () => {
      useChatDrafts.getState().updateDraft(draftId, { workspaceId: "ws-b" });
      setTextarea(document.querySelector<HTMLTextAreaElement>("textarea")!, "Make a reel cut");
    });
    await flush();

    // Send fails -> draft is restored with its workspace and text, and error is shown & dismissible
    const sendBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!;
    await act(async () => sendBtn.click());
    await flush();

    expect(calls.some((c) => c.url === "/api/assistant" && c.method === "DELETE")).toBe(true);
    const turnCall = calls.find((c) => /^\/api\/assistant\/chats\/chat-new-\d+\/turn$/.test(c.url));
    expect(turnCall?.body).toMatchObject({ text: "Make a reel cut", workspace: "ws-b" });

    // Restored after failure
    expect(useChatDrafts.getState().activeDraftId).toBe(draftId);
    expect(document.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("Make a reel cut");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Server busy");

    // Dismissing the error removes the alert
    const dismiss = document.querySelector<HTMLButtonElement>('button[aria-label="Dismiss error"]')!;
    await act(async () => dismiss.click());
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it("clears a stale composer error when switching to another chat", async () => {
    await mountChatMode({ sendFails: true });

    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="New chat"]')!.click());
    await flush();
    await act(async () => setTextarea(document.querySelector<HTMLTextAreaElement>("textarea")!, "Will fail"));
    await flush();
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
    await flush();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Server busy");

    // Switching to an existing chat clears the error banner
    const existingRow = document.querySelector<HTMLButtonElement>('button[aria-label="Alpha launch"]')!;
    await act(async () => existingRow.click());
    await flush();
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });
});
