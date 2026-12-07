// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewView } from "@/lib/review";
import { useAuth, type Me } from "@/lib/auth";
import { useChatMode } from "@/lib/chat-mode";
import { useFeedback } from "@/lib/review-feedback";
import { useWorkPrefs } from "@/lib/setup";
import { FeedbackSlot } from "@/components/assistant/FeedbackBar";

// the editor's default keys, so the page never asks the server for the person's own
useWorkPrefs.setState({ prefs: {} as never });

// The Review page in a DOM, with a test plug-in whose panel sends a play plan that skips a span: the page's player
// must skip it as it plays. The server calls are replaced by one fixed view; the plug-in is the only slot.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({ view: null as unknown }));

vi.mock("@/lib/local-cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/local-cache")>()),
  useCachedLoad: () => {
    const [data, set] = useState(h.view);
    return { data, set, refresh: async () => {} };
  },
}));

vi.mock("@/plugins.gen", async () => {
  const { createElement, useEffect } = await vi.importActual<typeof import("react")>("react");
  // a panel that sends one plan on mount: frames 50 to 75 are cut (at 25 fps, 2 s to 3 s)
  function TinyPanel({ preview }: { preview: { setPlan: (p: unknown) => void } }) {
    useEffect(() => {
      preview.setPlan({ fps: 25, skips: [[50, 75]], mutes: [], holds: [], cards: [], frames: [] });
    }, [preview]);
    return createElement("p", null, "Tiny panel");
  }
  return { webPlugins: [{ id: "tiny", review: { panels: [{ id: "edits", panel: TinyPanel }] } }] };
});

// imported after the mocks
const { default: ReviewAssetPage } = await import("./ReviewAssetPage");

const version = {
  n: 1,
  name: "Cut",
  duration: 8,
  fps: 25,
  width: 1080,
  height: 1920,
  status: "ready" as const,
  progress: 100,
  bytes: 1000,
  createdAt: 0,
};

const view: ReviewView = {
  asset: {
    id: "a1",
    name: "Asset",
    approval: { status: "none" },
    versions: [version],
    download: false,
    createdAt: 0,
  },
  comments: [],
  manage: true,
  user: "owner",
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = null;
  host = null;
  useChatMode.setState({ on: false, shown: false, page: true, bare: false });
  useFeedback.setState({ count: null, current: null, on: false, slot: null, rev: 0, added: null });
  vi.unstubAllGlobals();
});

describe("the Review page's player follows a plug-in's play plan", () => {
  it("skips the span the plan names as the playhead reaches it", async () => {
    useAuth.setState({ me: { username: "owner", role: "admin", cloud: false, off: [] } as Me });
    h.view = view;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={["/review/a1"]}>
          <Routes>
            <Route path="/review/:assetId" element={<ReviewAssetPage />} />
          </Routes>
        </MemoryRouter>,
      );
    });
    await act(async () => {});

    const video = host.querySelector("video") as HTMLVideoElement | null;
    expect(video).not.toBeNull();
    expect(host.textContent).toContain("Tiny panel");

    // play, then the playhead arrives at frame 51 (inside the span): the page's follower jumps it to frame 75
    await act(async () => {
      video!.dispatchEvent(new Event("play"));
    });
    await act(async () => {
      video!.currentTime = 51 / 25;
      video!.dispatchEvent(new Event("seeked"));
    });
    expect(video!.currentTime).toBe(75 / 25);
  });
});

describe("a cut whose faces aren't blurred yet", () => {
  const render = async (v: ReviewView) => {
    useAuth.setState({ me: { username: "owner", role: "admin", cloud: false, off: [] } as Me });
    h.view = v;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={["/review/a1"]}>
          <Routes>
            <Route path="/review/:assetId" element={<ReviewAssetPage />} />
          </Routes>
        </MemoryRouter>,
      );
    });
    await act(async () => {});
    return host.textContent ?? "";
  };

  it("shows the Not blurred yet chip on its version", async () => {
    expect(await render({ ...view, asset: { ...view.asset, owner: "owner", versions: [{ ...version, notBlurred: true }] } })).toContain("Not blurred yet");
  });

  it("warns on a share link that is already on, and leaves it on", async () => {
    const share = { token: "t1", enabled: true, download: true };
    await render({ ...view, asset: { ...view.asset, owner: "owner", share, versions: [{ ...version, notBlurred: true }] } });
    expect(host!.querySelector('[title="This link shows a cut whose faces aren\'t blurred yet"]')).not.toBeNull();
  });

  it("shows no chip and no warning on a blurred cut", async () => {
    expect(await render({ ...view, asset: { ...view.asset, owner: "owner", share: { token: "t1", enabled: true, download: true } } })).not.toContain("Not blurred yet");
    expect(host!.querySelector('[title="This link shows a cut whose faces aren\'t blurred yet"]')).toBeNull();
  });
});

describe("the voice choices under the player", () => {
  const off = 'button[title="the recording as it is, levelled"]';
  const stems = (fx: string[]) => ({ groups: [{ key: "g1", label: "Mic", mix: 1 }], fx, voice: fx[0] ?? "off", duration: 8 });
  const render = async (v: ReviewView) => {
    useAuth.setState({ me: { username: "owner", role: "admin", cloud: false, off: [] } as Me });
    h.view = v;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={["/review/a1"]}>
          <Routes>
            <Route path="/review/:assetId" element={<ReviewAssetPage />} />
          </Routes>
        </MemoryRouter>,
      );
    });
    await act(async () => {});
  };

  it("are left out while the stems carry no enhanced voice", async () => {
    await render({ ...view, asset: { ...view.asset, versions: [{ ...version, stems: stems([]) }] } });
    expect(host!.querySelector(off)).toBeNull();
  });

  it("show Off and each enhanced voice when the stems carry one", async () => {
    await render({ ...view, asset: { ...view.asset, versions: [{ ...version, stems: stems(["adobe"]) }] } });
    expect(host!.querySelector(off)).not.toBeNull();
    expect(host!.querySelector('button[title="Adobe voice"]')).not.toBeNull();
  });

  it("show Off and the one enhanced voice for a set from before enhancer lists (no fx)", async () => {
    const older = { groups: [{ key: "g1", label: "Mic", mix: 1 }], voice: "enhanced", duration: 8 } as unknown as ReturnType<typeof stems>;
    await render({ ...view, asset: { ...view.asset, versions: [{ ...version, stems: older }] } });
    expect(host!.querySelector(off)).not.toBeNull();
    expect(host!.querySelector('button[title="Enhanced voice"]')).not.toBeNull();
  });
});

describe("submitting a comment snaps focus back to the timeline", () => {
  it("moves focus to the player immediately on Enter and keeps FeedbackSlot mounted without stealing focus back", async () => {
    useAuth.setState({ me: { username: "owner", role: "admin", cloud: false, off: [] } as Me });
    useChatMode.setState({ on: true, shown: true, page: true, bare: false });
    useFeedback.setState({ on: true });
    h.view = view;

    const counts: Array<number | null> = [];
    const unsub = useFeedback.subscribe((s, prev) => {
      if (s.count !== prev.count) counts.push(s.count);
    });

    let resolvePost!: (r: Response) => void;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/review/assets/a1/comments" && init?.method === "POST") {
        return new Promise<Response>((r) => {
          resolvePost = r;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({})));
    });
    vi.stubGlobal("fetch", fetchMock);

    // Mirrors AssistantDock: mounts FeedbackSlot while feedback mode is on and count !== null
    function DockMirror() {
      const feedbackOn = useFeedback((s) => s.on && s.count !== null);
      return feedbackOn ? <FeedbackSlot /> : null;
    }

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={["/review/a1"]}>
          <DockMirror />
          <Routes>
            <Route path="/review/:assetId" element={<ReviewAssetPage />} />
          </Routes>
        </MemoryRouter>,
      );
    });
    await act(async () => {});

    const box = host.querySelector<HTMLTextAreaElement>('textarea[placeholder="Write a comment"]')!;
    expect(box).not.toBeNull();
    box.focus();
    expect(document.activeElement).toBe(box);

    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(box, "Tighten this cut");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });

    counts.length = 0;
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    // Focus snaps away from the textarea to the player immediately, before the POST finishes
    const player = host.querySelector<HTMLDivElement>('div[tabindex="-1"]')!;
    expect(player).not.toBeNull();
    expect(document.activeElement).toBe(player);

    // Resolve the POST: count moves 0 -> 1 without dipping to null, and focus stays on the player
    await act(async () => {
      resolvePost(
        new Response(
          JSON.stringify({
            id: "c-new",
            version: 1,
            t: 2,
            text: "Tighten this cut",
            author: "owner",
            createdAt: 1000,
            mine: true,
          }),
        ),
      );
      await new Promise((r) => setTimeout(r, 10));
    });

    unsub();
    expect(counts).toEqual([1]);
    expect(document.activeElement).toBe(player);
  });
});

describe("isLocalOnThisMac and stable window keydown listener", () => {
  it("gates local playback on localDeviceId when present and falls back to Mac path heuristic when absent", async () => {
    const { isLocalOnThisMac } = await import("./ReviewAssetPage");
    try {
      document.documentElement.dataset.macDevice = "mac-a";
      expect(isLocalOnThisMac({ local: "/Users/alice/clip.mp4", localDeviceId: "mac-a" })).toBe(true);
      expect(isLocalOnThisMac({ local: "/Users/alice/clip.mp4", localDeviceId: "mac-b" })).toBe(false);
      // without localDeviceId, falls back to /Users/ or /Volumes/
      expect(isLocalOnThisMac({ local: "/Volumes/Drive/clip.mp4" })).toBe(true);
      expect(isLocalOnThisMac({ local: "/data/review/a1/v1/source" })).toBe(false);
      // when page has no macDevice id, a version tagged with a device id is not assumed local
      delete document.documentElement.dataset.macDevice;
      expect(isLocalOnThisMac({ local: "/Users/alice/clip.mp4", localDeviceId: "mac-a" })).toBe(false);
      expect(isLocalOnThisMac(undefined)).toBe(false);
    } finally {
      delete document.documentElement.dataset.macDevice;
    }
  });

  it("attaches window keydown listener once and does not re-attach on re-renders", async () => {
    useAuth.setState({ me: { username: "owner", role: "admin", cloud: false, off: [] } as Me });
    h.view = view;
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    try {
      await act(async () => {
        root!.render(
          <MemoryRouter initialEntries={["/review/a1"]}>
            <Routes>
              <Route path="/review/:assetId" element={<ReviewAssetPage />} />
            </Routes>
          </MemoryRouter>,
        );
      });
      await act(async () => {});
      const addsAfterMount = addSpy.mock.calls.filter(([t]) => String(t) === "keydown").length;
      const removesAfterMount = removeSpy.mock.calls.filter(([t]) => String(t) === "keydown").length;
      const video = host.querySelector("video")!;
      for (const t of [1, 2, 3]) {
        await act(async () => {
          video.currentTime = t;
          video.dispatchEvent(new Event("seeked"));
        });
      }
      expect(addSpy.mock.calls.filter(([t]) => String(t) === "keydown").length).toBe(addsAfterMount);
      expect(removeSpy.mock.calls.filter(([t]) => String(t) === "keydown").length).toBe(removesAfterMount);
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });
});

describe("Open in Editor for symbolic vs materialized versions", () => {
  const mount = async (v: ReviewView) => {
    useAuth.setState({ me: { username: "owner", role: "admin", cloud: false, off: [] } as Me });
    h.view = v;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={["/review/a1"]}>
          <Routes>
            <Route path="/review/:assetId" element={<ReviewAssetPage />} />
            <Route path="/editor/:id/:name" element={<p data-editor-page>Editor page</p>} />
          </Routes>
        </MemoryRouter>,
      );
    });
    await act(async () => {});
  };

  it("shows Open in Editor for a standalone symbolic version and opens the confirm dialog on click", async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, method: init?.method });
      if (url === "/api/review/assets/a1/v/1/materialize" && init?.method === "POST") {
        return Response.json({ status: "ready", editId: "e1", variant: "v1", editorHref: "/editor/e1/v1" });
      }
      return Response.json({});
    }));

    await mount({
      ...view,
      asset: {
        ...view.asset,
        versions: [
          {
            ...version,
            symbolic: { generator: "animator", materialized: false, manifestRef: "v1/manifest.json" },
          },
        ],
      },
    });

    const openBtn = [...host!.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Open in Editor",
    );
    expect(openBtn).toBeDefined();

    await act(async () => openBtn!.click());
    expect(document.body.textContent).toContain("Prepare this video for the Editor?");
    expect(calls.some((c) => c.url.includes("/materialize"))).toBe(false);

    const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Prepare & Open in Editor",
    )!;
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(calls).toContainEqual({ url: "/api/review/assets/a1/v/1/materialize", method: "POST" });
    expect(host!.querySelector("[data-editor-page]")).not.toBeNull();
  });

  it("keeps a direct Link with no modal for a materialized or legacy draft version", async () => {
    await mount({
      ...view,
      asset: {
        ...view.asset,
        versions: [
          {
            ...version,
            draft: { edit: "e1", name: "v1" },
            symbolic: { generator: "closed_pipeline", materialized: true, manifestRef: "drafts/v1/manifest.json" },
          },
        ],
      },
    });

    const link = [...host!.querySelectorAll<HTMLAnchorElement>("a")].find(
      (a) => a.textContent?.trim() === "Open in Editor",
    );
    expect(link).toBeDefined();
    expect(link!.getAttribute("href")).toBe("/editor/e1/v1");
  });

  it("REM-15: uses version.symbolic.editId/variant as draft target when version.draft is absent", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      calls.push({ url, method });
      if (url === "/api/editor/edit-existing/drafts/v2/materialize" && method === "POST") {
        return Response.json({ status: "ready", editId: "edit-existing", variant: "v2", editorHref: "/editor/edit-existing/v2" });
      }
      return new Response(null, { status: 404 });
    });

    await mount({
      ...view,
      asset: {
        ...view.asset,
        versions: [
          {
            ...version,
            // No `draft` property — only `symbolic.editId` & `symbolic.variant`
            symbolic: {
              generator: "closed_pipeline",
              materialized: false,
              manifestRef: "drafts/v2.manifest.json",
              editId: "edit-existing",
              variant: "v2",
            },
          },
        ],
      },
    });

    const openBtn = [...host!.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Open in Editor",
    )!;
    expect(openBtn).toBeDefined();
    await act(async () => openBtn.click());
    const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Prepare & Open in Editor",
    )!;
    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(calls).toContainEqual({ url: "/api/editor/edit-existing/drafts/v2/materialize", method: "POST" });
    expect(calls.some((c) => c.url.includes("/api/review/assets/a1/v/1/materialize"))).toBe(false);
  });
});

