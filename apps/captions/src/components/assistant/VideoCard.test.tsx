// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantMedia } from "@contracts/assistant";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { VideoCards } from "./VideoCard";

const cut: AssistantMedia = { id: "review:a1:2", kind: "video", title: "Tiny tumbles · Draft 2", src: "/p", href: "/review/a1?v=2", cut: { asset: "a1", n: 2, next: "B-roll", editor: "/editor/e1/v1" } };
let root: Root | undefined;
let host: HTMLDivElement | undefined;
const show = (media: AssistantMedia[]) => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(<MemoryRouter><VideoCards media={media} /></MemoryRouter>));
  return host;
};
const buttons = () => [...host!.querySelectorAll("button")].map((b) => b.textContent || b.getAttribute("aria-label") || "");
const press = (i: number) => act(async () => void host!.querySelectorAll("button")[i]!.click());
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  vi.unstubAllGlobals();
});

describe("a ready cut in the chat", () => {
  it("plays with Open in Review, Open in Editor, next-pass, Reject, and Move to trash buttons when a pass waits; a plain video keeps Open and no buttons", () => {
    const el = show([cut, { ...cut, id: "v", cut: undefined }]);
    expect(buttons()).toEqual(["Add B-roll", "Reject", "Move to trash"]);
    const links = [...el.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]);
    expect(links).toEqual([
      ["Tiny tumbles · Draft 2", "/review/a1?v=2"], ["Open in Review", "/review/a1?v=2"], ["Open in Editor", "/editor/e1/v1"],
      ["Tiny tumbles · Draft 2", "/review/a1?v=2"], ["Open ", "/review/a1?v=2"],
    ]);
  });

  it("a cut without a next pass has no Approve button, without its timeline has no Open in Editor, and keeps Reject and Move to trash", () => {
    const el = show([{ ...cut, cut: { asset: "a1", n: 2 } }]);
    expect([...el.querySelectorAll("a")].map((a) => a.textContent)).toEqual(["Tiny tumbles · Draft 2", "Open in Review"]);
    expect(buttons()).toEqual(["Reject", "Move to trash"]);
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
    expect(el.querySelector("video")).not.toBeNull();
    await press(0); // Reject
    expect(calls).toEqual([{ url: "/api/review/assets/a1/approval", body: { status: "rejected", version: 1 } }]);
    expect(el.querySelector("video")).toBeNull();
    expect(el.textContent).toContain("Rejected");
    expect(buttons()).toEqual(["Restore", "Delete", "Show"]);

    await press(0); // Restore
    expect(calls[1]).toEqual({ url: "/api/review/assets/a1/approval", body: { status: "needs_review", version: 1 } });
    expect(el.querySelector("video")).not.toBeNull();
    expect(buttons()).toEqual(["Reject", "Move to trash"]);
  });

  it("Delete moves the Editor edit and Review draft to trash and collapses to In trash", async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify({ mode: "edit", editId: "e1" }));
    }));
    const el = show([{ ...cut, cut: { asset: "a1", n: 1, editor: "/editor/e1/v1", state: "rejected" } }]);
    expect(buttons()).toEqual(["Restore", "Delete", "Show"]);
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

  it("collapses a replaced cut with a link to the newer draft and expands on Show", async () => {
    const el = show([{ ...cut, cut: { asset: "a1", n: 1, editor: "/editor/e1/v1", state: "replaced", latest: 2 } }]);
    expect(el.querySelector("video")).toBeNull();
    const links = [...el.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]);
    expect(links).toEqual([
      ["Tiny tumbles · Draft 2", "/review/a1?v=2"],
      ["Replaced by Draft 2", "/review/a1?v=2"],
    ]);
    expect(buttons()).toEqual(["Show"]);
    await press(0);
    expect(el.querySelector("video")).not.toBeNull();
    expect(buttons()).toEqual(["Hide"]);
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

  it("shows Changes requested and Approved badges on active cuts, hides Reject/Delete when approved, and collapses removed cuts without Show", () => {
    const el = show([
      { ...cut, id: "c1", cut: { asset: "a1", n: 1, state: "changes" } },
      { ...cut, id: "c2", cut: { asset: "a2", n: 1, state: "approved" } },
      { ...cut, id: "c3", cut: { asset: "a3", n: 1, state: "removed" } },
    ]);
    const items = [...el.querySelectorAll("li")];
    expect(items[0]!.textContent).toContain("Changes requested");
    expect([...items[0]!.querySelectorAll("button")].map((b) => b.textContent || b.getAttribute("aria-label"))).toEqual(["Reject", "Move to trash"]);
    expect(items[1]!.textContent).toContain("Approved");
    expect([...items[1]!.querySelectorAll("button")]).toHaveLength(0);
    expect(items[2]!.textContent).toContain("In trash");
    expect(items[2]!.querySelector("video")).toBeNull();
    expect([...items[2]!.querySelectorAll("button")]).toHaveLength(0);
  });
});

