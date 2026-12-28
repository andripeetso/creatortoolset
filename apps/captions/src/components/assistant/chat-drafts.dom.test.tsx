// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAssistant } from "@/lib/assistant";
import { useAuth } from "@/lib/auth";
import { useChatMode } from "@/lib/chat-mode";
import { useWorkspace } from "@/lib/workspace";
import { AssistantDock } from "./AssistantDock";
import { useChatDrafts } from "./chat-drafts";
import { clearMentionCache } from "./mention-data";
import { keptChatPages } from "./useChatPage";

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
  clearMentionCache();
  vi.unstubAllGlobals();
  useAssistant.setState({ collapsed: true, notice: null, quote: null });
  useAuth.setState({ me: null });
  useChatMode.setState({ on: false, bare: false, page: true });
  useChatDrafts.getState().reset();
  useWorkspace.getState().reset();
});

function setMessage(el: HTMLDivElement, value: string) {
  el.textContent = value;
  window.getSelection()?.collapse(el, el.childNodes.length);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 15))));

type ApiOpts = {
  sendFails?: boolean;
  createFails?: boolean;
  startEmpty?: boolean;
  waitCreate?: () => Promise<void>;
  waitTurn?: () => Promise<void>;
  waitList?: () => Promise<void>;
  extraChats?: Array<{ id: string; title: string; workspace: string }>;
  initialPath?: string;
};

function setupApi(opts?: ApiOpts) {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const settled = new Set<string>();
  const deleted = new Set<string>();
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
  let current = opts?.startEmpty
    ? { ...chatA, id: "chat-empty", workspace: undefined as unknown as string, messages: [] }
    : chatA;
  let clearedCount = 0;
  const saved = new Map([[chatA.id, chatA]]);
  const empty = () => ({
    ...chatA, id: `chat-new-${++clearedCount}`, workspace: undefined as unknown as string, messages: [],
  });

  const chatsList = () =>
    [
      ...[...saved.values()].filter((c) => c.id !== "chat-a").map((c) => ({
        id: c.id, title: "New project", at: 10, count: c.messages.length,
        last: c.messages[0]?.text ?? "", open: c.id === current.id, workspace: c.workspace,
      })),
      {
        id: "chat-a",
        title: "Alpha launch",
        at: 2,
        count: 2,
        last: "Ready to launch.",
        open: current.id === "chat-a",
        workspace: "ws-a",
        ...(settled.has("chat-a") ? { settled: true } : {}),
      },
      ...(opts?.extraChats ?? []).map((c, i) => ({
        id: c.id,
        title: c.title,
        at: 10 + i,
        count: 2,
        last: "Earlier reply.",
        open: current.id === c.id,
        workspace: c.workspace,
        ...(settled.has(c.id) ? { settled: true } : {}),
      })),
    ].filter((c) => !deleted.has(c.id));

  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });

    if (url === "/api/assistant" && method === "GET") return Response.json(current);
    if (url === "/api/assistant" && method === "DELETE") return Response.json(current = empty());
    if (url === "/api/assistant/chats" && method === "POST") {
      if (opts?.waitCreate) await opts.waitCreate();
      if (opts?.createFails) return Response.json({ error: "Could not start chat" }, { status: 500 });
      const row = empty();
      saved.set(row.id, row);
      return Response.json({ id: row.id }, { status: 201 });
    }
    if (url === "/api/assistant/chats" && method === "GET") {
      const chats = chatsList();
      if (opts?.waitList) await opts.waitList();
      return Response.json({ chats });
    }
    if (/^\/api\/assistant\/chats\/[^/]+$/.test(url) && method === "GET") {
      return Response.json(saved.get(url.split("/")[4]!) ?? current);
    }
    if (/^\/api\/assistant\/past\/[^/]+\/open$/.test(url) && method === "POST") {
      const found = saved.get(url.split("/")[4]!);
      if (!found || found.id === current.id) return Response.json({ error: "Chat not found" }, { status: 404 });
      current = found;
      return Response.json(current);
    }
    if (/^\/api\/assistant\/past\/[^/]+$/.test(url) && method === "DELETE") {
      const id = url.split("/")[4]!;
      deleted.add(id);
      if (current.id === id) {
        clearedCount++;
        current = {
          ...chatA,
          id: `chat-new-${clearedCount}`,
          workspace: undefined as unknown as string,
          messages: [],
        };
      }
      return Response.json(current);
    }
    if (/^\/api\/assistant\/chats\/[^/]+\/cleanup$/.test(url) && method === "GET") {
      return Response.json({ edits: [] });
    }
    if (/^\/api\/assistant\/chats\/[^/]+\/settle$/.test(url) && method === "POST") {
      const id = url.split("/")[4]!;
      const payload = body as { settled?: boolean };
      if (payload?.settled) settled.add(id);
      else settled.delete(id);
      return Response.json({ ok: true });
    }
    if (url === "/api/workshop/workspace" && method === "PATCH") {
      const payload = body as { currentProjectId?: string | null };
      return Response.json({
        currentProjectId: payload?.currentProjectId ?? null,
        projects: useWorkspace.getState().projects,
      });
    }
    if (/^\/api\/assistant\/chats\/[^/]+\/turn$/.test(url) && method === "POST") {
      if (opts?.waitTurn) await opts.waitTurn();
      if (opts?.sendFails) return Response.json({ error: "Server busy" }, { status: 500 });
      const id = url.split("/")[4]!;
      const payload = body as { text?: string; workspace?: string };
      const chat = {
        ...chatA, id, workspace: payload.workspace ?? "ws-a",
        messages: [...(saved.get(id)?.messages ?? []), { id: `u-new-${calls.length}`, role: "user", text: payload.text ?? "", at: 10 }],
      };
      saved.set(id, chat);
      if (id === current.id) current = chat;
      return Response.json(chat);
    }
    if (/^\/api\/assistant\/chats\/[^/]+\/seen$/.test(url) && method === "POST") return Response.json({ ok: true });
    if (url.startsWith("/api/workshop/sessions/summary")) {
      return Response.json([
        { id: "ses-xmas", title: "ChristmasGiftDiscount", updatedAt: 20 },
        { id: "ses-other", title: "OtherProject", updatedAt: 10 },
      ]);
    }
    if (url.startsWith("/api/workshop/sessions")) {
      return Response.json([
        { id: "ses-xmas", title: "ChristmasGiftDiscount", createdAt: 1, updatedAt: 20 },
        { id: "ses-other", title: "OtherProject", createdAt: 1, updatedAt: 10 },
      ]);
    }
    if (url.startsWith("/api/library/lib-1/collections")) {
      return Response.json({ collections: [{ id: "col-xmas", name: "ChristmasGiftDiscount", parentId: null, kind: "manual", count: 5 }] });
    }
    if (url.startsWith("/api/library")) {
      return Response.json({ libraries: [{ id: "lib-1", name: "Library", storageKind: "local", settings: {} }] });
    }
    return new Response(null, { status: 404 });
  });

  return { calls };
}

function RouteSpy({ onPath }: { onPath: (p: string) => void }) {
  const { pathname, search } = useLocation();
  onPath(pathname + search);
  return null;
}

async function mountChatMode(opts?: ApiOpts) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1400 });
  const api = setupApi(opts);
  const initialPath = opts?.initialPath ?? "/";
  const route = { current: initialPath };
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
      <MemoryRouter initialEntries={[initialPath]}>
        <RouteSpy onPath={(p) => (route.current = p)} />
        <AssistantDock />
      </MemoryRouter>,
    );
  });
  await flush();
  return { ...api, route };
}

describe("chat drafts in AssistantDock", () => {
  const queueKey = "ct-assistant:queue";
  const picture = (name: string) => ({ name, type: "image/png" as const, data: "AAAA" });
  const queued = (chat = "chat-a") => ({
    id: "queued", chat, text: "Check  please", images: [picture("held.png")],
    inline: [{ kind: "images" as const, index: 0, at: 6 }],
  });

  it("restores a queued picture in its original chat even when a different one opens first", async () => {
    const message = queued("chat-b");
    localStorage.setItem(queueKey, JSON.stringify([message]));
    const { calls } = await mountChatMode();
    await flush();
    const turns = calls.filter((c) => c.url.endsWith("/turn"));
    expect(turns).toHaveLength(1);
    expect(turns[0]?.url).toBe("/api/assistant/chats/chat-b/turn");
    expect(turns[0]?.body).toMatchObject({ images: message.images, inline: message.inline });
  });

  it("holds an incomplete message if neither store can save the picture", async () => {
    const { saveQueue } = await import("./assistant-queue");
    const storage = localStorage;
    vi.stubGlobal("indexedDB", undefined);
    vi.stubGlobal("localStorage", {
      setItem: (key: string, value: string) => {
        if (value.includes("AAAA")) throw Error("Quota exceeded");
        storage.setItem(key, value);
      },
    });
    try {
      expect(await saveQueue([queued()])).toBe(false);
    } finally {
      vi.stubGlobal("localStorage", storage);
    }
    const { calls } = await mountChatMode();
    await flush();
    expect(calls.some((c) => c.url.endsWith("/turn"))).toBe(false);
    expect(document.body.textContent).toContain("Missing pictures");
    const edit = document.querySelector<HTMLButtonElement>('button[aria-label="Edit queued message"]')!;
    await act(async () => edit.click());
    expect(document.body.textContent).toContain("held.png");
    expect(useChatDrafts.getState().replyDrafts["chat-a"]?.inline).toEqual([]);
  });

  it("keeps a queued picture until the existing draft has room for it", async () => {
    localStorage.setItem(queueKey, JSON.stringify([queued()]));
    await mountChatMode({ sendFails: true });
    const images = Array.from({ length: 6 }, (_, i) => picture(`cur${i}.png`));
    await act(async () => useChatDrafts.getState().setReplyDraft("chat-a", {
      text: "current", images, pasted: [], folders: [], files: [], refs: [], clips: [],
      inline: images.map((_, i) => ({ at: 7, key: `image${i}`, index: i, kind: "images" as const })),
    }));
    const edit = () => document.querySelector<HTMLButtonElement>('button[aria-label="Edit queued message"]');
    const draft = () => useChatDrafts.getState().replyDrafts["chat-a"]!;
    await act(async () => edit()!.click());
    expect(draft().text).toBe("current");
    expect(draft().images).toEqual(images);
    expect(JSON.parse(localStorage.getItem(queueKey)!)).toEqual([queued()]);
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Remove cur0.png"]')!.click());
    await act(async () => edit()!.click());
    expect(edit()).toBeNull();
    expect(draft().images).toEqual([...images.slice(1), picture("held.png")]);
    expect(draft().inline?.at(-1)).toMatchObject({ index: 5, at: draft().text.indexOf("Check") + 6 });
  });

  it("keeps the drop point through typing while a file loads and sends it beside those words", async () => {
    const { calls } = await mountChatMode({ startEmpty: true });
    const box = document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!;
    act(() => setMessage(box, "Check  here"));
    const range = document.createRange();
    range.setStart(box.firstChild!, 6);
    range.collapse(true);
    const old = document.caretRangeFromPoint;
    document.caretRangeFromPoint = () => range;
    const file = new File(["note"], "words.md");
    let finish!: (bytes: ArrayBuffer) => void;
    file.arrayBuffer = () => new Promise<ArrayBuffer>((done) => { finish = done; });
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: { items: [], files: [file], getData: () => "" } });
    try {
      await act(async () => { box.dispatchEvent(drop); });
    } finally {
      document.caretRangeFromPoint = old;
    }
    expect(box.querySelector("[data-kind=pending]")?.textContent).toContain("words.md");
    expect(document.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.disabled).toBe(true);
    act(() => {
      box.firstChild!.textContent = "Please check ";
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => finish(new TextEncoder().encode("note").buffer));
    expect(box.textContent).toBe("Please check words.md here");
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
    await flush();
    expect(calls.find((c) => c.url.endsWith("/turn"))?.body).toMatchObject({
      text: "Please check  here", pasted: [{ name: "words.md", text: "note" }],
      inline: [{ kind: "pasted", index: 0, at: 13 }],
    });
  });

  const messageBox = () => document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!;
  const clickButton = (label: string) => act(async () => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click());

  async function startDictation() {
    const originalFetch = fetch;
    let finish!: (r: Response) => void;
    const transcript = new Promise<Response>((resolve) => { finish = resolve; });
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      input === "/api/transcribe/mic" ? transcript : originalFetch(input, init));
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } });
    vi.stubGlobal("AudioContext", class {
      createAnalyser() { return { getByteTimeDomainData() {} }; }
      createMediaStreamSource() { return { connect() {} }; }
      close() {}
    });
    vi.stubGlobal("MediaRecorder", class {
      state = "recording";
      onstop!: () => void;
      start() {}
      stop() { this.onstop(); }
    });
    await clickButton("Dictate");
    await clickButton("Transcribe");
    return (text: string) => act(async () => finish(Response.json({ text })));
  }

  it("parks dictation from an empty new chat when leaving it before the words arrive", async () => {
    await mountChatMode();
    await clickButton("New chat");
    const finish = await startDictation();
    await clickButton("Alpha launch");
    await flush();
    await finish("The opening line");
    expect(messageBox().textContent).toBe("");
    expect(useChatDrafts.getState().activeDraftId).toBeNull();
    expect(useChatDrafts.getState().drafts).toMatchObject([{ draft: { text: "The opening line" } }]);
  });

  it("puts a late dictation back with the typed reply in its original chat and finds it in search", async () => {
    await mountChatMode();
    await act(async () => setMessage(messageBox(), "My first line"));
    const finish = await startDictation();
    await clickButton("New chat");
    await finish("spoken ending");
    await flush();
    expect(messageBox().textContent).toBe("");
    expect(useChatDrafts.getState().replyDrafts["chat-a"]?.text).toBe("My first line spoken ending");
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Search chats"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "spoken");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.body.textContent).toContain("Draft · My first line spoken ending");
    await clickButton("Alpha launch");
    await flush();
    expect(messageBox().textContent).toBe("My first line spoken ending");
  });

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
    const box = document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!;
    await act(async () => setMessage(box, "Edit footage from the weekend shoot"));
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
    expect(document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!.textContent).toBe("Edit footage from the weekend shoot");
  });

  it("supports multiple parked drafts and discarding a draft removes it", async () => {
    await mountChatMode();

    const clickNew = async () => {
      const btn = document.querySelector<HTMLButtonElement>('button[aria-label="New chat"]')!;
      await act(async () => btn.click());
      await flush();
    };

    await clickNew();
    await act(async () => setMessage(document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!, "First draft idea"));
    await flush();

    await clickNew();
    await act(async () => setMessage(document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!, "Second draft idea"));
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

  const box = () => document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!;
  const button = (name: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
  const click = (name: string) => act(async () => button(name)!.click());
  const type = (text: string) => act(async () => setMessage(box(), text));
  const send = async (text: string) => { await type(text); await click("Send"); };
  const message = () => document.querySelector('[data-chat-message="user"]')?.textContent;
  const selected = () => document.querySelector('[data-chat-side] [aria-current="true"]')?.getAttribute("aria-label");
  function gate() {
    let resume!: () => void;
    const wait = new Promise<void>((resolve) => { resume = resolve; });
    return { wait: () => wait, release: () => act(async () => resume()) };
  }

  it("holds a queued follow-up through a refused first turn and delivers it only after a successful retry", async () => {
    const turn = gate();
    const opts = { startEmpty: true, sendFails: true, waitTurn: turn.wait };
    const { calls } = await mountChatMode(opts);
    const sent = () => calls.filter((c) => c.url.endsWith("/turn")).map((c) => (c.body as { text: string }).text);
    await send("Do this first");
    await type("Then do this");
    await click("Queue");
    expect(box().textContent).toBe("");
    expect(sent()).toEqual(["Do this first"]);
    await turn.release();
    await flush();
    expect(sent()).toEqual(["Do this first"]);
    expect(box().textContent).toBe("Do this first");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Server busy");
    expect(document.body.textContent).toContain("Then do this");
    opts.sendFails = false;
    await click("Send");
    await flush();
    expect(sent()).toEqual(["Do this first", "Do this first", "Then do this"]);
    expect(localStorage.getItem(queueKey)).toBeNull();
  });

  it("restores six pictures intact and parks the unsent follow-up with its own picture", async () => {
    const turn = gate();
    const { calls } = await mountChatMode({ startEmpty: true, sendFails: true, waitTurn: turn.wait });
    const six = Array.from({ length: 6 }, (_, i) => picture(`frame-${i}.png`));
    await type("Original");
    await act(async () => { for (const img of six) useAssistant.getState().addImage(img); });
    await click("Send");
    expect(calls.find((c) => c.url.endsWith("/turn"))?.body).toMatchObject({ images: six });
    await type("Unsent");
    const next = picture("extra.png");
    await act(async () => useAssistant.getState().addImage(next));
    await turn.release();
    const { drafts, activeDraftId } = useChatDrafts.getState();
    expect(drafts.find((d) => d.id === activeDraftId)?.draft).toMatchObject({ text: "Original", images: six });
    expect(drafts.find((d) => d.id !== activeDraftId)?.draft).toMatchObject({ text: "Unsent", images: [next] });
    expect(drafts).toHaveLength(2);
  });

  it("lets a second chat start independently and finish first without showing Stop or stealing focus", async () => {
    const turn = gate();
    let first = true;
    const { calls } = await mountChatMode({
      startEmpty: true, waitTurn: () => { if (!first) return Promise.resolve(); first = false; return turn.wait(); },
    });
    await send("One");
    await click("New chat");
    expect(button("Stop the reply")).toBeNull();
    await send("Two");
    expect(message()).toContain("Two");
    expect(button("One")).not.toBeNull();
    await turn.release();
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(message()).toContain("Two");
    expect(calls.filter((c) => c.url.endsWith("/turn")).map((c) => c.url)).toEqual([
      "/api/assistant/chats/chat-empty/turn", "/api/assistant/chats/chat-new-1/turn",
    ]);
    expect(calls.some((c) => c.url.endsWith("/stop"))).toBe(false);
  });

  it("keeps the send-time page and the selected chat through a background send and slow list", async () => {
    const create = gate(), turn = gate(), list = gate();
    let hold = false;
    const { calls } = await mountChatMode({
      waitCreate: create.wait, waitTurn: turn.wait, waitList: () => hold ? list.wait() : Promise.resolve(),
    });
    const previous = location.pathname + location.search;
    try {
      await click("New chat");
      const id = useChatDrafts.getState().activeDraftId!;
      await act(async () => useChatDrafts.getState().updateDraft(id, { workspaceId: "ws-b", pagePath: "/workshop/sessions/b" }));
      window.history.replaceState({}, "", "/workshop/sessions/b");
      hold = true;
      await send("New idea");
      await click("Alpha launch");
      window.history.replaceState({}, "", "/workshop/sessions/a");
      await create.release();
      expect(calls.find((c) => c.url.endsWith("/turn"))?.body).toMatchObject({
        workspace: "ws-b", context: { path: "/workshop/sessions/b" },
      });
      await click("New idea");
      expect(message()).toContain("New idea");
      expect(calls.some((c) => c.url.endsWith("/open"))).toBe(false);
      await click("Alpha launch");
      await turn.release();
      expect(button("New idea")).not.toBeNull();
      expect(selected()).toBe("Alpha launch");
      await list.release();
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(message()).toContain("Launch plan");
      expect(selected()).toBe("Alpha launch");
      expect(button("New project")).not.toBeNull();
      expect(button("New idea")).toBeNull();
      expect(document.querySelector('[role="alert"]')).toBeNull();
    } finally {
      window.history.replaceState({}, "", previous);
    }
  });

  it("cancels a deferred switch when the user returns to the sending chat", async () => {
    const turn = gate();
    const { calls } = await mountChatMode({ startEmpty: true, waitTurn: turn.wait });
    await send("Still here");
    await click("Alpha launch");
    await click("Still here");
    expect(message()).toContain("Still here");
    await turn.release();
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(message()).toContain("Still here");
    expect(calls.some((c) => c.url.endsWith("/open"))).toBe(false);
  });

  it("shows a selected past chat without archiving an empty chat mid-send", async () => {
    const turn = gate();
    const { calls } = await mountChatMode({ startEmpty: true, waitTurn: turn.wait });
    await send("Deliver me");
    await click("Alpha launch");
    expect(message()).toContain("Launch plan");
    expect(calls.some((c) => c.url.endsWith("/open"))).toBe(false);
    await turn.release();
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(calls.some((c) => c.url === "/api/assistant/past/chat-a/open")).toBe(true);
    expect(message()).toContain("Launch plan");
  });

  it("restores a draft's picked page across switches and remembers it on the new chat when sent", async () => {
    const { route } = await mountChatMode();

    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="New chat"]')!.click());
    await flush();
    const draftId = useChatDrafts.getState().activeDraftId!;
    await act(async () => {
      useChatDrafts.getState().updateDraft(draftId, { workspaceId: "ws-b", pagePath: "/workshop/sessions/reel-1" });
      setMessage(document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!, "Tighten this hook");
    });
    await flush();

    // Switch to existing Studio Alpha chat
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Alpha launch"]')!.click());
    await flush();
    expect(useWorkspace.getState().currentProjectId).toBe("ws-a");

    // Reopen parked draft -> restores split view, route, and ws-b
    await act(async () => {
      document.querySelector<HTMLButtonElement>(`li[data-chat-draft="${draftId}"] button[aria-label^="Draft: "]`)!.click();
    });
    await flush();
    expect(useWorkspace.getState().currentProjectId).toBe("ws-b");
    expect(useChatMode.getState().bare).toBe(false);
    expect(useChatMode.getState().page).toBe(true);
    expect(route.current).toBe("/workshop/sessions/reel-1");

    // Send -> new server chat inherits the remembered page for ws-b
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
    await flush();
    expect(keptChatPages().get("chat-new-1")).toEqual({ path: "/workshop/sessions/reel-1", ws: "ws-b" });
    // the page it was written beside stays beside the chat it became
    expect(useChatMode.getState().bare).toBe(false);
    expect(route.current).toBe("/workshop/sessions/reel-1");
  });

  it("keeps the page beside a new chat sent into the empty chat the server already has", async () => {
    const { calls } = await mountChatMode({ startEmpty: true });
    await act(async () => setMessage(document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!, "Tighten this hook"));
    await flush();
    await act(async () => {
      useChatDrafts.getState().updateDraft(useChatDrafts.getState().activeDraftId!, { pagePath: "/workshop/sessions/reel-1" });
      useChatMode.setState({ bare: false, page: true });
    });

    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
    await flush();
    expect(calls.some((c) => c.url === "/api/assistant/chats/chat-empty/turn")).toBe(true);
    expect(useChatMode.getState().bare).toBe(false);
  });

  it("auto-promotes an empty server chat to a local draft when typing in chat mode", async () => {
    await mountChatMode({ startEmpty: true });
    expect(useChatDrafts.getState().drafts).toHaveLength(0);

    await act(async () => setMessage(document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!, "Draft from empty chat"));
    await flush();

    const activeId = useChatDrafts.getState().activeDraftId;
    expect(activeId).toBeTruthy();
    expect(document.querySelector(`li[data-chat-draft="${activeId}"]`)?.textContent).toContain("Draft from empty chat");
  });

  it("parks an active draft when leaving chat mode so the floating assistant shows the real chat", async () => {
    await mountChatMode();

    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="New chat"]')!.click());
    await flush();
    await act(async () => setMessage(document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!, "Unfinished draft"));
    await flush();
    expect(useChatDrafts.getState().activeDraftId).toBeTruthy();

    // Leave chat mode -> draft stays parked in store, activeDraftId clears, floating dock is not trapped on the draft
    await act(async () => useChatMode.setState({ on: false }));
    await flush();
    expect(useChatDrafts.getState().activeDraftId).toBeNull();
    expect(useChatDrafts.getState().drafts).toHaveLength(1);
    expect(useChatDrafts.getState().drafts[0]?.draft.text).toBe("Unfinished draft");
  });

  it("opens the conversation and sidebar row before creation, then keeps them through the turn and list refresh", async () => {
    let created!: () => void;
    let accepted!: () => void;
    let stale!: () => void;
    let listed!: () => void;
    const list = new Promise<void>((resolve) => { listed = resolve; });
    let slowList = false;
    const { calls } = await mountChatMode({
      waitCreate: () => new Promise<void>((resolve) => { created = resolve; }),
      waitTurn: () => new Promise<void>((resolve) => { accepted = resolve; }),
      waitList: () => {
        if (!stale) return new Promise<void>((resolve) => { stale = resolve; });
        return slowList ? list : Promise.resolve();
      },
    });
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="New chat"]')!.click());
    const box = document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!;
    await act(async () => setMessage(box, "Start the project"));
    slowList = true;
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());

    const expectOpen = () => {
      expect(document.body.textContent).not.toContain("What should we make?");
      expect(document.body.textContent).not.toContain("Launch plan");
      expect(document.querySelectorAll('[data-chat-side] [aria-current="true"]')).toHaveLength(1);
      expect(document.querySelector('[data-chat-side] [aria-current="true"]')?.getAttribute("aria-label")).toBe("Start the project");
      expect(document.querySelector('[data-chat-draft]')).toBeNull();
      expect(document.querySelectorAll('[data-chat-message="user"]')).toHaveLength(1);
      expect(document.querySelector('[data-chat-message="user"]')?.textContent).toContain("Start the project");
    };
    expectOpen();
    expect(box.textContent).toBe("");
    expect(document.body.textContent).toContain("Sending…");
    expect(document.querySelector('[aria-label="Stop the reply"]')).toBeNull();
    await act(async () => setMessage(box, "Follow up"));
    await act(async () => created());
    expectOpen();
    expect(box.textContent).toBe("Follow up");
    await act(async () => window.dispatchEvent(new Event("focus")));
    expectOpen();
    await act(async () => accepted());
    expectOpen();
    expect(box.textContent).toBe("Follow up");
    expect(document.body.textContent).not.toContain("Sending…");
    await act(async () => listed());
    // A list requested before Send must not wipe out the newer server title.
    await act(async () => stale());
    expect(document.querySelector('[data-chat-side] [aria-current="true"]')?.getAttribute("aria-label")).toBe("New project");
    expect(document.querySelectorAll('[data-chat-message="user"]')).toHaveLength(1);
    expect(calls.filter((c) => c.url.endsWith("/turn"))).toHaveLength(1);
  });

  it("shows a picture immediately in an existing empty chat and restores it after a refusal", async () => {
    let refuse!: () => void;
    const { calls } = await mountChatMode({
      startEmpty: true, sendFails: true,
      waitTurn: () => new Promise<void>((resolve) => { refuse = resolve; }),
    });
    const picture = { name: "Frame.png", data: "YQ==", type: "image/png" as const };
    await act(async () => useAssistant.getState().addImage(picture));
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(document.querySelector('[data-chat-side] [aria-current="true"]')?.getAttribute("aria-label")).toBe("1 picture");
    expect(document.querySelector('[data-chat-message="user"] img')?.getAttribute("src")).toBe("data:image/png;base64,YQ==");
    await act(async () => refuse());
    expect(document.querySelector('[data-chat-message="user"]')).toBeNull();
    expect(document.querySelector('[data-chat-side] [aria-label="Sending"]')).toBeNull();
    expect(useChatDrafts.getState().drafts[0]?.draft.images).toEqual([picture]);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Server busy");
  });

  it("returns to the original draft if starting the chat fails before sending", async () => {
    const { calls } = await mountChatMode({ createFails: true });
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="New chat"]')!.click());
    const box = document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!;
    await act(async () => setMessage(box, "Keep these words"));
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
    expect(calls.some((c) => c.url.endsWith("/turn"))).toBe(false);
    expect(document.querySelector('[data-chat-message="user"]')).toBeNull();
    expect(box.textContent).toBe("Keep these words");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Could not start chat");
  });

  it("does not yank focus if the user switches during chat creation", async () => {
    let releaseCreate!: () => void;
    const waitCreate = () => new Promise<void>((r) => (releaseCreate = r));
    await mountChatMode({ sendFails: true, waitCreate });

    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="New chat"]')!.click());
    await flush();
    const draftId = useChatDrafts.getState().activeDraftId!;
    await act(async () => setMessage(document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!, "Slow send draft"));
    await flush();

    // The message is already on screen, with the draft still available for recovery.
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
    expect(useChatDrafts.getState().activeDraftId).toBe(draftId);
    expect(document.body.textContent).toContain("Sending…");
    expect(document.body.textContent).not.toContain("Launch plan");

    // Switch while the new chat has no server id.
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Alpha launch"]')!.click());
    await flush();
    expect(useChatDrafts.getState().activeDraftId).toBeNull();
    expect(document.body.textContent).toContain("Launch plan");

    // A background refusal parks the draft without changing the selection.
    await act(async () => {
      releaseCreate();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(useChatDrafts.getState().activeDraftId).toBeNull();
    expect(document.body.textContent).toContain("Launch plan");
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(useChatDrafts.getState().drafts.some((d) => d.id === draftId && d.draft.text === "Slow send draft")).toBe(true);
  });

  it("restores the draft on send failure and lets the user dismiss the error", async () => {
    const { calls } = await mountChatMode({ sendFails: true });

    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="New chat"]')!.click());
    await flush();
    const draftId = useChatDrafts.getState().activeDraftId!;
    await act(async () => {
      useChatDrafts.getState().updateDraft(draftId, { workspaceId: "ws-b" });
      setMessage(document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!, "Make a reel cut");
    });
    await flush();

    // Send fails -> draft is restored with its workspace and text, and error is shown & dismissible
    const sendBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!;
    await act(async () => sendBtn.click());
    await flush();

    expect(calls.some((c) => c.url === "/api/assistant/chats" && c.method === "POST")).toBe(true);
    const turnCall = calls.find((c) => /^\/api\/assistant\/chats\/chat-new-\d+\/turn$/.test(c.url));
    expect(turnCall?.body).toMatchObject({ text: "Make a reel cut", workspace: "ws-b" });

    // Restored after failure
    expect(useChatDrafts.getState().activeDraftId).toBe(draftId);
    expect(document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!.textContent).toBe("Make a reel cut");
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
    await act(async () => setMessage(document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!, "Will fail"));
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

  it("settling the open chat lands on New chat in the same workspace, keeps the page open, and archives it on the server", async () => {
    const { calls } = await mountChatMode({
      extraChats: [{ id: "chat-b", title: "Beta brainstorm", workspace: "ws-b" }],
      initialPath: "/library",
    });

    expect(useWorkspace.getState().currentProjectId).toBe("ws-a");
    expect(useChatMode.getState().bare).toBe(false);

    const settleBtn = document.querySelector<HTMLButtonElement>('button[aria-label=\'Settle "Alpha launch"\']')!;
    expect(settleBtn).not.toBeNull();
    await act(async () => settleBtn.click());
    await flush();

    // Never auto-opens Beta brainstorm or switches to Studio Beta; archives on the server via DELETE /api/assistant
    expect(calls.some((c) => c.url.includes("/past/chat-b/open"))).toBe(false);
    expect(calls.some((c) => c.url === "/api/assistant" && c.method === "DELETE")).toBe(true);
    expect(useWorkspace.getState().currentProjectId).toBe("ws-a");
    const activeId = useChatDrafts.getState().activeDraftId;
    const draft = useChatDrafts.getState().drafts.find((d) => d.id === activeId);
    expect(draft?.workspaceId).toBe("ws-a");
    expect(draft?.pagePath).toBe("/library");
    expect(useChatMode.getState().bare).toBe(false);
    expect(document.body.textContent).toContain("What should we make?");

    // Exiting chat mode drops the empty draft and shows the fresh empty server chat, not the settled chat
    await act(async () => {
      useAssistant.setState({ collapsed: false });
      useChatMode.setState({ on: false });
    });
    await flush();
    expect(document.body.textContent).not.toContain("Launch plan");
    expect(document.body.textContent).not.toContain("Ready to launch.");
  });

  it("deleting the open chat lands on New chat in its workspace, keeps the page open, and clears stale view", async () => {
    const { calls } = await mountChatMode({
      extraChats: [{ id: "chat-b", title: "Beta brainstorm", workspace: "ws-b" }],
      initialPath: "/library",
    });

    const rowBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Alpha launch"]')!;
    expect(rowBtn).not.toBeNull();
    await act(async () => {
      rowBtn.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await flush();

    const deleteItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes("Delete chat"))!;
    expect(deleteItem).not.toBeUndefined();
    await act(async () => deleteItem.click());
    await flush();

    const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent?.trim() === "Delete")!;
    expect(confirmBtn).not.toBeUndefined();
    await act(async () => confirmBtn.click());
    await flush();

    expect(calls.some((c) => c.url === "/api/assistant/past/chat-a" && c.method === "DELETE")).toBe(true);
    expect(calls.some((c) => c.url.includes("/past/chat-b/open"))).toBe(false);
    expect(useWorkspace.getState().currentProjectId).toBe("ws-a");
    const activeId = useChatDrafts.getState().activeDraftId;
    const draft = useChatDrafts.getState().drafts.find((d) => d.id === activeId);
    expect(draft?.workspaceId).toBe("ws-a");
    expect(draft?.pagePath).toBe("/library");
    expect(useChatMode.getState().bare).toBe(false);
    expect(document.body.textContent).toContain("What should we make?");

    // Exiting chat mode does not show the deleted chat
    await act(async () => {
      useAssistant.setState({ collapsed: false });
      useChatMode.setState({ on: false });
    });
    await flush();
    expect(document.body.textContent).not.toContain("Launch plan");
    expect(document.body.textContent).not.toContain("Ready to launch.");
  });

  it("discarding an active draft with a page beside it keeps that workspace and page open", async () => {
    await mountChatMode({ initialPath: "/library" });

    // Start a draft with a page beside it in ws-b
    await act(async () => {
      useChatDrafts.getState().startDraft({ workspaceId: "ws-b", pagePath: "/library" });
      useChatMode.setState({ bare: false, page: true });
    });
    await flush();
    const draftId = useChatDrafts.getState().activeDraftId!;
    await act(async () => setMessage(document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!, "Discard me"));
    await flush();
    expect(useWorkspace.getState().currentProjectId).toBe("ws-b");

    const discardBtn = document.querySelector<HTMLButtonElement>('button[aria-label=\'Discard draft "Discard me"\']')!;
    await act(async () => discardBtn.click());
    await flush();

    const nextId = useChatDrafts.getState().activeDraftId;
    expect(nextId).not.toBe(draftId);
    const nextDraft = useChatDrafts.getState().drafts.find((d) => d.id === nextId);
    expect(useWorkspace.getState().currentProjectId).toBe("ws-b");
    expect(nextDraft?.workspaceId).toBe("ws-b");
    expect(nextDraft?.pagePath).toBe("/library");
    expect(useChatMode.getState().bare).toBe(false);
  });

  it("picking a workspace in the sidebar scope pill filters chats, switches the window workspace, and keeps the page beside it", async () => {
    const { route } = await mountChatMode({
      extraChats: [{ id: "chat-b", title: "Beta brainstorm", workspace: "ws-b" }],
      initialPath: "/workshop/sessions/alpha-1",
    });

    expect(useWorkspace.getState().currentProjectId).toBe("ws-a");
    const scopeBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Workspace: All workspaces"]')!;
    expect(scopeBtn).not.toBeNull();

    // Radix DropdownMenu opens on pointerdown
    await act(async () => {
      scopeBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      scopeBtn.click();
    });
    await flush();

    const betaItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes("Studio Beta"))!;
    expect(betaItem).not.toBeUndefined();
    await act(async () => betaItem.click());
    await flush();

    // Scoped pill updates, sidebar hides ws-a chat, window switches to ws-b on a new draft, and workspace-specific path moves to tool index
    expect(document.querySelector('button[aria-label="Workspace: Studio Beta"]')).not.toBeNull();
    expect(document.querySelector('button[aria-label="Alpha launch"]')).toBeNull();
    expect(document.querySelector('button[aria-label="Beta brainstorm"]')).not.toBeNull();
    expect(useWorkspace.getState().currentProjectId).toBe("ws-b");
    const activeId = useChatDrafts.getState().activeDraftId;
    const draft = useChatDrafts.getState().drafts.find((d) => d.id === activeId);
    expect(draft?.workspaceId).toBe("ws-b");
    expect(draft?.pagePath).toBe("/workshop");
    expect(route.current).toBe("/workshop");
    expect(useChatMode.getState().bare).toBe(false);
  });

  it("populates the new-chat project picker when @-mentioning a project while empty, without overwriting a picked project", async () => {
    const { route } = await mountChatMode();

    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="New chat"]')!.click());
    await flush();
    expect(useChatMode.getState().bare).toBe(true);
    const picker = () => document.querySelector<HTMLButtonElement>('button[title="What this chat works on"]');
    expect(picker()?.textContent).toContain("Something new");

    const typeMention = async (value: string) => {
      const box = document.querySelector<HTMLDivElement>('[aria-label="Message the assistant"]')!;
      await act(async () => {
        setMessage(box, value);
        box.dispatchEvent(new Event("select", { bubbles: true }));
      });
      await flush();
    };

    // Tagging a Media Library folder leaves the project picker empty
    await typeMention("@Christmas");
    const folderOpt = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (el) => el.textContent?.includes("ChristmasGiftDiscount") && el.textContent?.includes("Library"),
    )!;
    expect(folderOpt).toBeTruthy();
    await act(async () => folderOpt.click());
    await flush();
    expect(useChatMode.getState().bare).toBe(true);
    expect(route.current).toBe("/");

    // Tagging a Project while empty populates the top WorkPicker and opens it beside the chat
    await typeMention("@Christmas");
    const projectOpt = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (el) => el.textContent?.includes("ChristmasGiftDiscount") && el.textContent?.includes("Project"),
    )!;
    expect(projectOpt).toBeTruthy();
    await act(async () => projectOpt.click());
    await flush();

    const activeId = useChatDrafts.getState().activeDraftId!;
    const draftAfterFirst = useChatDrafts.getState().drafts.find((d) => d.id === activeId);
    expect(draftAfterFirst?.pagePath).toBe("/workshop/sessions/ses-xmas");
    expect(route.current).toBe("/workshop/sessions/ses-xmas");
    expect(useChatMode.getState().bare).toBe(false);
    expect(useChatMode.getState().page).toBe(true);
    expect(picker()?.textContent).toContain("ChristmasGiftDiscount");

    // Tagging a second Project once one is already picked does not overwrite it
    await typeMention("@Other");
    const otherOpt = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (el) => el.textContent?.includes("OtherProject"),
    )!;
    expect(otherOpt).toBeTruthy();
    await act(async () => otherOpt.click());
    await flush();

    const draftAfterSecond = useChatDrafts.getState().drafts.find((d) => d.id === activeId);
    expect(draftAfterSecond?.pagePath).toBe("/workshop/sessions/ses-xmas");
    expect(route.current).toBe("/workshop/sessions/ses-xmas");
    expect(draftAfterSecond?.draft.refs.map((r) => r.id)).toContain("ses-other");
  });
});
