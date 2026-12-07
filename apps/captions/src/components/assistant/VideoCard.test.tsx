// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantMedia } from "@contracts/assistant";
import { useChatMode } from "@/lib/chat-mode";
import { useFeedback } from "@/lib/review-feedback";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { VideoCards } from "./VideoCard";

const cut: AssistantMedia = { id: "review:a1:2", kind: "video", title: "Tiny tumbles · Draft 2", src: "/p", href: "/review/a1?v=2", duration: 42, cut: { asset: "a1", n: 2, next: "B-roll", editor: "/editor/e1/v1" } };
let root: Root | undefined;
let host: HTMLDivElement | undefined;
const show = (media: AssistantMedia[], route = "/") => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(<MemoryRouter initialEntries={[route]}><VideoCards media={media} /></MemoryRouter>));
  return host;
};
const buttons = () => [...host!.querySelectorAll("button")].map((b) => b.textContent || b.getAttribute("aria-label") || "");
const press = (i: number) => act(async () => void host!.querySelectorAll("button")[i]!.click());
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  useFeedback.setState({ count: null, current: null, on: false, slot: null, rev: 0 });
  useChatMode.setState({ on: false, page: true, bare: false });
  vi.unstubAllGlobals();
});

describe("a ready cut in the chat", () => {
  it("never mounts a <video> player and renders compact cards with Open in Editor, next-pass, and Reject (no trash on Draft 2+)", () => {
    const el = show([cut, { ...cut, id: "v", cut: undefined }]);
    expect(el.querySelectorAll("video")).toHaveLength(0);
    // Draft 2: the trash would take Draft 1 with it, so only Reject
    expect(buttons()).toEqual(["Add B-roll", "Reject"]);
    const links = [...el.querySelectorAll("a")].map((a) => [a.getAttribute("href"), a.textContent]);
    expect(links).toEqual([
      ["/review/a1?v=2", "0:42"],
      ["/review/a1?v=2", "Tiny tumblesDraft 2"],
      ["/review/a1?v=2", "Open in Review"],
      ["/editor/e1/v1", "Open in Editor"],
      ["/review/a1?v=2", "0:42Tiny tumbles · Draft 2Click to open"],
    ]);
  });

  it("highlights the currently open Review or Editor card on the right stage and swaps actions accordingly", () => {
    const a: AssistantMedia = { ...cut, id: "c1" };
    const b: AssistantMedia = { ...cut, id: "c2", title: "Tiny tumbles · Version B", href: "/review/a2?v=1", cut: { asset: "a2", n: 1, editor: "/editor/e1/v2" } };
    const el = show([a, b], "/review/a1?v=2");
    const items = [...el.querySelectorAll("li")];
    expect(items[0]!.getAttribute("data-stage")).toBe("review");
    expect(items[0]!.textContent).toContain("Viewing");
    expect([...items[0]!.querySelectorAll("a")].find((x) => x.textContent === "Open in Review")?.getAttribute("aria-current")).toBe("page");
    expect(items[1]!.getAttribute("data-stage")).toBeNull();
    expect(items[1]!.textContent).not.toContain("Viewing");

    // When editing Version B on the right, Version B shows Editing + highlights Open in Editor
    act(() => root!.unmount());
    host!.remove();
    const elEd = show([a, b], "/editor/e1/v2");
    const edItems = [...elEd.querySelectorAll("li")];
    expect(edItems[0]!.getAttribute("data-stage")).toBeNull();
    expect(edItems[1]!.getAttribute("data-stage")).toBe("editor");
    expect(edItems[1]!.textContent).toContain("Editing");
    expect([...edItems[1]!.querySelectorAll("a")].map((x) => x.textContent)).toContain("Open in Review");
    expect([...edItems[1]!.querySelectorAll("a")].find((x) => x.textContent === "Open in Editor")?.getAttribute("aria-current")).toBe("page");
  });

  it("clears active stage badge while the right pane is hidden in chat mode and reveals it when a card is clicked", () => {
    useChatMode.setState({ on: true, page: false, bare: false });
    const el = show([cut], "/review/a1?v=2");
    expect(el.querySelector("li")!.getAttribute("data-stage")).toBeNull();
    expect(el.textContent).not.toContain("Viewing");

    act(() => {
      el.querySelector("a")!.click();
    });
    expect(useChatMode.getState().page).toBe(true);
    expect(useChatMode.getState().bare).toBe(false);
  });

  it("a first-draft cut without a next pass has no Add button, without its timeline has no Open in Editor, and keeps Reject and Trash", () => {
    const el = show([{ ...cut, title: "Tiny tumbles · Draft 1", href: "/review/a1?v=1", cut: { asset: "a1", n: 1 } }]);
    expect([...el.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["/review/a1?v=1", "/review/a1?v=1", "/review/a1?v=1"]);
    expect(buttons()).toEqual(["Reject", "Trash"]);
  });

  it("the next-pass button approves that version to start the pass in one POST", async () => {
    const calls: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      calls.push(JSON.parse(String(init.body)));
      return new Response("{}");
    }));
    show([cut]);
    await press(0);
    expect(calls).toEqual([{ status: "approved", version: 2 }]);
    expect(buttons()[0]).toBe("Adding B-roll");
  });

  it("Reject marks the cut rejected, collapses it out of the way, and Restore brings it back", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response("{}");
    }));
    const el = show([{ ...cut, cut: { asset: "a1", n: 1, editor: "/editor/e1/v1" } }]);
    expect(el.querySelector("video")).toBeNull();
    await press(0); // Reject
    expect(calls).toEqual([{ url: "/api/review/assets/a1/approval", body: { status: "rejected", version: 1 } }]);
    expect(el.querySelector("video")).toBeNull();
    expect(el.textContent).toContain("Rejected");
    expect(buttons()).toEqual(["Restore", "Delete"]);

    await press(0); // Restore
    expect(calls[1]).toEqual({ url: "/api/review/assets/a1/approval", body: { status: "needs_review", version: 1 } });
    expect(el.querySelector("video")).toBeNull();
    expect(buttons()).toEqual(["Reject", "Trash"]);
  });

  it("a rejected Draft 2+ card shows Restore without Delete so it cannot trash earlier drafts", () => {
    const el = show([{ ...cut, cut: { asset: "a1", n: 2, editor: "/editor/e1/v1", state: "rejected" } }]);
    expect(el.textContent).toContain("Rejected");
    expect(buttons()).toEqual(["Restore"]);
  });

  it("Delete moves the Editor edit and Review draft to trash and collapses to In trash", async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify({ mode: "edit", editId: "e1" }));
    }));
    const el = show([{ ...cut, cut: { asset: "a1", n: 1, editor: "/editor/e1/v1", state: "rejected" } }]);
    expect(buttons()).toEqual(["Restore", "Delete"]);
    await press(1); // Delete
    expect(calls).toEqual([
      { url: "/api/editor/e1/discard", method: "POST", body: { variant: "v1" } },
      { url: "/api/review/assets/a1", method: "DELETE", body: undefined },
    ]);
    expect(el.textContent).toContain("In trash");
    expect(el.querySelector("video")).toBeNull();
    expect(buttons()).toEqual([]);
  });

  it("Delete surfaces an Editor discard error and does not half-delete Review", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push(url);
      return new Response(JSON.stringify({ error: "Not yours" }), { status: 403 });
    }));
    const el = show([{ ...cut, cut: { asset: "a1", n: 1, editor: "/editor/e1/v1", state: "rejected" } }]);
    await press(1); // Delete
    expect(calls).toEqual(["/api/editor/e1/discard"]);
    expect(el.textContent).toContain("Not yours");
    expect(el.textContent).toContain("Rejected");
  });

  it("collapses a replaced cut with links to both the older draft and the newer draft without an inline video toggle", () => {
    const el = show([{ ...cut, cut: { asset: "a1", n: 1, editor: "/editor/e1/v1", state: "replaced", latest: 2 } }]);
    expect(el.querySelector("video")).toBeNull();
    const links = [...el.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]);
    expect(links).toEqual([
      ["", "/review/a1?v=2"],
      ["Tiny tumblesDraft 2", "/review/a1?v=2"],
      ["Replaced by Draft 2", "/review/a1?v=2"],
    ]);
    expect(buttons()).toEqual([]);
  });

  it("collapses an updating cut and shows Rejected when v1 was rejected before regenerating", () => {
    const el = show([
      { ...cut, id: "c1", cut: { asset: "a1", n: 1, state: "updating" } },
      { ...cut, id: "c2", cut: { asset: "a2", n: 1, state: "updating", rejected: true } },
    ]);
    expect(el.querySelectorAll("video")).toHaveLength(0);
    const items = [...el.querySelectorAll("li")];
    expect(items[0]!.textContent).toContain("Making Draft 2");
    expect(items[0]!.textContent).not.toContain("Rejected");
    expect(items[1]!.textContent).toContain("Rejected");
    expect(items[1]!.textContent).toContain("Making Draft 2");
  });

  it("shows Changes requested and Approved badges on active cuts, hides Reject/Delete when approved, and collapses removed cuts", () => {
    const el = show([
      { ...cut, id: "c1", cut: { asset: "a1", n: 1, state: "changes" } },
      { ...cut, id: "c2", cut: { asset: "a2", n: 1, state: "approved" } },
      { ...cut, id: "c3", cut: { asset: "a3", n: 1, state: "removed" } },
    ]);
    const items = [...el.querySelectorAll("li")];
    expect(items[0]!.textContent).toContain("Changes requested");
    expect([...items[0]!.querySelectorAll("button")].map((b) => b.textContent || b.getAttribute("aria-label"))).toEqual(["Reject", "Trash"]);
    expect(items[1]!.textContent).toContain("Approved");
    expect([...items[1]!.querySelectorAll("button")]).toHaveLength(0);
    // a draft in the trash is one thin line: its name struck, its draft tag unstruck, no thumbnail
    expect(items[2]!.textContent).toBe("Tiny tumblesDraft 2In trash");
    const spans = [...items[2]!.querySelectorAll("p span")];
    expect(spans[0]!.className).toContain("line-through");
    expect(spans[1]!.className).not.toContain("line-through");
    expect(items[2]!.querySelector("img")).toBeNull();
    expect(items[2]!.querySelector("video")).toBeNull();
    expect([...items[2]!.querySelectorAll("button")]).toHaveLength(0);
  });

  it("shows clickable feedback count pill on cuts with comments and expands their loaded comments inline", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            asset: { id: "a1", name: "Clip A", versions: [{ n: 2 }] },
            comments: [
              { id: "c1", version: 2, t: 11, text: "Fix jump cut here", author: "ana", createdAt: 1000 },
              { id: "c2", version: 2, t: 25, text: "Audio pop", author: "ana", resolved: true, createdAt: 1001 },
            ],
          }),
        ),
      ),
    );
    const el = show([
      { ...cut, id: "c1", cut: { asset: "a1", n: 2, comments: 2, openComments: 1 } },
      { ...cut, id: "c2", cut: { asset: "a2", n: 1 } },
    ]);
    const items = [...el.querySelectorAll("li")];
    expect(items[0]!.textContent).toContain("1 feedback");
    expect(items[1]!.textContent).toContain("Needs review");

    const toggleBtn = [...items[0]!.querySelectorAll("button")].find((b) => b.textContent?.includes("1 feedback"))!;
    await act(async () => {
      toggleBtn.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(items[0]!.textContent).toContain("0:11");
    expect(items[0]!.textContent).toContain("Fix jump cut here");
    expect(items[0]!.textContent).toContain("Audio pop");
  });

  it("opens the materialization confirmation dialog instead of navigating immediately when cut.symbolic is unmaterialized", async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, method: init?.method });
      if (url === "/api/editor/e1/drafts/v1/materialize" && init?.method === "POST") {
        return Response.json({ status: "ready", editId: "e1", variant: "v1", editorHref: "/editor/e1/v1" });
      }
      return new Response(null, { status: 404 });
    }));

    const symbolicCut: AssistantMedia = {
      ...cut,
      cut: {
        asset: "a1",
        n: 2,
        editor: "/editor/e1/v1",
        symbolic: { generator: "closed_pipeline", materialized: false, manifestRef: "drafts/v1/manifest.json" },
      },
    };
    const el = show([symbolicCut]);
    const editorLink = [...el.querySelectorAll("a")].find((a) => a.textContent === "Open in Editor")!;
    expect(editorLink).toBeDefined();

    await act(async () => {
      editorLink.click();
    });

    expect(document.body.textContent).toContain("Prepare this video for the Editor?");
    expect(calls).toEqual([]);

    const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Prepare & Open in Editor",
    )!;
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(calls).toEqual([{ url: "/api/editor/e1/drafts/v1/materialize", method: "POST" }]);
  });
});


