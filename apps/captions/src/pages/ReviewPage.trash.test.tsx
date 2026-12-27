// @vitest-environment happy-dom
import { act, useCallback, useEffect, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DialogOpts } from "@/lib/dialogs";
import { thumbUrl, type ReviewAsset, type ReviewProject } from "@/lib/review";

// Review's bulk trash and drag-to-trash: inside projects too, never trashing hidden picks,
// settling partial failures without losing Undo, and keeping unrelated picks when trashing one card.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const state = {
  assets: [] as ReviewAsset[],
  bin: new Map<string, ReviewAsset>(),
  projects: [] as ReviewProject[],
  trashed: [] as string[],
  restored: [] as string[],
  patched: [] as Array<{ id: string; projectId?: string | null }>,
  failDelete: new Set<string>(),
  failPatch: new Set<string>(),
  confirms: [] as DialogOpts[],
};

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { dismiss: vi.fn(), error: vi.fn() }) }));
vi.mock("@/lib/auth", () => ({ useMe: () => ({ username: "owner", role: "admin" }), canChange: () => true }));
vi.mock("@/components/AppBar", () => ({
  AppBar: ({ children }: { children?: ReactNode }) => <header>{children}</header>,
  ToolIntro: () => null,
}));
vi.mock("@/lib/dialogs", () => ({
  confirmDialog: async (o: DialogOpts) => {
    state.confirms.push(o);
    return true;
  },
}));
vi.mock("@/lib/local-cache", () => ({
  useCachedLoad: <T,>(_url: string | null, load: () => Promise<T>) => {
    const [data, set] = useState<T | null>(null);
    const refresh = useCallback(async () => {
      set(await load());
    }, [load]);
    useEffect(() => {
      void refresh();
    }, [refresh]);
    return { data, set, refresh, error: "" };
  },
}));
vi.mock("@/lib/review", async (real) => {
  const mod = await real<typeof import("@/lib/review")>();
  return {
    ...mod,
    listReviewAssets: async () => [...state.assets],
    listReviewProjects: async () => [...state.projects],
    patchReviewAsset: async (id: string, patch: { finished?: boolean; projectId?: string | null }) => {
      if (state.failPatch.has(id)) throw new Error(`Locked ${id}`);
      state.patched.push({ id, projectId: patch.projectId });
      const a = state.assets.find((x) => x.id === id)!;
      if (patch.finished !== undefined) a.done = { finished: patch.finished, at: Date.now() };
      if (patch.projectId !== undefined) a.projectId = patch.projectId ?? undefined;
      return a;
    },
    deleteReviewAsset: async (id: string) => {
      if (state.failDelete.has(id)) throw new Error(`Already deleted ${id}`);
      const a = state.assets.find((x) => x.id === id);
      if (a) state.bin.set(id, a);
      state.trashed.push(id);
      state.assets = state.assets.filter((x) => x.id !== id);
      return { ok: true as const };
    },
    restoreReviewAsset: async (id: string) => {
      state.restored.push(id);
      const a = state.bin.get(id);
      if (a) {
        state.bin.delete(id);
        state.assets = [a, ...state.assets];
      }
      return (a ?? { id }) as ReviewAsset;
    },
  };
});

import ReviewPage from "./ReviewPage";
import { undoLatest } from "@/lib/undo";

const asset = (id: string, name: string, projectId?: string): ReviewAsset => ({
  id,
  name,
  projectId,
  approval: { status: "none" },
  versions: [],
  download: true,
  createdAt: 1,
  updatedAt: 1,
});

function dragEvent(type: string, data: Record<string, string>) {
  const e = new Event(type, { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown };
  e.dataTransfer = { types: Object.keys(data), getData: (t: string) => data[t] ?? "", files: [] };
  return e;
}

const flush = () => act(async () => new Promise<void>((r) => setTimeout(r, 0)));

let root: Root | undefined;
let host: HTMLDivElement | undefined;

beforeEach(() => {
  state.assets = [];
  state.bin = new Map();
  state.projects = [];
  state.trashed = [];
  state.restored = [];
  state.patched = [];
  state.failDelete = new Set();
  state.failPatch = new Set();
  state.confirms = [];
});

afterEach(async () => {
  while (undoLatest()) {
    // drain any undo entries left by the test
  }
  await flush();
  if (root) act(() => root!.unmount());
  host?.remove();
  root = host = undefined;
});

async function mount(route = "/review") {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <MemoryRouter initialEntries={[route]}>
        <ReviewPage />
      </MemoryRouter>,
    );
  });
  await flush();
  return host;
}

const cardOf = (el: HTMLElement, id: string) => el.querySelector(`a[href="/review/${id}"]`)!.closest("[draggable]") as HTMLElement;

describe("ReviewPage bulk trash and drag-to-trash", () => {
  it("keeps folder covers and counts in sync through trash and undo", async () => {
    state.projects = [{ id: "p1", name: "Series", createdAt: 1 }, { id: "p2", name: "Archived", createdAt: 2 }];
    const clips = ["a", "b", "c", "d", "e", "f"].map((id) => ({
      ...asset(id, id, "p1"),
      versions: [{ n: 1, createdAt: 1, status: "ready" } as ReviewAsset["versions"][number]],
    }));
    clips[1].versions.push({ n: 2, createdAt: 2, status: "processing" } as ReviewAsset["versions"][number]);
    const done = { finished: true, at: 3 };
    state.assets = [
      ...clips,
      { ...asset("done", "Finished", "p1"), done },
      { ...asset("out", "Rejected", "p2"), approval: { status: "rejected" } },
      { ...asset("loose", "Orphan", "gone"), done },
    ];
    const el = await mount();
    const folder = () => el.querySelector('a[href="/review?p=p1"]')!;
    const covers = () => [...folder().querySelectorAll("img")].map((img) => img.getAttribute("src"));
    const urls = clips.map((a) => thumbUrl(a));
    expect(el.querySelector('a[href="/review?done=1"]')!.textContent).toBe("Finished2");
    expect(el.querySelector('a[href="/review?rejected=1"]')!.textContent).toBe("Rejected1");
    expect(folder().textContent).toContain("7 videos · 1 finished");
    expect(covers()).toEqual([urls[0], urls[2], urls[3], urls[4]]);

    const trash = el.querySelector('a[aria-label="Trash"]')!;
    await act(async () => void trash.dispatchEvent(dragEvent("drop", { "application/x-review-asset": "a" })));
    await flush();
    expect(folder().textContent).toContain("6 videos · 1 finished");
    expect(covers()).toEqual(urls.slice(2));
    expect(undoLatest()).toBe(true);
    await flush();
    expect(folder().textContent).toContain("7 videos · 1 finished");
    expect(covers()).toEqual([urls[0], urls[2], urls[3], urls[4]]);
  });

  it("inside a folder the rejected videos sit in a folded section under the ones being worked on, and Review's top level keeps them under Rejected", async () => {
    state.projects = [{ id: "p1", name: "Tiny Acrobatics series", createdAt: 1 } as ReviewProject];
    state.assets = [asset("live", "Episode one", "p1"), { ...asset("out", "Episode two", "p1"), approval: { status: "rejected" } }];
    await mount("/review?p=p1");
    const folded = host!.querySelector("details")!;
    expect(folded.querySelector("summary")!.textContent).toBe("Rejected 1");
    expect(folded.textContent).toContain("Episode two");
    expect(folded.textContent).not.toContain("Episode one");
    // the one being worked on is in the list above, not in the folded section
    expect(host!.textContent).toContain("Episode one");
    expect(folded.open).toBe(false);
  });

  it("shows the Trash drop target inside a project and trashes dropped videos", async () => {
    state.projects = [{ id: "p1", name: "Launch", createdAt: 1 }];
    state.assets = [asset("a", "Cut A", "p1"), asset("b", "Cut B", "p1")];
    const el = await mount("/review?p=p1");
    const trash = el.querySelector('a[aria-label="Trash"]')!;
    expect(trash).not.toBeNull();
    await act(async () => void trash.dispatchEvent(dragEvent("drop", { "application/x-review-asset": "a,b" })));
    await flush();
    expect(state.trashed).toEqual(["a", "b"]);
    expect(state.confirms[0]).toMatchObject({ title: "Move 2 videos to the trash?", body: "They can be restored for 30 days." });
  });

  it("drops hidden videos from the selection so marking one finished never trashes it behind the user's back", async () => {
    state.assets = [asset("a", "Cut A"), asset("b", "Cut B")];
    const el = await mount("/review");
    act(() => void cardOf(el, "a").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })));
    act(() => void cardOf(el, "b").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })));
    expect(el.textContent).toContain("2 videos selected");

    // right-click A → Mark finished moves A out of In progress
    await act(async () => void cardOf(el, "a").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })));
    const markFinished = [...document.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent?.includes("Mark finished")) as HTMLElement;
    await act(async () => markFinished.click());
    await flush();
    expect(el.textContent).toContain("1 video selected");

    const trashBtn = [...el.querySelectorAll("button")].find((b) => b.textContent?.includes("Move to trash")) as HTMLElement;
    await act(async () => trashBtn.click());
    await flush();
    expect(state.trashed).toEqual(["b"]);
  });

  it("handles a partial failure without losing Undo for the videos that did move to trash", async () => {
    state.assets = [asset("a", "Cut A"), asset("b", "Cut B")];
    state.failDelete.add("a");
    const el = await mount("/review");
    const trash = el.querySelector('a[aria-label="Trash"]')!;
    await act(async () => void trash.dispatchEvent(dragEvent("drop", { "application/x-review-asset": "a,b" })));
    await flush();
    expect(state.trashed).toEqual(["b"]);
    expect(el.textContent).toContain("Could not move 1 video to trash: Already deleted a");

    expect(undoLatest()).toBe(true);
    await flush();
    expect(state.restored).toEqual(["b"]);
  });

  it("uses singular wording and keeps other selected videos when trashing one unselected video", async () => {
    state.assets = [asset("a", "Cut A"), asset("b", "Cut B"), asset("c", "Cut C")];
    const el = await mount("/review");
    act(() => void cardOf(el, "a").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })));
    act(() => void cardOf(el, "b").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })));
    expect(el.textContent).toContain("2 videos selected");

    const trash = el.querySelector('a[aria-label="Trash"]')!;
    await act(async () => void trash.dispatchEvent(dragEvent("drop", { "application/x-review-asset": "c" })));
    await flush();
    expect(state.trashed).toEqual(["c"]);
    expect(state.confirms[0]).toMatchObject({ title: "Move “Cut C” to the trash?", body: "It can be restored for 30 days." });
    expect(el.textContent).toContain("2 videos selected");
  });

  it("clears the Shift-click anchor when a trashed video is removed from selection", async () => {
    state.assets = [asset("a", "Cut A"), asset("b", "Cut B"), asset("c", "Cut C")];
    const el = await mount("/review");
    act(() => void cardOf(el, "a").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })));
    const trashBtn = [...el.querySelectorAll("button")].find((b) => b.textContent?.includes("Move to trash")) as HTMLElement;
    await act(async () => trashBtn.click());
    await flush();
    expect(undoLatest()).toBe(true);
    await flush();

    // A is back, nothing is selected; Shift-clicking C must pick only C, not A..C
    act(() => void cardOf(el, "c").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true })));
    expect(el.textContent).toContain("1 video selected");
  });

  it("handles a partial move failure without losing Undo and keeps the failed video selected", async () => {
    state.projects = [{ id: "p1", name: "Launch", createdAt: 1 }];
    state.assets = [asset("a", "Cut A"), asset("b", "Cut B")];
    state.failPatch.add("a");
    const el = await mount("/review");
    act(() => void cardOf(el, "a").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })));
    act(() => void cardOf(el, "b").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })));
    expect(el.textContent).toContain("2 videos selected");

    const folder = el.querySelector('a[href="/review?p=p1"]')!;
    await act(async () => void folder.dispatchEvent(dragEvent("drop", { "application/x-review-asset": "a,b" })));
    await flush();

    expect(state.patched).toEqual([{ id: "b", projectId: "p1" }]);
    expect(el.textContent).toContain("Could not move 1 video: Locked a");
    expect(el.textContent).toContain("1 video selected");

    state.patched = [];
    expect(undoLatest()).toBe(true);
    await flush();
    expect(state.patched).toEqual([{ id: "b", projectId: null }]);
  });
});
