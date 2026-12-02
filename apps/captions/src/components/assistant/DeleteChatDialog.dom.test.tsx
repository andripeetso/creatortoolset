// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantChat, ChatCleanupEdit } from "@contracts/assistant";
import { DeleteChatDialog, defaultTrashIds } from "./DeleteChatDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));

const chat: AssistantChat = {
  id: "chat-1",
  title: "Christmas gift discount first cuts",
  at: 1000,
  last: "Draft 1 ready",
  count: 4,
};

function renderDialog(props: { onClose?: () => void; onDelete?: (c: AssistantChat) => Promise<void> } = {}) {
  const onClose = props.onClose ?? vi.fn();
  const onDelete = props.onDelete ?? vi.fn(async () => {});
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(<DeleteChatDialog chat={chat} title={chat.title} onClose={onClose} onDelete={onDelete} />);
  });
  return { onClose, onDelete };
}

function stubApi(edits: ChatCleanupEdit[], opts?: { cleanupFails?: boolean }) {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });

    if (url === `/api/assistant/chats/${chat.id}/cleanup` && method === "GET") {
      return Response.json({ edits });
    }
    if (url === "/api/editor/cleanup" && method === "POST") {
      if (opts?.cleanupFails) return Response.json({ error: "Disk busy" }, { status: 500 });
      const ids = (body as { ids: string[] }).ids;
      return Response.json({ ok: true, removed: ids.length, reviewRemoved: ids.length, permanent: false, trashedEditIds: ids, trashedReviewIds: ["rev-1"] });
    }
    return new Response(null, { status: 404 });
  });
  return calls;
}

describe("DeleteChatDialog", () => {
  it("pre-checks only unapproved, unshared, idle edits unique to the chat", () => {
    const edits: ChatCleanupEdit[] = [
      { id: "e-draft", name: "Draft", updatedAt: 1, bytes: 1000, reviewBytes: 500, reason: "draft", reviewIds: ["r1"] },
      { id: "e-rej", name: "Rejected", updatedAt: 1, bytes: 1000, reviewBytes: 0, reason: "rejected", reviewIds: [] },
      { id: "e-ok", name: "Approved", updatedAt: 1, bytes: 1000, reviewBytes: 500, reason: "approved", reviewIds: ["r2"] },
      { id: "e-share", name: "Shared", updatedAt: 1, bytes: 1000, reviewBytes: 500, reason: "review", reviewIds: ["r3"], shared: true },
      { id: "e-run", name: "Running", updatedAt: 1, bytes: 1000, reviewBytes: 0, reason: "review", reviewIds: [], running: true },
      { id: "e-other", name: "Branched", updatedAt: 1, bytes: 1000, reviewBytes: 0, reason: "draft", reviewIds: [], inOtherChat: true },
    ];
    expect(defaultTrashIds(edits)).toEqual(["e-draft", "e-rej"]);
  });

  it("keeps the plain confirmation when the chat created no live edits", async () => {
    const calls = stubApi([]);
    const { onClose, onDelete } = renderDialog();
    await flush();

    expect(document.body.textContent).toContain(`Delete "${chat.title}"?`);
    expect(document.body.textContent).not.toContain("Also move generated edits to trash");

    const deleteBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Delete")!;
    await act(async () => deleteBtn.click());
    await flush();

    expect(calls.some((c) => c.url === "/api/editor/cleanup")).toBe(false);
    expect(onDelete).toHaveBeenCalledWith(chat);
    expect(onClose).toHaveBeenCalled();
  });

  it("trashes only checked edits with their Review drafts before deleting the chat", async () => {
    const edits: ChatCleanupEdit[] = [
      { id: "e-1", name: "Video 1", updatedAt: 1, bytes: 200_000_000, reviewBytes: 50_000_000, reason: "review", reviewIds: ["r1"] },
      { id: "e-2", name: "Video 2 Approved", updatedAt: 1, bytes: 100_000_000, reviewBytes: 20_000_000, reason: "approved", reviewIds: ["r2"] },
    ];
    const calls = stubApi(edits);
    const { onClose, onDelete } = renderDialog();
    await flush();

    const boxes = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    // [0] master, [1] Video 1 (checked), [2] Video 2 Approved (unchecked)
    expect(boxes).toHaveLength(3);
    expect(boxes[1]!.checked).toBe(true);
    expect(boxes[2]!.checked).toBe(false);

    const deleteBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Delete & move to trash"))!;
    await act(async () => deleteBtn.click());
    await flush();

    const cleanupCall = calls.find((c) => c.url === "/api/editor/cleanup");
    expect(cleanupCall?.body).toEqual({ ids: ["e-1"], withReview: true, permanent: false });
    expect(onDelete).toHaveBeenCalledWith(chat);
    expect(onClose).toHaveBeenCalled();
  });

  it("does not delete the chat if moving edits to trash fails", async () => {
    const edits: ChatCleanupEdit[] = [
      { id: "e-1", name: "Video 1", updatedAt: 1, bytes: 1000, reviewBytes: 0, reason: "draft", reviewIds: [] },
    ];
    stubApi(edits, { cleanupFails: true });
    const { onClose, onDelete } = renderDialog();
    await flush();

    const deleteBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Delete & move to trash"))!;
    await act(async () => deleteBtn.click());
    await flush();

    expect(document.body.textContent).toContain("Disk busy");
    expect(onDelete).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("skips moving edits to trash when the user unchecks them", async () => {
    const edits: ChatCleanupEdit[] = [
      { id: "e-1", name: "Video 1", updatedAt: 1, bytes: 100_000_000, reviewBytes: 0, reason: "draft", reviewIds: [] },
      { id: "e-2", name: "Video 2", updatedAt: 1, bytes: 50_000_000, reviewBytes: 0, reason: "rejected", reviewIds: [] },
    ];
    const calls = stubApi(edits);
    const { onClose, onDelete } = renderDialog();
    await flush();

    const boxes = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(boxes[0]!.checked).toBe(true);
    // Master checkbox unchecks every edit
    await act(async () => boxes[0]!.click());
    expect(boxes[1]!.checked).toBe(false);
    expect(boxes[2]!.checked).toBe(false);

    const deleteBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Delete")!;
    await act(async () => deleteBtn.click());
    await flush();

    expect(calls.some((c) => c.url === "/api/editor/cleanup")).toBe(false);
    expect(onDelete).toHaveBeenCalledWith(chat);
    expect(onClose).toHaveBeenCalled();
  });
});
